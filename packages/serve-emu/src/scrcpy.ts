import type { ChildProcess } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  SCRCPY_SERVER_SHA256,
  SCRCPY_VERSION,
  ensureScrcpyServer,
} from "../scripts/fetch-scrcpy.ts";
import {
  adbCommandFailure,
  adbOperation,
  isConnectionClosed,
  isDeviceUnavailable,
  runAdb,
  spawnAdb,
  terminateChild,
} from "./adb-command.ts";
import { CommandFailureError } from "./command-failure.ts";

// Canonical scrcpy wire layouts and upgrade checklist: ../docs/protocol.md
const DEVICE_JAR_CACHE_PATH =
  `/data/local/tmp/serve-emu-scrcpy-server-v${SCRCPY_VERSION}.jar`;
const JAR_CACHE_HIT_MARKER = "__SERVE_EMU_JAR_CACHE_HIT__";
const CONNECT_RETRY_INITIAL_MS = 10;
const CONNECT_RETRY_MAX_MS = 50;
/** About once a second of refused or empty connects, check the forward. */
const FORWARD_CHECK_EVERY_ATTEMPTS = 20;

type ScrcpyMeta = {
  deviceName: string;
  codecId: string;
  width: number;
  height: number;
};

type ScrcpyProtocol = 3 | 4;

export type ScrcpySession = {
  transport: "scrcpy" | "host-capture";
  hostCaptureFallbackReason?: string;
  requestKeyFrame?: () => void;
  meta: ScrcpyMeta;
  protocol: ScrcpyProtocol;
  videoReader: FramedReader;
  controlSocket: Socket;
  proc: ChildProcess;
  scid: string;
  localPort: number;
  serial: string;
  readFrame: () => Promise<VideoPacket | null>;
  close: () => Promise<void>;
};

/**
 * Closes a session and logs a failed cleanup instead of rejecting. `close()`
 * rejects when stopping scrcpy or removing its adb forward fails, and an
 * unobserved rejection terminates the whole server.
 */
export async function closeScrcpySession(
  session: Pick<ScrcpySession, "serial" | "close">,
): Promise<void> {
  try {
    await session.close();
  } catch (err) {
    console.error(`[scrcpy] cleanup failed for ${session.serial}:`, err);
  }
}

export type ScrcpyErrorCode =
  | "clean-eof"
  | "truncated-header"
  | "truncated-payload"
  | "invalid-frame-size"
  | "reader-overflow"
  | "unsupported-codec"
  | "protocol-parse"
  | "socket-error";

export type StartOpts = {
  serial: string;
  video?: boolean;
  signal?: AbortSignal;
  maxFps?: number;
  bitRate?: number;
  maxSize?: number;
  keyFrameInterval?: number;
  repeatFrameMs?: number;
};

export type AdbCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: Error | null;
};

export type ScrcpyRuntime = {
  ensureServer: () => Promise<string>;
  serverFingerprint: (path: string) => Promise<string>;
  runAdb: (
    serial: string,
    args: string[],
    opts: { timeoutMs: number; signal: AbortSignal },
  ) => Promise<AdbCommandResult>;
  spawnAdb: (serial: string, args: string[]) => ChildProcess;
  connect: (
    port: number,
    timeoutMs: number,
    signal: AbortSignal,
  ) => Promise<Socket>;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  randomScid: () => string;
  pickPort: () => number;
  setTimer: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
};

export type ScrcpyTimeouts = {
  bootMs: number;
  bootPollMs: number;
  pushMs: number;
  copyMs: number;
  forwardMs: number;
  socketReadyMs: number;
  connectMs: number;
  preambleMs: number;
  processExitMs: number;
  cleanupMs: number;
};

export type ScrcpyDependencies = Partial<ScrcpyRuntime> & {
  timeouts?: Partial<ScrcpyTimeouts>;
};

const DEFAULT_TIMEOUTS: ScrcpyTimeouts = {
  // The same limit as a launched emulator's boot (startEmulator).
  bootMs: 120_000,
  bootPollMs: 5_000,
  pushMs: 30_000,
  copyMs: 5_000,
  forwardMs: 5_000,
  socketReadyMs: 30_000,
  connectMs: 3_000,
  preambleMs: 10_000,
  processExitMs: 1_000,
  cleanupMs: 3_000,
};

// On abort, exec.ts SIGKILLs the adb process but settles the call only once
// that process has closed, with no time bound. Wait up to this long for it
// before starting cleanup, so an outcome-ambiguous ADB mutation normally ends
// before rollback; one that takes longer is left to finish on its own.
const ADB_CANCELLATION_SETTLE_MS = 1_100;

// Single source of truth for encoder defaults; the CLI reads these for its
// option defaults and --help text so the two can't drift.
export const SCRCPY_DEFAULTS = {
  maxFps: 60,
  bitRate: 8_000_000,
  // The emulator has no hardware video encoder; its software H.264 encoder
  // (c2.android.avc.encoder) only sustains 60fps below roughly a megapixel,
  // so cap the longest edge at 1280 unless the caller overrides it.
  maxSize: 1280,
  // Late joiners get keyframes on demand via reset-video, so a long interval
  // avoids periodic keyframe bursts.
  keyFrameInterval: 10,
  repeatFrameMs: 0,
} as const;

type VideoFrame = {
  type: "frame";
  data: Buffer;
  /**
   * When present, `data` is `frameBuffer.subarray(headroom)` inside a freshly
   * allocated buffer owned exclusively by this frame, so the video pipeline
   * can write a frame-meta header directly into `[0..headroom)` with no extra
   * allocation or payload copy.
   */
  frameBuffer?: Buffer;
  pts: bigint;
  isConfig: boolean;
  isKey: boolean;
};

type VideoSession = {
  type: "session";
  width: number;
  height: number;
  clientResized: boolean;
};

export type VideoPacket = VideoFrame | VideoSession;

function pickPort(): number {
  return 27200 + Math.floor(Math.random() * 2000);
}

function randomScid(): string {
  // scrcpy parses scid with Integer.parseInt(radix=16), which is a *signed*
  // 32-bit value, so the high bit must stay clear (max 0x7FFFFFFF).
  return Math.floor(Math.random() * 0x7fffffff)
    .toString(16)
    .padStart(8, "0");
}

function abortError(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
}

function throwIfAborted(signal: AbortSignal, fallback: string): void {
  if (signal.aborted) throw abortError(signal, fallback);
}

function runtimeFor(deps: ScrcpyDependencies): ScrcpyRuntime {
  return {
    ensureServer: deps.ensureServer ?? ensureScrcpyServer,
    serverFingerprint:
      deps.serverFingerprint ??
      (async (path) =>
        createHash("sha256").update(await readFile(path)).digest("hex")),
    runAdb:
      deps.runAdb ??
      ((serial, args, opts) =>
        runAdb(serial, args, { timeout: opts.timeoutMs, signal: opts.signal })),
    spawnAdb: deps.spawnAdb ?? ((serial, args) => spawnAdb(serial, args)),
    connect: deps.connect ?? connectOnce,
    sleep:
      deps.sleep ??
      ((ms, signal) => sleep(ms, undefined, { signal })),
    randomScid: deps.randomScid ?? randomScid,
    pickPort: deps.pickPort ?? pickPort,
    setTimer: deps.setTimer ?? ((callback, ms) => setTimeout(callback, ms)),
    clearTimer: deps.clearTimer ?? ((timer) => clearTimeout(timer)),
  };
}

async function withDeadline<T>(
  runtime: ScrcpyRuntime,
  parentSignal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
  operation: (signal: AbortSignal) => Promise<T>,
  settleAfterAbortMs = 0,
  timeoutError: () => Error = () =>
    new Error(`${label} timed out after ${timeoutMs}ms`),
): Promise<T> {
  const controller = new AbortController();
  const abortFromParent = () =>
    controller.abort(abortError(parentSignal!, `${label} aborted`));
  parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  if (parentSignal?.aborted) abortFromParent();
  const timer = runtime.setTimer(
    () => controller.abort(timeoutError()),
    timeoutMs,
  );

  try {
    throwIfAborted(controller.signal, `${label} aborted`);
    const operationPromise = Promise.resolve().then(() =>
      operation(controller.signal),
    );
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () =>
        reject(abortError(controller.signal, `${label} aborted`));
      controller.signal.addEventListener("abort", onAbort, { once: true });
      operationPromise.then(
        () => controller.signal.removeEventListener("abort", onAbort),
        () => controller.signal.removeEventListener("abort", onAbort),
      );
      if (controller.signal.aborted) onAbort();
    });

    try {
      return await Promise.race([operationPromise, aborted]);
    } catch (err) {
      if (controller.signal.aborted && settleAfterAbortMs > 0) {
        let settleTimer: ReturnType<typeof setTimeout> | null = null;
        await Promise.race([
          operationPromise.then(
            () => undefined,
            () => undefined,
          ),
          new Promise<void>((resolve) => {
            settleTimer = runtime.setTimer(resolve, settleAfterAbortMs);
          }),
        ]);
        if (settleTimer) runtime.clearTimer(settleTimer);
        throw abortError(controller.signal, `${label} aborted`);
      }
      throw err;
    }
  } finally {
    runtime.clearTimer(timer);
    parentSignal?.removeEventListener("abort", abortFromParent);
  }
}

/**
 * A scrcpy startup step's adb failure. Its arguments (the host jar path for
 * `push`) and output stay in `message` for the server log; API responses only
 * name the subcommand.
 */
function commandFailure(
  serial: string,
  args: string[],
  result: AdbCommandResult,
  operation = adbOperation(args),
): CommandFailureError {
  return adbCommandFailure(
    operation,
    result,
    `adb -s ${serial} ${args.join(" ")}`,
  );
}

async function runAdbRaw(
  runtime: ScrcpyRuntime,
  serial: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  operation = adbOperation(args),
): Promise<AdbCommandResult> {
  return withDeadline(
    runtime,
    signal,
    timeoutMs,
    `adb ${args.join(" ")}`,
    (commandSignal) =>
      runtime.runAdb(serial, args, { timeoutMs, signal: commandSignal }),
    ADB_CANCELLATION_SETTLE_MS,
    () =>
      new CommandFailureError(
        "adb-timeout",
        `${operation} timed out`,
        `adb -s ${serial} ${args.join(" ")} timed out after ${timeoutMs}ms`,
      ),
  );
}

async function runAdbChecked(
  runtime: ScrcpyRuntime,
  serial: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
  operation = adbOperation(args),
): Promise<string> {
  const result = await runAdbRaw(
    runtime,
    serial,
    args,
    timeoutMs,
    signal,
    operation,
  );
  if (result.status !== 0) {
    throw commandFailure(serial, args, result, operation);
  }
  return result.stdout;
}

function forwardedPorts(
  output: string,
  serial: string,
  target: string,
): number[] {
  const ports: number[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(/^(\S+)\s+tcp:(\d+)\s+(.+)$/);
    if (match?.[1] === serial && match[3] === target) {
      ports.push(Number(match[2]));
    }
  }
  return ports;
}

async function forwardAbstractSocket(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  target: string,
  signal: AbortSignal,
  onAmbiguous: () => void,
): Promise<number> {
  const dynamicArgs = ["forward", "tcp:0", target];
  const dynamic = await runAdbRaw(
    runtime,
    serial,
    dynamicArgs,
    timeouts.forwardMs,
    signal,
  );
  if (dynamic.status === 0) {
    const direct = Number(dynamic.stdout.trim());
    if (Number.isInteger(direct) && direct > 0) return direct;
    onAmbiguous();
    const listed = await runAdbRaw(
      runtime,
      serial,
      ["forward", "--list"],
      timeouts.forwardMs,
      signal,
    );
    if (listed.status === 0) {
      const [port] = forwardedPorts(listed.stdout, serial, target);
      if (port) return port;
    }
  } else if (dynamic.timedOut) {
    onAmbiguous();
  }

  // A lost device fails every fixed port the same way: report it at once.
  if (isDeviceUnavailable(dynamic)) {
    throw commandFailure(serial, dynamicArgs, dynamic);
  }
  let lastError =
    dynamic.stderr?.trim() ||
    dynamic.error?.message ||
    "adb did not return a forwarded port";
  for (let attempt = 0; attempt < 5; attempt++) {
    throwIfAborted(signal, "adb forward aborted");
    const port = runtime.pickPort();
    const fixedArgs = [
      "forward",
      "--no-rebind",
      `tcp:${port}`,
      target,
    ];
    const fixed = await runAdbRaw(
      runtime,
      serial,
      fixedArgs,
      timeouts.forwardMs,
      signal,
    );
    if (fixed.status === 0) return port;
    if (fixed.timedOut) onAmbiguous();
    if (isDeviceUnavailable(fixed)) {
      throw commandFailure(serial, fixedArgs, fixed);
    }
    lastError = fixed.stderr?.trim() || fixed.error?.message || lastError;
  }
  throw new CommandFailureError(
    "adb-failed",
    "adb forward failed",
    `${target}: ${lastError}`,
  );
}

async function removeForwards(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  target: string,
  knownPort: number | null,
  sweepAllForTarget: boolean,
): Promise<void> {
  const cleanupController = new AbortController();
  const ports = new Set<number>(knownPort === null ? [] : [knownPort]);
  const errors: unknown[] = [];

  // Only query `adb forward --list` when a port might be orphaned (ambiguous
  // forward or startup aborted before a port was recorded). On normal closes
  // we already know the exact port and remove it in a single ADB call.
  if (knownPort === null || sweepAllForTarget) {
    try {
      const listed = await runAdbRaw(
        runtime,
        serial,
        ["forward", "--list"],
        timeouts.cleanupMs,
        cleanupController.signal,
      );
      if (listed.status === 0) {
        for (const port of forwardedPorts(listed.stdout, serial, target)) {
          ports.add(port);
        }
      } else if (!isDeviceUnavailable(listed)) {
        errors.push(
          commandFailure(serial, ["forward", "--list"], listed),
        );
      }
    } catch (err) {
      errors.push(err);
    }
  }

  const removals = await Promise.allSettled(
    Array.from(ports, async (port) => {
      const args = ["forward", "--remove", `tcp:${port}`];
      const result = await runAdbRaw(
        runtime,
        serial,
        args,
        timeouts.cleanupMs,
        cleanupController.signal,
      );
      if (
        result.status !== 0 &&
        !isDeviceUnavailable(result) &&
        !/(?:cannot remove listener|listener .* not found)/i.test(
          result.stderr ?? "",
        )
      ) {
        throw commandFailure(serial, args, result);
      }
    }),
  );
  for (const removal of removals) {
    if (removal.status === "rejected") errors.push(removal.reason);
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `Failed to remove adb forwards for ${target}`,
    );
  }
}

type DeviceJarPaths = {
  cache: string;
  temporary: string;
  working: string;
};

/**
 * Verifies the content-addressed device cache and copies it to the session's
 * working path in one ADB shell round-trip on warm starts. On a cache miss
 * (missing, empty, truncated, or a device without `sha256sum`), pushes the jar,
 * flushes it (best effort, `fsync` or fallback `sync`), then atomically
 * publishes the cache and copies it to the working path in one shell call.
 */
async function prepareDeviceServerJar(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  localJar: string,
  fingerprint: string,
  paths: DeviceJarPaths,
  signal: AbortSignal,
): Promise<void> {
  const fpLower = fingerprint.toLowerCase();
  const fpUpper = fingerprint.toUpperCase();
  const probeAndCopyScript =
    `set -- $(sha256sum '${paths.cache}' 2>/dev/null); ` +
    `if [ "$1" = '${fpLower}' ] || [ "$1" = '${fpUpper}' ]; then ` +
    `cp '${paths.cache}' '${paths.working}' && printf '%s\\n' '${JAR_CACHE_HIT_MARKER}'; ` +
    `fi`;
  const probeArgs = ["shell", probeAndCopyScript];
  const probe = await runAdbRaw(
    runtime,
    serial,
    probeArgs,
    timeouts.copyMs,
    signal,
    "adb shell sha256sum",
  );
  if (probe.status === 0 && probe.stdout.includes(JAR_CACHE_HIT_MARKER)) return;
  // A lost device fails the push the same way, so report it now. Any other
  // failure (the transient `error: closed` channel race, a failed `cp`) is a
  // cache miss: the push below rewrites both the cache and the working copy.
  if (
    probe.status !== 0 &&
    isDeviceUnavailable(probe) &&
    !isConnectionClosed(probe)
  ) {
    throw commandFailure(serial, probeArgs, probe, "adb shell sha256sum");
  }

  await runAdbChecked(
    runtime,
    serial,
    ["push", localJar, paths.temporary],
    timeouts.pushMs,
    signal,
  );
  // Flush the pushed bytes before the rename publishes them under the cache
  // name (#121). Prefer per-file `fsync` over global `sync` so cold starts do
  // not stall on unrelated dirty pages. Best effort, in its own step: a slow
  // or failed flush must not fail a start whose push succeeded, and the
  // sha256 check repairs a bad cache entry on the next start. An abort still
  // stops startup.
  try {
    await runAdbChecked(
      runtime,
      serial,
      ["shell", `fsync '${paths.temporary}' 2>/dev/null || sync`],
      timeouts.copyMs,
      signal,
      "adb shell sync",
    );
  } catch (error) {
    if (signal.aborted) throw error;
  }
  const publishAndCopyScript =
    `mv -f '${paths.temporary}' '${paths.cache}' && cp '${paths.cache}' '${paths.working}'`;
  await runAdbChecked(
    runtime,
    serial,
    ["shell", publishAndCopyScript],
    timeouts.copyMs,
    signal,
    "adb shell mv",
  );
}

async function removeWorkingJars(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  paths: DeviceJarPaths,
): Promise<void> {
  const cleanupController = new AbortController();
  const args = ["shell", "rm", "-f", paths.temporary, paths.working];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await runAdbRaw(
      runtime,
      serial,
      args,
      timeouts.cleanupMs,
      cleanupController.signal,
    );
    if (result.status === 0) return;
    // ADB occasionally closes the first shell channel immediately after the
    // long-running app_process channel exits. `rm -f` is idempotent, so retry
    // once to distinguish that transport race from a real cleanup failure.
    if (attempt === 0 && isConnectionClosed(result)) {
      await runtime.sleep(100, cleanupController.signal);
      continue;
    }
    if (isDeviceUnavailable(result)) return;
    throw commandFailure(serial, args, result);
  }
}

const BOOT_POLL_INTERVAL_MS = 500;

/**
 * adb lists a device as soon as adbd runs, seconds before Android starts its
 * system services. A scrcpy server started in that window crashes: its
 * Controller finds no input service (a NullPointerException in
 * KeyCharacterMap.load), or the server exits after sending the device name.
 * Wait until the device reports `sys.boot_completed=1`.
 */
async function waitForBootCompleted(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  signal: AbortSignal,
): Promise<void> {
  const args = ["shell", "getprop", "sys.boot_completed"];
  let reported = false;
  await withDeadline(
    runtime,
    signal,
    timeouts.bootMs,
    `waiting for ${serial} to boot`,
    async (bootSignal) => {
      while (true) {
        const result = await runAdbRaw(
          runtime,
          serial,
          args,
          timeouts.bootPollMs,
          bootSignal,
        ).catch((error: unknown) => {
          // One probe can hang past its own deadline while adbd restarts during
          // boot. Try again; only the boot deadline or an abort ends the wait.
          if (bootSignal.aborted) throw error;
          return null;
        });
        if (result?.status === 0 && result.stdout.trim() === "1") return;
        // A closed shell channel is a transport race while the device boots;
        // any other unavailable device fails the start at once.
        if (
          result &&
          result.status !== 0 &&
          isDeviceUnavailable(result) &&
          !isConnectionClosed(result)
        ) {
          throw commandFailure(serial, args, result);
        }
        if (!reported) {
          reported = true;
          console.log(`[scrcpy] ${serial} is still booting; waiting to start scrcpy`);
        }
        await runtime.sleep(BOOT_POLL_INTERVAL_MS, bootSignal);
      }
    },
    0,
    () =>
      new CommandFailureError(
        "adb-timeout",
        "waiting for the device to finish booting timed out",
        `${serial} did not report sys.boot_completed=1 within ${timeouts.bootMs}ms`,
      ),
  );
}

/**
 * Connects the first scrcpy socket directly through the local `adb forward`
 * listener, matching upstream scrcpy's `tunnel_forward=true` handshake instead
 * of polling `adb shell cat /proc/net/unix`.
 *
 * When `@scrcpy_<scid>` is not listening yet, `adb forward` accepts the local
 * TCP connection and immediately closes or resets it with 0 bytes. Once scrcpy
 * binds and accepts the socket, `send_dummy_byte=true` causes it to write one
 * byte (`0x00`) immediately — before accepting a second socket. That first byte
 * is prepended back into the `FramedReader` so both video (`parseVideoPreamble`)
 * and control-only (`video=false`) handshakes consume the exact stream.
 */
async function connectPrimarySocketWithRetry(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  target: string,
  localPort: number,
  scid: string,
  signal: AbortSignal,
): Promise<{ sock: Socket; reader: FramedReader }> {
  const label = `waiting for @scrcpy_${scid} aborted`;
  let retryDelayMs = CONNECT_RETRY_INITIAL_MS;
  let failedAttempts = 0;
  const retryLater = async () => {
    failedAttempts++;
    if (failedAttempts % FORWARD_CHECK_EVERY_ATTEMPTS === 0) {
      await assertForwardPresent(
        runtime,
        timeouts,
        serial,
        target,
        localPort,
        signal,
      );
    }
    await runtime.sleep(retryDelayMs, signal);
    retryDelayMs = Math.min(
      Math.round(retryDelayMs * 1.5),
      CONNECT_RETRY_MAX_MS,
    );
  };
  while (true) {
    throwIfAborted(signal, label);
    let sock: Socket;
    try {
      sock = await runtime.connect(localPort, timeouts.connectMs, signal);
    } catch {
      if (signal.aborted) throw abortError(signal, label);
      await retryLater();
      continue;
    }
    if (signal.aborted) {
      try {
        if (!sock.destroyed) sock.destroy();
      } catch {}
      throw abortError(signal, label);
    }
    // Listen before any await. Bun drops socket data that arrives while no
    // `data` listener is attached (#162), and scrcpy writes the dummy byte on
    // accept and the preamble as soon as it accepts the control socket.
    const reader = new FramedReader(sock);
    const destroySock = () => {
      try {
        if (!sock.destroyed) sock.destroy();
      } catch {}
    };
    signal.addEventListener("abort", destroySock, { once: true });
    // scrcpy writes the dummy byte right after accept. A socket that stays
    // silent is a stuck adb stream, not scrcpy: close it (a clean EOF) and
    // retry instead of waiting out the whole `socketReadyMs` window.
    const silenceTimer = runtime.setTimer(destroySock, timeouts.connectMs);
    try {
      const firstByte = await reader.read(1, "header");
      runtime.clearTimer(silenceTimer);
      signal.removeEventListener("abort", destroySock);
      throwIfAborted(signal, label);
      reader.prepend(firstByte);
      return { sock, reader };
    } catch (err) {
      runtime.clearTimer(silenceTimer);
      signal.removeEventListener("abort", destroySock);
      destroySock();
      if (signal.aborted) throw abortError(signal, label);
      if (
        err instanceof ScrcpyStreamError &&
        (err.code === "clean-eof" || err.code === "socket-error")
      ) {
        await retryLater();
        continue;
      }
      throw err;
    }
  }
}

/**
 * adb drops a forward when the device disconnects or the adb server
 * restarts. Every connect then fails, so without this check socket discovery
 * would retry until `socketReadyMs` and report a generic timeout.
 */
async function assertForwardPresent(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  target: string,
  localPort: number,
  signal: AbortSignal,
): Promise<void> {
  const args = ["forward", "--list"];
  const listed = await runAdbRaw(
    runtime,
    serial,
    args,
    timeouts.forwardMs,
    signal,
  );
  // A failed listing proves nothing; keep retrying until the deadline.
  if (listed.status !== 0) return;
  if (forwardedPorts(listed.stdout, serial, target).includes(localPort)) return;
  throw new CommandFailureError(
    "adb-device-unavailable",
    "adb forward failed: the device is unavailable",
    `adb -s ${serial} forward tcp:${localPort} ${target} is gone`,
  );
}

const MAX_READER_BUFFER_BYTES = 32 * 1024 * 1024;

type ReadKind = "header" | "payload";

export class ScrcpyStreamError extends Error {
  constructor(
    readonly code: ScrcpyErrorCode,
    message: string,
    readonly meta?: Record<string, string | number>,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ScrcpyStreamError";
  }
}

type PacketPumpState = {
  protocol: ScrcpyProtocol;
  headroomBytes: number;
  onPacket: (packet: VideoPacket) => void;
  onEnd: () => void;
  onError: (err: ScrcpyStreamError) => void;
  pendingHeader: {
    size: number;
    pts: bigint;
    isConfig: boolean;
    isKey: boolean;
  } | null;
};

export class FramedReader {
  private chunks: Buffer[] = [];
  private chunkHead = 0;
  private firstChunkOffset = 0;
  private total = 0;
  private waiters: {
    n: number;
    kind: ReadKind;
    resolve: (b: Buffer) => void;
    reject: (e: Error) => void;
  }[] = [];
  private waiterHead = 0;
  private pump: PacketPumpState | null = null;
  private err: ScrcpyStreamError | null = null;
  private ended = false;
  private discarding = false;

  constructor(public readonly sock: Socket) {
    sock.on("data", (d: Buffer) => {
      if (this.discarding || this.err) return;
      if (this.total + d.length > MAX_READER_BUFFER_BYTES) {
        this.fail(
          new ScrcpyStreamError(
            "reader-overflow",
            `scrcpy video reader buffer overflow (> ${MAX_READER_BUFFER_BYTES} bytes)`,
            { limit: MAX_READER_BUFFER_BYTES },
          ),
        );
        return;
      }
      this.chunks.push(d);
      this.total += d.length;
      if (this.pump) {
        this.drainPump();
      } else if (this.waiterHead < this.waiters.length) {
        this.flush();
      }
    });
    sock.on("error", (e: Error) =>
      this.fail(
        new ScrcpyStreamError(
          "socket-error",
          `scrcpy video socket error: ${e.message}`,
          undefined,
          { cause: e },
        ),
      ),
    );
    sock.on("end", () => this.endStream());
    sock.on("close", () => this.endStream());
  }

  /**
   * Switches this reader into push-based packet streaming: complete frames are
   * parsed and delivered synchronously inside `sock.on("data")` with no
   * per-frame Promise or microtask overhead. Multi-chunk delta payloads are
   * assembled with `headroomBytes` leading bytes so the server can write its
   * `SEMU` header in place without a second allocation or copy.
   */
  startPacketPump(
    protocol: ScrcpyProtocol,
    handlers: {
      headroomBytes?: number;
      onPacket: (packet: VideoPacket) => void;
      onEnd: () => void;
      onError: (err: ScrcpyStreamError) => void;
    },
  ): () => void {
    const state: PacketPumpState = {
      protocol,
      headroomBytes: handlers.headroomBytes ?? 0,
      onPacket: handlers.onPacket,
      onEnd: handlers.onEnd,
      onError: handlers.onError,
      pendingHeader: null,
    };
    this.pump = state;
    // Defer the initial drain by one microtask so callers finish wiring session
    // cleanup / drain tracking before a pre-buffered EOF or error fires.
    queueMicrotask(() => {
      if (this.pump !== state) return;
      if (this.err) {
        this.pump = null;
        state.onError(this.err);
        return;
      }
      this.drainPump();
    });
    return () => {
      if (this.pump === state) this.pump = null;
    };
  }

  // Terminal failure: record the first cause, reject pending reads, drop the
  // buffer, and destroy the socket so no further data can accumulate.
  private fail(e: ScrcpyStreamError) {
    if (this.err) return;
    this.err = e;
    this.chunks.length = 0;
    this.chunkHead = 0;
    this.firstChunkOffset = 0;
    this.total = 0;
    while (this.waiterHead < this.waiters.length) {
      const w = this.waiters[this.waiterHead++]!;
      w.reject(e);
    }
    this.waiters.length = 0;
    this.waiterHead = 0;
    const pump = this.pump;
    this.pump = null;
    if (pump) pump.onError(e);
    try {
      this.sock.destroy();
    } catch {}
  }

  // Socket end/close. A pending header read with an empty buffer is a clean
  // frame-boundary EOF; anything else means the stream was cut mid-packet.
  private endStream() {
    if (this.err || this.ended) return;
    this.ended = true;
    while (this.waiterHead < this.waiters.length) {
      const w = this.waiters[this.waiterHead++]!;
      const clean = w.kind === "header" && this.total === 0;
      w.reject(
        clean
          ? new ScrcpyStreamError(
              "clean-eof",
              "scrcpy video stream ended cleanly",
            )
          : new ScrcpyStreamError(
              w.kind === "header" ? "truncated-header" : "truncated-payload",
              `scrcpy stream ended mid-${w.kind} (needed ${w.n}, had ${this.total})`,
              { needed: w.n, had: this.total },
            ),
      );
    }
    this.waiters.length = 0;
    this.waiterHead = 0;
    if (this.pump) this.drainPump();
  }

  read(n: number, kind: ReadKind): Promise<Buffer> {
    if (this.err) return Promise.reject(this.err);
    if (this.waiterHead === this.waiters.length && this.total >= n) {
      return Promise.resolve(this.consume(n));
    }
    if (this.ended && this.total < n) {
      const clean = kind === "header" && this.total === 0;
      return Promise.reject(
        clean
          ? new ScrcpyStreamError(
              "clean-eof",
              "scrcpy video stream ended cleanly",
            )
          : new ScrcpyStreamError(
              kind === "header" ? "truncated-header" : "truncated-payload",
              `scrcpy stream ended mid-${kind} (needed ${n}, had ${this.total})`,
              { needed: n, had: this.total },
            ),
      );
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, kind, resolve, reject });
      this.flush();
    });
  }

  takeBuffered(n: number): Buffer | null {
    if (this.err || this.waiterHead < this.waiters.length || this.total < n) {
      return null;
    }
    return this.consume(n);
  }

  prepend(data: Buffer): void {
    if (data.length === 0) return;
    if (this.firstChunkOffset > 0 && this.chunkHead < this.chunks.length) {
      this.chunks[this.chunkHead] = this.chunks[this.chunkHead].subarray(
        this.firstChunkOffset,
      );
      this.firstChunkOffset = 0;
    }
    if (this.chunkHead > 0) {
      this.chunks[--this.chunkHead] = data;
    } else {
      this.chunks.unshift(data);
    }
    this.total += data.length;
    if (this.pump) {
      this.drainPump();
    } else if (this.waiterHead < this.waiters.length) {
      this.flush();
    }
  }

  /** Drain device-to-host control messages after a control-only handshake. */
  discard(): void {
    this.discarding = true;
    this.chunks.length = 0;
    this.chunkHead = 0;
    this.firstChunkOffset = 0;
    this.total = 0;
  }

  private advanceChunk(): void {
    this.chunks[this.chunkHead] = undefined as unknown as Buffer;
    this.chunkHead++;
    this.firstChunkOffset = 0;
    if (this.chunkHead === this.chunks.length) {
      this.chunks.length = 0;
      this.chunkHead = 0;
    } else if (
      this.chunkHead >= 64 &&
      this.chunkHead * 2 >= this.chunks.length
    ) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
  }

  private consume(n: number): Buffer {
    const first = this.chunks[this.chunkHead];
    const firstAvailable = first.length - this.firstChunkOffset;
    if (firstAvailable >= n) {
      const out = first.subarray(
        this.firstChunkOffset,
        this.firstChunkOffset + n,
      );
      this.firstChunkOffset += n;
      this.total -= n;
      if (this.firstChunkOffset === first.length) {
        this.advanceChunk();
      }
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const chunk = this.chunks[this.chunkHead];
      const available = chunk.length - this.firstChunkOffset;
      const take = Math.min(n - written, available);
      chunk.copy(
        out,
        written,
        this.firstChunkOffset,
        this.firstChunkOffset + take,
      );
      written += take;
      this.firstChunkOffset += take;
      this.total -= take;
      if (this.firstChunkOffset === chunk.length) {
        this.advanceChunk();
      }
    }
    return out;
  }

  private consumePayload(
    n: number,
    headroom: number,
  ): { data: Buffer; frameBuffer?: Buffer } {
    const first = this.chunks[this.chunkHead];
    const firstAvailable = first.length - this.firstChunkOffset;
    if (firstAvailable >= n) {
      const out = first.subarray(
        this.firstChunkOffset,
        this.firstChunkOffset + n,
      );
      this.firstChunkOffset += n;
      this.total -= n;
      if (this.firstChunkOffset === first.length) {
        this.advanceChunk();
      }
      return { data: out };
    }

    const out = Buffer.allocUnsafe(headroom + n);
    let written = 0;
    while (written < n) {
      const chunk = this.chunks[this.chunkHead];
      const available = chunk.length - this.firstChunkOffset;
      const take = Math.min(n - written, available);
      chunk.copy(
        out,
        headroom + written,
        this.firstChunkOffset,
        this.firstChunkOffset + take,
      );
      written += take;
      this.firstChunkOffset += take;
      this.total -= take;
      if (this.firstChunkOffset === chunk.length) {
        this.advanceChunk();
      }
    }
    return headroom > 0
      ? { data: out.subarray(headroom), frameBuffer: out }
      : { data: out };
  }

  private drainPump(): void {
    const pump = this.pump;
    if (!pump) return;
    while (this.pump === pump && !this.err) {
      if (pump.pendingHeader === null) {
        if (this.total < 12) break;
        const first = this.chunks[this.chunkHead]!;
        const firstAvailable = first.length - this.firstChunkOffset;
        let hi: number;
        let lo: number;
        let size: number;
        if (firstAvailable >= 12) {
          const off = this.firstChunkOffset;
          hi = first.readUInt32BE(off);
          lo = first.readUInt32BE(off + 4);
          size = first.readUInt32BE(off + 8);
          this.firstChunkOffset = off + 12;
          this.total -= 12;
          if (this.firstChunkOffset === first.length) {
            this.advanceChunk();
          }
        } else {
          const header = this.consume(12);
          hi = header.readUInt32BE(0);
          lo = header.readUInt32BE(4);
          size = header.readUInt32BE(8);
        }

        let header: FrameHeader;
        try {
          header = decodeFrameHeader(hi, lo, size, pump.protocol);
        } catch (err) {
          this.fail(err as ScrcpyStreamError);
          return;
        }
        if (header.kind === "session") {
          pump.onPacket({
            type: "session",
            width: header.width,
            height: header.height,
            clientResized: header.clientResized,
          });
          continue;
        }
        pump.pendingHeader = header;
      }

      const pending = pump.pendingHeader;
      if (this.total < pending.size) break;
      pump.pendingHeader = null;

      const headroom =
        !pending.isConfig && !pending.isKey ? pump.headroomBytes : 0;
      const consumed = this.consumePayload(pending.size, headroom);
      pump.onPacket({
        type: "frame",
        data: consumed.data,
        ...(consumed.frameBuffer ? { frameBuffer: consumed.frameBuffer } : {}),
        pts: pending.pts,
        isConfig: pending.isConfig,
        isKey: pending.isKey,
      });
    }

    if (this.pump === pump && this.ended && !this.err) {
      this.pump = null;
      if (pump.pendingHeader !== null) {
        pump.onError(
          new ScrcpyStreamError(
            "truncated-payload",
            `scrcpy stream ended mid-payload (needed ${pump.pendingHeader.size}, had ${this.total})`,
            { needed: pump.pendingHeader.size, had: this.total },
          ),
        );
      } else if (this.total > 0) {
        pump.onError(
          new ScrcpyStreamError(
            "truncated-header",
            `scrcpy stream ended mid-header (needed 12, had ${this.total})`,
            { needed: 12, had: this.total },
          ),
        );
      } else {
        pump.onEnd();
      }
    }
  }

  private flush() {
    while (
      this.waiterHead < this.waiters.length &&
      this.total >= this.waiters[this.waiterHead].n
    ) {
      const w = this.waiters[this.waiterHead]!;
      this.waiters[this.waiterHead] = undefined as never;
      this.waiterHead++;
      w.resolve(this.consume(w.n));
    }
    if (this.waiterHead === this.waiters.length) {
      this.waiters.length = 0;
      this.waiterHead = 0;
    } else if (this.waiterHead >= 64) {
      this.waiters = this.waiters.slice(this.waiterHead);
      this.waiterHead = 0;
    }
  }
}

type FrameHeader =
  | { kind: "session"; width: number; height: number; clientResized: boolean }
  | {
      kind: "frame";
      size: number;
      pts: bigint;
      isConfig: boolean;
      isKey: boolean;
    };

// Flag bits of the 64-bit PTS field, as masks on its high 32-bit word.
// Layouts: ../docs/protocol.md.
const PACKET_V3_FLAG_CONFIG = 0x80000000;
const PACKET_V3_FLAG_KEY_FRAME = 0x40000000;
const PACKET_V3_PTS_HIGH_MASK = 0x3fffffff;
const PACKET_V4_FLAG_SESSION = 0x80000000;
const PACKET_V4_FLAG_CONFIG = 0x40000000;
const PACKET_V4_FLAG_KEY_FRAME = 0x20000000;
const PACKET_V4_PTS_HIGH_MASK = 0x1fffffff;
const PACKET_V4_SESSION_CLIENT_RESIZED = 0x1;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Decodes a 12-byte scrcpy packet header from its three big-endian words:
 * the PTS high and low words and the size. The only header decoder: both
 * `readFrame` and the push pump use it.
 */
function decodeFrameHeader(
  hi: number,
  lo: number,
  size: number,
  protocol: ScrcpyProtocol,
): FrameHeader {
  if (protocol === 4 && (hi & PACKET_V4_FLAG_SESSION) !== 0) {
    return {
      kind: "session",
      width: lo,
      height: size,
      clientResized: (hi & PACKET_V4_SESSION_CLIENT_RESIZED) !== 0,
    };
  }
  if (size === 0 || size > MAX_FRAME_BYTES) {
    throw new ScrcpyStreamError(
      "invalid-frame-size",
      `invalid scrcpy frame size: ${size}`,
      { size },
    );
  }
  const v4 = protocol === 4;
  const isConfig =
    (hi & (v4 ? PACKET_V4_FLAG_CONFIG : PACKET_V3_FLAG_CONFIG)) !== 0;
  const isKey =
    (hi & (v4 ? PACKET_V4_FLAG_KEY_FRAME : PACKET_V3_FLAG_KEY_FRAME)) !== 0;
  const ptsHi = hi & (v4 ? PACKET_V4_PTS_HIGH_MASK : PACKET_V3_PTS_HIGH_MASK);
  const pts = ptsHi === 0 ? BigInt(lo) : (BigInt(ptsHi) << 32n) | BigInt(lo);
  return { kind: "frame", size, pts, isConfig, isKey };
}

export function parseFrameHeader(
  header: Buffer,
  protocol: ScrcpyProtocol,
): FrameHeader {
  return decodeFrameHeader(
    header.readUInt32BE(0),
    header.readUInt32BE(4),
    header.readUInt32BE(8),
    protocol,
  );
}

async function connectOnce(
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const s = createConnection({ host: "127.0.0.1", port, noDelay: true });
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      s.removeListener("error", onError);
      s.removeListener("connect", onConnect);
      callback();
    };
    const timeout = setTimeout(() => {
      finish(() => {
        s.destroy();
        reject(new Error(`Timed out connecting to adb forward tcp:${port}`));
      });
    }, timeoutMs);
    const onError = (e: Error) => {
      finish(() => reject(e));
    };
    const onConnect = () => {
      finish(() => resolve(s));
    };
    const onAbort = () => {
      finish(() => {
        s.destroy();
        reject(abortError(signal, "scrcpy socket connection aborted"));
      });
    };
    s.once("error", onError);
    s.once("connect", onConnect);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

const CODEC_NAMES: Record<number, string> = {
  0x68323634: "h264",
  0x68323635: "h265",
  0x00617631: "av1",
};

export function parseVideoPreamble(buf: Buffer): {
  deviceName: string;
  codecName: string;
  width: number;
  height: number;
  protocol: ScrcpyProtocol;
  extra: Buffer;
} {
  for (const offset of [0, 1]) {
    const streamMetaOffset = offset + 64;

    if (streamMetaOffset + 16 <= buf.length) {
      const codecId = buf.readUInt32BE(streamMetaOffset);
      const sessionFlags = buf.readUInt32BE(streamMetaOffset + 4);
      const width = buf.readUInt32BE(streamMetaOffset + 8);
      const height = buf.readUInt32BE(streamMetaOffset + 12);
      const codecName = CODEC_NAMES[codecId];
      if (
        codecName &&
        (sessionFlags & 0x80000000) !== 0 &&
        width >= 1 &&
        height >= 1 &&
        width <= 16_384 &&
        height <= 16_384
      ) {
        const nameBuf = buf.subarray(offset, offset + 64);
        const deviceName = nameBuf.toString("utf8").replace(/\0+$/, "");
        return {
          deviceName,
          codecName,
          width,
          height,
          protocol: 4,
          extra: buf.subarray(streamMetaOffset + 16),
        };
      }
    }

    if (streamMetaOffset + 12 > buf.length) continue;
    const codecId = buf.readUInt32BE(streamMetaOffset);
    const width = buf.readUInt32BE(streamMetaOffset + 4);
    const height = buf.readUInt32BE(streamMetaOffset + 8);
    const codecName = CODEC_NAMES[codecId];
    if (
      !codecName ||
      width < 1 ||
      height < 1 ||
      width > 16_384 ||
      height > 16_384
    )
      continue;

    const nameBuf = buf.subarray(offset, offset + 64);
    const deviceName = nameBuf.toString("utf8").replace(/\0+$/, "");
    return {
      deviceName,
      codecName,
      width,
      height,
      protocol: 3,
      extra: buf.subarray(streamMetaOffset + 12),
    };
  }

  throw new ScrcpyStreamError(
    "protocol-parse",
    `Could not parse scrcpy video preamble: ${buf.toString("hex", 0, 24)}...`,
    { head: buf.toString("hex", 0, 24) },
  );
}

export async function startScrcpy(
  opts: StartOpts,
  deps: ScrcpyDependencies = {},
): Promise<ScrcpySession> {
  const runtime = runtimeFor(deps);
  const timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
  const { serial } = opts;
  const maxFps = opts.maxFps ?? SCRCPY_DEFAULTS.maxFps;
  const bitRate = opts.bitRate ?? SCRCPY_DEFAULTS.bitRate;
  const maxSize = opts.maxSize ?? SCRCPY_DEFAULTS.maxSize;
  const keyFrameInterval =
    opts.keyFrameInterval ?? SCRCPY_DEFAULTS.keyFrameInterval;
  const repeatFrameMs = opts.repeatFrameMs ?? SCRCPY_DEFAULTS.repeatFrameMs;
  const codecOptions = [
    ...(keyFrameInterval > 0 ? [`i-frame-interval=${keyFrameInterval}`] : []),
    ...(repeatFrameMs > 0
      ? [`repeat-previous-frame-after:long=${Math.round(repeatFrameMs * 1000)}`]
      : []),
  ];
  const scid = runtime.randomScid();
  const forwardTarget = `localabstract:scrcpy_${scid}`;
  const startupController = new AbortController();
  let startupComplete = false;
  let jarPreparationStarted = false;
  let forwardAttempted = false;
  let forwardSettledCleanly = false;
  let forwardAmbiguous = false;
  let jarPaths: DeviceJarPaths | null = null;
  let localPort: number | null = null;
  let proc: ChildProcess | null = null;
  let childSettled = true;
  let childDone: Promise<void> = Promise.resolve();
  let videoSock: Socket | null = null;
  let controlSock: Socket | null = null;
  let closeTask: Promise<void> | null = null;
  let closeWithReason!: (reason: Error) => Promise<void>;

  const externalAbort = () => {
    const reason = abortError(opts.signal!, "scrcpy startup aborted");
    startupController.abort(reason);
    if (startupComplete) {
      void closeWithReason(reason).catch((err) => {
        console.error("[scrcpy] cleanup failed:", err);
      });
    }
  };

  closeWithReason = (reason: Error): Promise<void> => {
    if (closeTask) return closeTask;
    opts.signal?.removeEventListener("abort", externalAbort);
    startupController.abort(reason);
    try {
      videoSock?.destroy();
    } catch {}
    try {
      controlSock?.destroy();
    } catch {}
    // SIGTERM goes out now; the cleanup below waits for the exit (escalating
    // to SIGKILL) before removing forwards and jars.
    const stopping =
      proc && !childSettled
        ? terminateChild(proc, {
            exited: childDone,
            graceMs: timeouts.processExitMs,
            label: "scrcpy process",
            setTimer: runtime.setTimer,
            clearTimer: runtime.clearTimer,
          })
        : null;
    const paths = jarPaths;
    closeTask = (async () => {
      const cleanupErrors: unknown[] = [];
      if (stopping) {
        try {
          await stopping;
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      const cleanupResults = await Promise.allSettled([
        forwardAttempted
          ? removeForwards(
              runtime,
              timeouts,
              serial,
              forwardTarget,
              localPort,
              forwardAmbiguous || !forwardSettledCleanly,
            )
          : Promise.resolve(),
        jarPreparationStarted && paths
          ? removeWorkingJars(runtime, timeouts, serial, paths)
          : Promise.resolve(),
      ]);
      cleanupErrors.push(
        ...cleanupResults.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        ),
      );
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, "scrcpy cleanup failed");
      }
    })();
    return closeTask;
  };

  opts.signal?.addEventListener("abort", externalAbort, { once: true });
  if (opts.signal?.aborted) externalAbort();

  try {
    throwIfAborted(startupController.signal, "scrcpy startup aborted");
    await waitForBootCompleted(
      runtime,
      timeouts,
      serial,
      startupController.signal,
    );
    const jar = await withDeadline(
      runtime,
      startupController.signal,
      timeouts.pushMs,
      "locating scrcpy server",
      () => runtime.ensureServer(),
    );
    // `ensureScrcpyServer` already verified the file's SHA-256 against the
    // pinned digest, so skip the redundant second read+hash on the default path.
    const fingerprint =
      !deps.ensureServer && !deps.serverFingerprint
        ? SCRCPY_SERVER_SHA256
        : await withDeadline(
            runtime,
            startupController.signal,
            timeouts.pushMs,
            "hashing scrcpy server",
            () => runtime.serverFingerprint(jar),
          );
    const cacheKey = fingerprint.slice(0, 24);
    jarPaths = {
      cache: `${DEVICE_JAR_CACHE_PATH}-${cacheKey}`,
      temporary: `${DEVICE_JAR_CACHE_PATH}-${cacheKey}.${scid}.tmp`,
      working: `/data/local/tmp/serve-emu-scrcpy-${scid}.jar`,
    };
    throwIfAborted(startupController.signal, "scrcpy startup aborted");

    // Device jar preparation and host ADB port forwarding are independent:
    // run them concurrently to cut a full ADB round-trip from startup. When
    // one fails, abort the other and wait for it to settle (each adb step
    // waits out ADB_CANCELLATION_SETTLE_MS) before cleanup runs, so a forward
    // or jar it creates late is still removed.
    jarPreparationStarted = true;
    forwardAttempted = true;
    const firstFailure: { error?: unknown; set: boolean } = { set: false };
    const failFast = (error: unknown): never => {
      if (!firstFailure.set) {
        firstFailure.set = true;
        firstFailure.error = error;
        startupController.abort(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      throw error;
    };
    const [jarResult, forwardResult] = await Promise.allSettled([
      prepareDeviceServerJar(
        runtime,
        timeouts,
        serial,
        jar,
        fingerprint,
        jarPaths,
        startupController.signal,
      ).catch(failFast),
      forwardAbstractSocket(
        runtime,
        timeouts,
        serial,
        forwardTarget,
        startupController.signal,
        () => {
          forwardAmbiguous = true;
        },
      ).then((port) => {
        localPort = port;
        forwardSettledCleanly = true;
        return port;
      }, failFast),
    ]);
    if (firstFailure.set) throw firstFailure.error;
    if (jarResult.status === "rejected") throw jarResult.reason;
    if (forwardResult.status === "rejected") throw forwardResult.reason;
    localPort = forwardResult.value;
    throwIfAborted(startupController.signal, "scrcpy startup aborted");

    proc = runtime.spawnAdb(serial, [
      "shell",
      `CLASSPATH=${jarPaths.working}`,
      "app_process",
      "/",
      "com.genymobile.scrcpy.Server",
      SCRCPY_VERSION,
      `scid=${scid}`,
      "log_level=info",
      "audio=false",
      ...(opts.video === false ? ["video=false"] : []),
      "tunnel_forward=true",
      "control=true",
      "send_dummy_byte=true",
      "send_stream_meta=true",
      "send_frame_meta=true",
      "send_device_meta=true",
      `max_size=${maxSize}`,
      `video_bit_rate=${bitRate}`,
      `max_fps=${maxFps}`,
      ...(codecOptions.length > 0
        ? [`video_codec_options=${codecOptions.join(",")}`]
        : []),
      "cleanup=true",
    ]);
    childSettled = false;
    let stderrTail = "";
    childDone = new Promise<void>((resolve) => {
      const settle = (startupError: Error) => {
        if (childSettled) return;
        childSettled = true;
        resolve();
        if (!startupComplete) startupController.abort(startupError);
      };
      proc!.once("error", (err) =>
        settle(new Error(`scrcpy process failed during startup: ${err.message}`)),
      );
      proc!.once("exit", (code, signal) => {
        // The server's stderr (often a Java stack trace) is echoed to our
        // stderr and kept in the message, but stays out of the public message.
        settle(
          new CommandFailureError(
            "adb-failed",
            `scrcpy process exited during startup (code=${code ?? "null"}, signal=${signal ?? "none"})`,
            stderrTail.trim() || undefined,
          ),
        );
      });
    });
    proc.stdout?.on("data", (b: Buffer) =>
      process.stdout.write(`[scrcpy] ${b}`),
    );
    proc.stderr?.on("data", (b: Buffer) => {
      stderrTail = `${stderrTail}${b.toString("utf8")}`.slice(-8_192);
      process.stderr.write(`[scrcpy] ${b}`);
    });

    const connectedPrimary = await withDeadline(
      runtime,
      startupController.signal,
      timeouts.socketReadyMs,
      `waiting for scrcpy abstract socket @scrcpy_${scid}`,
      (signal) =>
        connectPrimarySocketWithRetry(
          runtime,
          timeouts,
          serial,
          forwardTarget,
          localPort!,
          scid,
          signal,
        ),
    );
    videoSock = connectedPrimary.sock;
    const reader = connectedPrimary.reader;
    throwIfAborted(startupController.signal, "scrcpy startup aborted");

    controlSock = opts.video === false ? videoSock : await withDeadline(
      runtime,
      startupController.signal,
      timeouts.connectMs,
      "connecting scrcpy control socket",
      (signal) => runtime.connect(localPort!, timeouts.connectMs, signal),
    );
    throwIfAborted(startupController.signal, "scrcpy startup aborted");
    controlSock.on("data", () => {});

    if (opts.video === false) {
      const deviceMeta = await withDeadline(
        runtime,
        startupController.signal,
        timeouts.preambleMs,
        "reading scrcpy control device metadata",
        () => reader.read(65, "header"),
      );
      throwIfAborted(startupController.signal, "scrcpy startup aborted");
      if (deviceMeta[0] !== 0) {
        throw new ScrcpyStreamError("protocol-parse", "Invalid scrcpy dummy byte");
      }
      reader.discard();
      startupComplete = true;
      return {
        transport: "scrcpy",
        meta: {
          deviceName: deviceMeta.subarray(1).toString("utf8").replace(/\0+$/, ""),
          codecId: "h264",
          width: 0,
          height: 0,
        },
        protocol: 4,
        videoReader: reader,
        controlSocket: controlSock,
        proc,
        scid,
        localPort,
        serial,
        readFrame: async () => null,
        close: () => closeWithReason(new Error("scrcpy session closed")),
      };
    }

    const preambleBytes = await withDeadline(
      runtime,
      startupController.signal,
      timeouts.preambleMs,
      "reading scrcpy video preamble",
      () => reader.read(81, "header"),
    );
    throwIfAborted(startupController.signal, "scrcpy startup aborted");
    const preamble = parseVideoPreamble(preambleBytes);
    if (preamble.codecName !== "h264") {
      throw new ScrcpyStreamError(
        "unsupported-codec",
        `bundled UI decodes H.264 only; device negotiated ${preamble.codecName}`,
        { codec: preamble.codecName },
      );
    }
    reader.prepend(preamble.extra);
    startupComplete = true;

    return {
      transport: "scrcpy",
      meta: {
        deviceName: preamble.deviceName,
        codecId: preamble.codecName,
        width: preamble.width,
        height: preamble.height,
      },
      protocol: preamble.protocol,
      videoReader: reader,
      controlSocket: controlSock,
      proc,
      scid,
      localPort,
      serial,
      readFrame: () => readFrame(reader, preamble.protocol),
      close: () => closeWithReason(new Error("scrcpy session closed")),
    };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    startupController.abort(error);
    try {
      await closeWithReason(error);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        error.message,
        { cause: error },
      );
    }
    throw err;
  }
}

/**
 * Read one frame from the scrcpy video stream.
 * Returns null when the stream ends. `isConfig` marks SPS/PPS bundles.
 */
export async function readFrame(
  reader: FramedReader,
  protocol: ScrcpyProtocol,
): Promise<VideoPacket | null> {
  let header = reader.takeBuffered(12);
  if (!header) {
    try {
      header = await reader.read(12, "header");
    } catch (e) {
      // A clean EOF at a frame boundary is the only non-error stream end; every
      // other failure (truncation, overflow, socket error) propagates with its
      // original cause so callers can classify it.
      if (e instanceof ScrcpyStreamError && e.code === "clean-eof") return null;
      throw e;
    }
  }

  const parsed = parseFrameHeader(header, protocol);
  if (parsed.kind === "session") {
    return {
      type: "session",
      width: parsed.width,
      height: parsed.height,
      clientResized: parsed.clientResized,
    };
  }

  const data =
    reader.takeBuffered(parsed.size) ??
    (await reader.read(parsed.size, "payload"));
  return {
    type: "frame",
    data,
    pts: parsed.pts,
    isConfig: parsed.isConfig,
    isKey: parsed.isKey,
  };
}
