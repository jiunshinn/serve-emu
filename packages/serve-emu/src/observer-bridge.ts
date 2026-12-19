import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { adbText, terminateChild } from "./adb-command.ts";
import { CommandFailureError, type CommandFailureCode } from "./command-failure.ts";
import { parseAccessibilitySnapshot, type AccessibilitySnapshot } from "./shared/api-contracts.ts";

type Snapshot = AccessibilitySnapshot & { width: number; height: number; windowId?: number };
type Reply = Snapshot | null | "limit" | "display";
type Dependencies = {
  adb?: typeof adbText;
  launch?: (args: string[]) => ChildProcessWithoutNullStreams;
  startupMs?: number;
  readMs?: number;
  idleMs?: number;
  maxBytes?: number;
};

function failure(code: CommandFailureCode = "adb-failed") {
  return new CommandFailureError(code, "Could not read the Android accessibility observer");
}

function decode(line: Buffer): Reply {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line));
  if (value?.error === "unavailable") return null;
  if (value?.error === "limit" || value?.error === "display") return value.error;
  const { width, height, nodes, windowId } = value;
  if (windowId !== undefined &&
      (!Number.isInteger(windowId) || windowId < -2147483648 || windowId > 2147483647)) {
    throw failure();
  }
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 4096) throw failure();
  for (const size of [width, height]) {
    if (!Number.isSafeInteger(size) || size <= 0 || size > 65535) throw failure();
  }
  const snapshot = parseAccessibilitySnapshot({
    ok: true,
    capturedAt: new Date().toISOString(),
    nodes,
  });
  for (const { bounds: { left, top, right, bottom } } of snapshot.nodes) {
    if (![left, top, right, bottom].every(Number.isInteger) ||
        left < 0 || top < 0 || left >= right || top >= bottom ||
        right > width || bottom > height) throw failure();
  }
  return { ...snapshot, width, height, ...(windowId !== undefined && { windowId }) };
}

async function bounded<T>(task: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        abort = () => reject(failure("adb-aborted"));
        timer = setTimeout(() => reject(failure("adb-timeout")), ms);
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function createObserverBridge(
  serial: string,
  jarPath: string,
  sessionSignal: AbortSignal,
  deps: Dependencies = {},
) {
  const adb = deps.adb ?? adbText;
  const launch = deps.launch ?? ((args) => spawn("adb", args, { stdio: "pipe" }));
  const lifetime = new AbortController();
  const maxBytes = Math.min(deps.maxBytes ?? Infinity, 1024 * 1024);
  let idle: ReturnType<typeof setTimeout> | undefined;
  let active: ReturnType<typeof connect> | undefined;
  let flight: Promise<Snapshot> | undefined;
  let closing: Promise<void> | undefined;
  let cleanup = Promise.resolve();

  async function remove(path: string) {
    try {
      await bounded(adb(serial, ["shell", "rm", "-f", path], {
        operation: "remove observer", timeout: 2000,
      }), 2200);
    } catch {
      // A disconnected device can no longer accept cleanup commands.
    }
  }

  function connect(path: string) {
    const child = launch(["-s", serial, "shell", "-T", `CLASSPATH=${path} app_process / ServeEmuObserver`]);
    let pending: {
      resolve: (result: Reply) => void;
      reject: (error: Error) => void;
    } | undefined;
    let exited = false;
    let stopped = false;
    let buffer = Buffer.alloc(0);
    let used = 0;
    const exit = new Promise<void>((resolve) => {
      function ended() {
        exited = true;
        resolve();
        stop();
      }
      child.once("exit", ended);
      child.once("close", ended);
    });

    function stop(code: CommandFailureCode = "adb-failed", graceful = false) {
      if (stopped) return;
      stopped = true;
      clearTimeout(idle);
      active = undefined;
      pending?.reject(failure(code));
      pending = undefined;
      cleanup = (async () => {
        if (graceful && !exited) {
          try {
            child.stdin.end("quit\n");
            await bounded(exit, 250);
          } catch {
            // A blocked helper or a broken pipe requires process termination.
          }
        }
        child.stdin.destroy();
        if (!exited) {
          await terminateChild(child, {
            exited: exit, graceMs: 250, label: "observer",
          }).catch(() => {});
        }
        child.stdout.destroy();
        child.stderr.destroy();
        await remove(path);
      })();
    }

    for (const stream of [child.stdin, child.stderr, child.stdout]) {
      stream.on("error", () => stop());
    }
    child.on("error", () => stop());
    child.stderr.resume();
    child.stdout.once("end", () => stop());
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      // There is exactly one reply per request. Never queue unsolicited data.
      const newline = chunk.indexOf(10);
      if (!pending || (newline !== -1 && newline !== chunk.length - 1)) return stop();
      const length = newline === -1 ? chunk.length : newline;
      if (used + length > maxBytes) return stop("adb-output-limit");
      if (used + length > buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(used + length, buffer.length * 2, 4096)));
        buffer.copy(next, 0, 0, used);
        buffer = next;
      }
      chunk.copy(buffer, used, 0, length);
      used += length;
      if (newline === -1) return;
      try {
        pending.resolve(decode(buffer.subarray(0, used)));
        pending = undefined;
        used = 0;
      } catch {
        stop();
      }
    });

    function request() {
      return new Promise<Reply>((resolve, reject) => {
        if (stopped) return reject(failure());
        pending = { resolve, reject };
        child.stdin.write("snapshot\n");
      });
    }
    return { request, stop };
  }

  async function start() {
    const path = `/data/local/tmp/serve-emu-observer-${randomUUID()}.jar`;
    const timeout = deps.startupMs ?? 10000;
    const push = new AbortController();
    const transfer = Promise.resolve().then(() => {
      push.signal.throwIfAborted();
      return adb(serial, ["push", jarPath, path], {
        operation: "push observer", timeout,
      }, { signal: push.signal });
    });
    try {
      await bounded(transfer, timeout, lifetime.signal);
      if (lifetime.signal.aborted) throw failure("adb-aborted");
      active = connect(path);
      return active;
    } catch (err) {
      push.abort();
      // Give the cancelled adb writer time to exit before removing the file.
      cleanup = bounded(transfer, 500).catch(() => {}).then(() => remove(path));
      throw err;
    }
  }

  async function capture(): Promise<Snapshot> {
    await cleanup;
    if (lifetime.signal.aborted) throw failure("adb-aborted");
    let result: Reply;
    try {
      const cold = !active;
      const helper = active ?? await start();
      if (lifetime.signal.aborted) throw failure("adb-aborted");
      const read = (ms: number) => bounded(helper.request(), deps.readMs ?? ms, lifetime.signal);
      result = await read(cold ? 6500 : 3000);
      // Android can briefly have no active window, even at startup. Only
      // repeat an explicit missing-tree response, never a control action.
      if (!result) {
        await sleep(40, undefined, { signal: lifetime.signal });
        result = await read(3000);
      }
    } catch (err) {
      active?.stop();
      throw failure(lifetime.signal.aborted ? "adb-aborted" :
        err instanceof CommandFailureError ? err.code : "adb-failed");
    }
    if (result === "limit") {
      throw new CommandFailureError("adb-output-limit", "The Android screen exceeds the observer limits");
    }
    if (result === "display") {
      throw new CommandFailureError("adb-failed", "The active window is on a different display");
    }
    // A missing root is transient. Keep the process for the next read.
    if (!result) throw failure("adb-device-unavailable");
    return result;
  }

  function read(): Promise<Snapshot> {
    if (lifetime.signal.aborted) return Promise.reject(failure("adb-aborted"));
    clearTimeout(idle);
    return flight ??= capture().finally(() => {
      flight = undefined;
      const helper = active;
      if (!helper) return;
      idle = setTimeout(() => helper.stop("adb-aborted", true), deps.idleMs ?? 60_000);
      idle.unref?.();
    });
  }

  function close(): Promise<void> {
    if (closing) return closing;
    sessionSignal.removeEventListener("abort", close);
    lifetime.abort();
    active?.stop("adb-aborted", true);
    closing = (async () => {
      await flight?.catch(() => {});
      await cleanup;
    })();
    return closing;
  }

  if (sessionSignal.aborted) void close();
  else sessionSignal.addEventListener("abort", close, { once: true });
  return { read, close };
}
