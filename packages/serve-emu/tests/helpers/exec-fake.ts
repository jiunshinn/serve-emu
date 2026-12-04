import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import type { ExecResult, execText } from "../../src/exec.ts";

type ExecResultOverrides<T extends string | Buffer> = Partial<
  Omit<ExecResult<T>, "stdout">
>;

/** Builds a successful `ExecResult` with the given stdout and failure bits. */
export function execResult<T extends string | Buffer = string>(
  stdout: T = "" as T,
  options: ExecResultOverrides<T> = {},
): ExecResult<T> {
  return {
    status: options.status === undefined ? 0 : options.status,
    signal: options.signal ?? null,
    stdout,
    stderr: options.stderr ?? "",
    timedOut: options.timedOut ?? false,
    error: options.error ?? null,
  };
}

/** Builds an `ExecResult` from field overrides, with empty stdout by default. */
export function execResultOf<T extends string | Buffer = string>(
  overrides: Partial<ExecResult<T>> = {},
): ExecResult<T> {
  return execResult((overrides.stdout ?? "") as T, overrides);
}

/** A fake emulator/child process that records kill signals and can exit on demand. */
export function fakeProcess(options: {
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  throwOnKill?: boolean;
  /** Signals the fake exits on; an emulator that ignores SIGTERM uses ["SIGKILL"]. */
  exitOn?: NodeJS.Signals[];
} = {}) {
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];
  const exitOn = options.exitOn ?? ["SIGTERM", "SIGKILL"];
  const proc = Object.assign(new EventEmitter(), {
    exitCode: options.exitCode ?? null,
    signalCode: options.signalCode ?? null,
    kill(this: EventEmitter & { signalCode: NodeJS.Signals | null }, signal?: NodeJS.Signals | number) {
      killSignals.push(signal);
      if (options.throwOnKill) throw new Error("kill failed");
      if (typeof signal === "string" && exitOn.includes(signal)) {
        queueMicrotask(() => {
          this.signalCode = signal;
          this.emit("exit", null, signal);
        });
      }
      return true;
    },
  }) as unknown as ChildProcess;
  /** The emulator exiting on its own, as when the user closes its window. */
  const exit = (code = 0) => {
    Object.assign(proc, { exitCode: code });
    proc.emit("exit", code, null);
  };
  return { proc, killSignals, exit };
}

/** Records every spawn call and always returns the same child process. */
export function spawnWith(proc: ChildProcess, calls: unknown[][] = []) {
  return ((command: string, args: string[], options: unknown) => {
    calls.push([command, args, options]);
    return proc;
  }) as unknown as typeof spawn;
}

/** An exec fake that boots `Pixel_8` and answers the standard boot probes. */
export function bootedExec(adbCalls: string[] = []) {
  return (async (command: string, args: string[]) => {
    if (command === "/sdk/emulator") return execResult("Pixel_8\n");
    const adbCommand = args.slice(2).join(" ");
    adbCalls.push(adbCommand);
    if (adbCommand === "get-state") return execResult("device\n");
    if (adbCommand === "shell getprop sys.boot_completed") return execResult("1\n");
    if (adbCommand === "emu avd name") return execResult("Pixel_8\nOK\n");
    return execResult("");
  }) as typeof execText;
}
