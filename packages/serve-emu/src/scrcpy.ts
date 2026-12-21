import type { ChildProcess } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { SCRCPY_VERSION, ensureScrcpyServer } from "../scripts/fetch-scrcpy.ts";
import {
  abortError,
  watchAbort,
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

type ScrcpyMeta = {
  deviceName: string;
  codecId: string;
  width: number;
  height: number;
};

type ScrcpyProtocol = 3 | 4;

export type ScrcpySession = {
  transport: "scrcpy";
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
  pushMs: number;
  copyMs: number;
  forwardMs: number;
  socketPollMs: number;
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
  pushMs: 30_000,
  copyMs: 5_000,
  forwardMs: 5_000,
  socketPollMs: 2_000,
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
  parentSignal: AbortSignal,
  timeoutMs: number,
  label: string,
  operation: (signal: AbortSignal) => Promise<T>,
  settleAfterAbortMs = 0,
  timeoutError: () => Error = () =>
    new Error(`${label} timed out after ${timeoutMs}ms`),
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const fallback = `${label} aborted`;
  const abortFromParent = () => controller.abort(abortError(parentSignal, fallback));
  parentSignal.addEventListener("abort", abortFromParent, { once: true });
  if (parentSignal.aborted) abortFromParent();
  const timer = runtime.setTimer(() => controller.abort(timeoutError()), timeoutMs);
  try {
    throwIfAborted(signal, fallback);
    const pending = Promise.resolve().then(() => operation(signal));
    const abort = watchAbort(signal, fallback);
    pending.then(abort.dispose, abort.dispose);
    try {
      return await Promise.race([pending, abort.promise]);
    } catch (error) {
      if (!signal.aborted || settleAfterAbortMs <= 0) throw error;
      // Allow a cancelled adb mutation to settle before rollback, but never
      // let an unresponsive child block cleanup indefinitely.
      const settled = pending.then(() => {}, () => {});
      const grace = Promise.withResolvers<void>();
      const settleTimer = runtime.setTimer(grace.resolve, settleAfterAbortMs);
      await Promise.race([settled, grace.promise]);
      if (settleTimer) runtime.clearTimer(settleTimer);
      throw abortError(signal, fallback);
    }
  } finally {
    runtime.clearTimer(timer);
    parentSignal.removeEventListener("abort", abortFromParent);
  }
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

type DeviceJarPaths = {
  temporary: string;
  working: string;
};

/** True when `sha256sum <cache>` printed exactly the local jar's digest. */
function cacheMatches(probe: AdbCommandResult, fingerprint: string): boolean {
  if (probe.status !== 0) return false;
  const digest = probe.stdout.trim().split(/\s+/, 1)[0] ?? "";
  return digest.toLowerCase() === fingerprint.toLowerCase();
}

/**
 * One scrcpy launch owns a working jar and a forward. Remember each resource
 * before the first adb mutation, since even a timed-out command may succeed.
 * Cleanup uses fresh signals so a cancelled startup can still roll back.
 */
function scrcpyDevice(
  runtime: ScrcpyRuntime,
  timeouts: ScrcpyTimeouts,
  serial: string,
  scid: string,
  startup: AbortSignal,
) {
  const name = `scrcpy_${scid}`;
  const target = `localabstract:${name}`;
  let paths: DeviceJarPaths | null = null;
  let forwardAttempted = false;

  // Full arguments and output stay in the server log. Only name the adb
  // subcommand in errors that can reach a client.
  const failure = (args: string[], result: AdbCommandResult) =>
    adbCommandFailure(adbOperation(args), result, `adb -s ${serial} ${args.join(" ")}`);

  const adb = async (args: string[], timeoutMs: number, signal = startup) => {
    const command = args.join(" ");
    return withDeadline(
      runtime,
      signal,
      timeoutMs,
      `adb ${command}`,
      (signal) => runtime.runAdb(serial, args, { timeoutMs, signal }),
      ADB_CANCELLATION_SETTLE_MS,
      () => new CommandFailureError(
        "adb-timeout",
        `${adbOperation(args)} timed out`,
        `adb -s ${serial} ${command} timed out after ${timeoutMs}ms`,
      ),
    );
  };

  const checked = async (args: string[], timeout = timeouts.copyMs) => {
    const result = await adb(args, timeout);
    if (result.status !== 0) throw failure(args, result);
  };

  async function prepareJar(localJar: string, fingerprint: string) {
    const cache = `${DEVICE_JAR_CACHE_PATH}-${fingerprint.slice(0, 24)}`;
    const temporary = `${cache}.${scid}.tmp`;
    const working = `/data/local/tmp/serve-emu-scrcpy-${scid}.jar`;
    paths = { temporary, working };

    // A hard emulator stop can leave the cache truncated (#121). Check its
    // bytes before reuse. Devices without sha256sum simply re-push.
    const probe = await adb(["shell", "sha256sum", cache], timeouts.copyMs);
    if (!cacheMatches(probe, fingerprint)) {
      await checked(["push", localJar, temporary], timeouts.pushMs);
      // Flush before publishing. A failed sync is harmless because the next
      // launch verifies the digest, but an abort must still stop startup.
      try {
        await checked(["shell", "sync"]);
      } catch (error) {
        if (startup.aborted) throw error;
      }
      await checked(["shell", "mv", "-f", temporary, cache]);
    }
    await checked(["shell", "cp", cache, working]);
    return working;
  }

  async function forward() {
    forwardAttempted = true;
    const args = ["forward", "tcp:0", target];
    const dynamic = await adb(args, timeouts.forwardMs);
    if (dynamic.status === 0) {
      const direct = Number(dynamic.stdout.trim());
      if (Number.isInteger(direct) && direct > 0) return direct;
      const listed = await adb(["forward", "--list"], timeouts.forwardMs);
      if (listed.status === 0) {
        const [found] = forwardedPorts(listed.stdout, serial, target);
        if (found) return found;
      }
    }

    // A lost device fails every fixed port the same way. Report it at once.
    if (isDeviceUnavailable(dynamic)) throw failure(args, dynamic);
    let lastError = dynamic.stderr?.trim() || dynamic.error?.message ||
      "adb did not return a forwarded port";
    for (let attempt = 0; attempt < 5; attempt++) {
      throwIfAborted(startup, "adb forward aborted");
      const candidate = runtime.pickPort();
      const fixedArgs = ["forward", "--no-rebind", `tcp:${candidate}`, target];
      const fixed = await adb(fixedArgs, timeouts.forwardMs);
      if (fixed.status === 0) return candidate;
      if (isDeviceUnavailable(fixed)) throw failure(fixedArgs, fixed);
      lastError = fixed.stderr?.trim() || fixed.error?.message || lastError;
    }
    throw new CommandFailureError("adb-failed", "adb forward failed", `${target}: ${lastError}`);
  }

  async function removeForwards(knownPort: number | null) {
    const { signal } = new AbortController();
    const ports = new Set<number>(knownPort === null ? [] : [knownPort]);
    const errors: unknown[] = [];
    const list = ["forward", "--list"];
    try {
      const listed = await adb(list, timeouts.cleanupMs, signal);
      if (listed.status === 0) {
        for (const port of forwardedPorts(listed.stdout, serial, target)) ports.add(port);
      } else if (!isDeviceUnavailable(listed)) {
        errors.push(failure(list, listed));
      }
    } catch (err) {
      errors.push(err);
    }

    const removals = await Promise.allSettled(Array.from(ports, async (port) => {
      const args = ["forward", "--remove", `tcp:${port}`];
      const result = await adb(args, timeouts.cleanupMs, signal);
      if (result.status === 0 || isDeviceUnavailable(result)) return;
      if (!/(?:cannot remove listener|listener .* not found)/i.test(result.stderr ?? "")) {
        throw failure(args, result);
      }
    }));
    for (const removal of removals) {
      if (removal.status === "rejected") errors.push(removal.reason);
    }
    if (errors.length) throw new AggregateError(errors, `Failed to remove adb forwards for ${target}`);
  }

  async function removeWorkingJars({ temporary, working }: DeviceJarPaths) {
    const { signal } = new AbortController();
    const args = ["shell", "rm", "-f", temporary, working];
    let result = await adb(args, timeouts.cleanupMs, signal);
    // The first shell channel can close just after app_process exits.
    // Retry this idempotent removal once on that transport race.
    if (result.status !== 0 && isConnectionClosed(result)) {
      await runtime.sleep(100, signal);
      result = await adb(args, timeouts.cleanupMs, signal);
    }
    if (result.status !== 0 && !isDeviceUnavailable(result)) throw failure(args, result);
  }

  async function waitForSocket(signal: AbortSignal) {
    let closedBefore = false;
    while (true) {
      throwIfAborted(signal, `waiting for @${name} aborted`);
      const args = ["shell", "cat", "/proc/net/unix"];
      const result = await adb(args, timeouts.socketPollMs, signal);
      if (result.status === 0 && result.stdout.includes(`@${name}`)) return;
      // One "closed" can be a transport race. Only a failed poll can
      // report a lost device, since successful stdout is the socket table.
      const failed = result.status !== 0;
      const closed = failed && isConnectionClosed(result);
      if (failed && isDeviceUnavailable(result) && (!closed || closedBefore)) {
        throw failure(args, result);
      }
      closedBefore = closed;
      await runtime.sleep(100, signal);
    }
  }

  return {
    prepareJar,
    forward,
    waitForSocket,
    cleanup: (knownPort: number | null) => Promise.allSettled([
      forwardAttempted ? removeForwards(knownPort) : Promise.resolve(),
      paths ? removeWorkingJars(paths) : Promise.resolve(),
    ]),
  };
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

export class FramedReader {
  private chunks: Buffer[] = [];
  private firstChunkOffset = 0;
  private total = 0;
  private waiters: {
    n: number;
    kind: ReadKind;
    resolve: (b: Buffer) => void;
    reject: (e: Error) => void;
  }[] = [];
  private err: ScrcpyStreamError | null = null;
  private ended = false;

  constructor(public readonly sock: Socket) {
    sock.on("data", (d: Buffer) => {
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
      this.flush();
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

  // Terminal failure: record the first cause, reject pending reads, drop the
  // buffer, and destroy the socket so no further data can accumulate.
  private fail(e: ScrcpyStreamError) {
    if (this.err) return;
    this.err = e;
    this.chunks.length = 0;
    this.firstChunkOffset = 0;
    this.total = 0;
    while (this.waiters.length) this.waiters.shift()!.reject(e);
    try {
      this.sock.destroy();
    } catch {}
  }

  // Socket end/close. A pending header read with an empty buffer is a clean
  // frame-boundary EOF; anything else means the stream was cut mid-packet.
  private endStream() {
    if (this.err || this.ended) return;
    this.ended = true;
    while (this.waiters.length) {
      const w = this.waiters.shift()!;
      w.reject(this.endError(w.n, w.kind));
    }
  }

  private endError(needed: number, kind: ReadKind) {
    const had = this.total;
    if (kind === "header" && had === 0) {
      return new ScrcpyStreamError("clean-eof", "scrcpy video stream ended cleanly");
    }
    return new ScrcpyStreamError(
      kind === "header" ? "truncated-header" : "truncated-payload",
      `scrcpy stream ended mid-${kind} (needed ${needed}, had ${had})`,
      { needed, had },
    );
  }

  read(n: number, kind: ReadKind): Promise<Buffer> {
    if (this.err) return Promise.reject(this.err);
    if (this.ended && this.total < n) return Promise.reject(this.endError(n, kind));
    return new Promise((resolve, reject) => {
      if (!this.waiters.length && this.total >= n) resolve(this.consume(n));
      else this.waiters.push({ n, kind, resolve, reject });
    });
  }

  prepend(data: Buffer): void {
    if (data.length === 0) return;
    if (this.firstChunkOffset > 0 && this.chunks.length > 0) {
      this.chunks[0] = this.chunks[0].subarray(this.firstChunkOffset);
      this.firstChunkOffset = 0;
    }
    this.chunks.unshift(data);
    this.total += data.length;
    this.flush();
  }

  private consume(n: number): Buffer {
    const first = this.chunks[0];
    const firstAvailable = first.length - this.firstChunkOffset;
    if (firstAvailable >= n) {
      const out = first.subarray(
        this.firstChunkOffset,
        this.firstChunkOffset + n,
      );
      this.firstChunkOffset += n;
      this.total -= n;
      if (this.firstChunkOffset === first.length) {
        this.chunks.shift();
        this.firstChunkOffset = 0;
      }
      return out;
    }

    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const chunk = this.chunks[0];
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
        this.chunks.shift();
        this.firstChunkOffset = 0;
      }
    }
    return out;
  }

  private flush() {
    while (this.waiters.length && this.total >= this.waiters[0].n) {
      const w = this.waiters.shift()!;
      w.resolve(this.consume(w.n));
    }
  }
}

export function parseFrameHeader(
  header: Buffer,
  protocol: ScrcpyProtocol,
):
  | { kind: "session"; width: number; height: number; clientResized: boolean }
  | {
      kind: "frame";
      size: number;
      pts: bigint;
      isConfig: boolean;
      isKey: boolean;
    } {
  const ptsRaw = header.readBigUInt64BE(0);
  if (protocol === 4 && (ptsRaw & PACKET_V4_FLAG_SESSION) !== 0n) {
    return {
      kind: "session",
      width: header.readUInt32BE(4),
      height: header.readUInt32BE(8),
      clientResized: (ptsRaw & (1n << 32n)) !== 0n,
    };
  }
  const size = header.readUInt32BE(8);
  if (size === 0 || size > 16 * 1024 * 1024) {
    throw new ScrcpyStreamError(
      "invalid-frame-size",
      `invalid scrcpy frame size: ${size}`,
      { size },
    );
  }
  const isConfig =
    protocol === 4
      ? (ptsRaw & PACKET_V4_FLAG_CONFIG) !== 0n
      : (ptsRaw & PACKET_FLAG_CONFIG) !== 0n;
  const isKey =
    protocol === 4
      ? (ptsRaw & PACKET_V4_FLAG_KEY_FRAME) !== 0n
      : (ptsRaw & PACKET_FLAG_KEY_FRAME) !== 0n;
  const pts = ptsRaw & ~(protocol === 4 ? PACKET_V4_FLAGS : PACKET_V3_FLAGS);
  return { kind: "frame", size, pts, isConfig, isKey };
}

async function connectOnce(
  port: number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const s = createConnection({ host: "127.0.0.1", port });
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

    if (streamMetaOffset + 12 > buf.length) continue;
    const codecName = CODEC_NAMES[buf.readUInt32BE(streamMetaOffset)];
    if (!codecName) continue;

    // A v4 session flag has its high bit set. A valid v3 width never does.
    const firstWord = buf.readUInt32BE(streamMetaOffset + 4);
    const protocol = firstWord & 0x80000000 ? 4 : 3;
    const sizeOffset = streamMetaOffset + (protocol === 4 ? 8 : 4);
    if (sizeOffset + 8 > buf.length) continue;
    const width = protocol === 4 ? buf.readUInt32BE(sizeOffset) : firstWord;
    const height = buf.readUInt32BE(sizeOffset + 4);
    if (width < 1 || height < 1 || width > 16_384 || height > 16_384) continue;

    return {
      deviceName: buf.toString("utf8", offset, streamMetaOffset).replace(/\0+$/, ""),
      codecName,
      width,
      height,
      protocol,
      extra: buf.subarray(sizeOffset + 8),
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
  const startupController = new AbortController();
  const { signal } = startupController;
  const device = scrcpyDevice(runtime, timeouts, serial, scid, signal);
  const checkStartup = () => throwIfAborted(signal, "scrcpy startup aborted");
  const step = <T>(timeout: number, label: string, operation: (signal: AbortSignal) => Promise<T>) =>
    withDeadline(runtime, signal, timeout, label, operation);
  let startupComplete = false;
  let localPort: number | null = null;
  let proc: ChildProcess | null = null;
  let childSettled = true;
  const childDone = Promise.withResolvers<void>();
  let videoSock: Socket | null = null;
  let controlSock: Socket | null = null;
  let closeTask: Promise<void> | null = null;

  const externalAbort = () => {
    const reason = abortError(opts.signal!, "scrcpy startup aborted");
    startupController.abort(reason);
    if (startupComplete) {
      void closeWithReason(reason).catch((err) => {
        console.error("[scrcpy] cleanup failed:", err);
      });
    }
  };

  function closeWithReason(reason: Error): Promise<void> {
    if (closeTask) return closeTask;
    opts.signal?.removeEventListener("abort", externalAbort);
    startupController.abort(reason);
    for (const socket of [videoSock, controlSock]) {
      try {
        socket?.destroy();
      } catch {}
    }
    // SIGTERM goes out now; the cleanup below waits for the exit (escalating
    // to SIGKILL) before removing forwards and jars.
    const stopping =
      proc && !childSettled
        ? terminateChild(proc, {
            exited: childDone.promise,
            graceMs: timeouts.processExitMs,
            label: "scrcpy process",
            setTimer: runtime.setTimer,
            clearTimer: runtime.clearTimer,
          })
        : null;
    closeTask = (async () => {
      const cleanupErrors: unknown[] = [];
      if (stopping) {
        try {
          await stopping;
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      for (const result of await device.cleanup(localPort)) {
        if (result.status === "rejected") cleanupErrors.push(result.reason);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(cleanupErrors, "scrcpy cleanup failed");
      }
    })();
    return closeTask;
  }

  opts.signal?.addEventListener("abort", externalAbort, { once: true });
  if (opts.signal?.aborted) externalAbort();

  try {
    checkStartup();
    const jar = await step(timeouts.pushMs, "locating scrcpy server", () => runtime.ensureServer());
    const fingerprint = await step(timeouts.pushMs, "hashing scrcpy server", () =>
      runtime.serverFingerprint(jar),
    );
    const workingJar = await device.prepareJar(jar, fingerprint);
    checkStartup();
    localPort = await device.forward();
    checkStartup();

    proc = runtime.spawnAdb(serial, [
      "shell",
      `CLASSPATH=${workingJar}`,
      "app_process",
      "/",
      "com.genymobile.scrcpy.Server",
      SCRCPY_VERSION,
      `scid=${scid}`,
      "log_level=info",
      "audio=false",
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
    const settle = (startupError: Error) => {
      if (childSettled) return;
      childSettled = true;
      childDone.resolve();
      if (!startupComplete) startupController.abort(startupError);
    };
    proc.once("error", (err) =>
      settle(new Error(`scrcpy process failed during startup: ${err.message}`)),
    );
    proc.once("exit", (code, signal) => {
      // A server stack trace belongs in the log, never the public message.
      settle(new CommandFailureError(
        "adb-failed",
        `scrcpy process exited during startup (code=${code ?? "null"}, signal=${signal ?? "none"})`,
        stderrTail.trim() || undefined,
      ));
    });
    proc.stdout?.on("data", (b: Buffer) =>
      process.stdout.write(`[scrcpy] ${b}`),
    );
    proc.stderr?.on("data", (b: Buffer) => {
      stderrTail = `${stderrTail}${b.toString("utf8")}`.slice(-8_192);
      process.stderr.write(`[scrcpy] ${b}`);
    });

    await step(
      timeouts.socketReadyMs,
      `waiting for scrcpy abstract socket @scrcpy_${scid}`,
      device.waitForSocket,
    );

    const connect = (channel: "video" | "control") =>
      step(timeouts.connectMs, `connecting scrcpy ${channel} socket`, (signal) =>
        runtime.connect(localPort!, timeouts.connectMs, signal),
      );
    videoSock = await connect("video");
    // Listen before the next await. Bun drops socket data that arrives while
    // no `data` listener is attached (#162), and scrcpy writes to the video
    // socket early: the dummy byte on accept, and the device name as soon as
    // it accepts the control socket, which can be before this side resumes.
    const reader = new FramedReader(videoSock);
    checkStartup();
    controlSock = await connect("control");
    checkStartup();
    controlSock.on("data", () => {});

    const preambleBytes = await step(timeouts.preambleMs, "reading scrcpy video preamble", () =>
      reader.read(81, "header"),
    );
    checkStartup();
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
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY_FRAME = 1n << 62n;
const PACKET_V4_FLAG_SESSION = 1n << 63n;
const PACKET_V4_FLAG_CONFIG = 1n << 62n;
const PACKET_V4_FLAG_KEY_FRAME = 1n << 61n;
const PACKET_V3_FLAGS = PACKET_FLAG_CONFIG | PACKET_FLAG_KEY_FRAME;
const PACKET_V4_FLAGS =
  PACKET_V4_FLAG_SESSION | PACKET_V4_FLAG_CONFIG | PACKET_V4_FLAG_KEY_FRAME;

export async function readFrame(
  reader: FramedReader,
  protocol: ScrcpyProtocol,
): Promise<VideoPacket | null> {
  let header: Buffer;
  try {
    header = await reader.read(12, "header");
  } catch (e) {
    // A clean EOF at a frame boundary is the only non-error stream end; every
    // other failure (truncation, overflow, socket error) propagates with its
    // original cause so callers can classify it.
    if (e instanceof ScrcpyStreamError && e.code === "clean-eof") return null;
    throw e;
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

  const data = await reader.read(parsed.size, "payload");
  return {
    type: "frame",
    data,
    pts: parsed.pts,
    isConfig: parsed.isConfig,
    isKey: parsed.isKey,
  };
}
