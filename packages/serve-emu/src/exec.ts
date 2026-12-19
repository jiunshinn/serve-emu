import {
  spawn,
  type ChildProcessByStdio,
} from "node:child_process";
import type { Readable } from "node:stream";

// Bun serves HTTP and pumps video on one JS thread. All short-lived adb and
// emulator commands go through this bounded executor so request bursts cannot
// create an unbounded promise queue or subprocess fan-out.

const DEFAULT_EXEC_MAX_ACTIVE = 8;
const DEFAULT_EXEC_MAX_QUEUED = 64;
const DEFAULT_EXEC_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_EXEC_INTERACTIVE_ACTIVE_RESERVE = 1;
const DEFAULT_EXEC_INTERACTIVE_QUEUE_RESERVE = 8;
export const MAX_EXEC_TIMEOUT_MS = 2_147_483_647;

export type ExecLane = "interactive" | "default" | "background";

export type ExecErrorCode =
  | "queue-full"
  | "deadline-exceeded"
  | "aborted"
  | "output-limit";

export class ExecError extends Error {
  constructor(
    readonly code: ExecErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ExecError";
  }
}

export type ExecOpts = {
  /** Overall deadline, including time spent waiting for an executor slot. */
  timeout?: number;
  /** Combined stdout and stderr byte budget. */
  maxBuffer?: number;
  signal?: AbortSignal;
  lane?: ExecLane;
};

export type ExecResult<T extends string | Buffer> = {
  status: number | null;
  /** Exit signal, or the signal sent if the deadline precedes exit. */
  signal: NodeJS.Signals | null;
  stdout: T;
  stderr: string;
  timedOut: boolean;
  error: Error | null;
};

export type ExecSnapshot = {
  active: number;
  queued: number;
  oldestQueuedAgeMs: number | null;
  limits: {
    active: number;
    queued: number;
    outputBytes: number;
    interactiveActiveReserve: number;
    interactiveQueueReserve: number;
  };
  lanes: Record<ExecLane, { active: number; queued: number }>;
  totals: {
    submitted: number;
    started: number;
    settled: number;
    succeeded: number;
    failed: number;
    rejected: number;
    timedOut: number;
    aborted: number;
    outputLimited: number;
  };
};

export type ExecClock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(timer: unknown): void;
};

export type ExecSpawner = (
  cmd: string,
  args: string[],
) => ExecChild;

export type ProcessExecutorOptions = {
  maxActive?: number;
  maxQueued?: number;
  defaultMaxBuffer?: number;
  interactiveActiveReserve?: number;
  interactiveQueueReserve?: number;
  spawn?: ExecSpawner;
  clock?: ExecClock;
};

const SYSTEM_CLOCK: ExecClock = {
  now: Date.now,
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) =>
    clearTimeout(timer as ReturnType<typeof setTimeout>),
};

const LANE_PRIORITY: Record<ExecLane, number> = {
  interactive: 0,
  default: 1,
  background: 2,
};

type ExecEncoding = "utf8" | "buffer";
type ExecOutput = string | Buffer;
type JobState = "queued" | "active" | "settled";
type ExecChild = ChildProcessByStdio<null, Readable, Readable>;

type NormalizedExecOpts = {
  timeout: number;
  maxBuffer: number;
  signal?: AbortSignal;
  lane: ExecLane;
};

type ExecJob = {
  id: number;
  cmd: string;
  args: string[];
  opts: NormalizedExecOpts;
  encoding: ExecEncoding;
  state: JobState;
  submittedAt: number;
  resolve: (result: ExecResult<ExecOutput>) => void;
  deadlineTimer: unknown | null;
  abortListener: (() => void) | null;
  child: ExecChild | null;
  stdoutChunks: Buffer[];
  stderrChunks: Buffer[];
  outputBytes: number;
  terminalError: Error | null;
  timedOut: boolean;
  killRequested: boolean;
};

function integer(
  value: number | undefined,
  fallback: number,
  name: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  const parsed = value ?? fallback;
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new TypeError(
      `${name} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return parsed;
}

function isSettled(job: ExecJob): boolean {
  return job.state === "settled";
}

function normalizedOptions(
  options: ExecOpts,
  defaultMaxBuffer: number,
): NormalizedExecOpts {
  const timeout = integer(options.timeout, 0, "timeout", 0, MAX_EXEC_TIMEOUT_MS);
  const maxBuffer = integer(options.maxBuffer, defaultMaxBuffer, "maxBuffer", 0);
  const lane = options.lane ?? "default";
  if (
    lane !== "interactive" &&
    lane !== "default" &&
    lane !== "background"
  ) {
    throw new TypeError("lane must be interactive, default, or background");
  }
  return { timeout, maxBuffer, signal: options.signal, lane };
}

function abortError(signal: AbortSignal): ExecError {
  return new ExecError("aborted", "command was aborted", {
    cause: signal.reason,
  });
}

function emptyResult(
  encoding: ExecEncoding,
  error: Error,
  timedOut = false,
): ExecResult<ExecOutput> {
  return {
    status: null,
    signal: null,
    stdout: encoding === "buffer" ? Buffer.alloc(0) : "",
    stderr: "",
    timedOut,
    error,
  };
}

/**
 * Bounded, priority-aware executor for short-lived subprocesses.
 *
 * The command deadline begins before queue admission. At the deadline the
 * caller gets a result, but the child keeps its permit until `close`.
 */
export class ProcessExecutor {
  readonly #maxActive: number;
  readonly #maxQueued: number;
  readonly #defaultMaxBuffer: number;
  readonly #interactiveActiveReserve: number;
  readonly #interactiveQueueReserve: number;
  readonly #spawn: ExecSpawner;
  readonly #clock: ExecClock;
  readonly #queue: ExecJob[] = [];
  readonly #active = new Map<number, ExecJob>();
  #activeInteractive = 0;
  readonly #totals = {
    submitted: 0,
    started: 0,
    settled: 0,
    succeeded: 0,
    failed: 0,
    rejected: 0,
    timedOut: 0,
    aborted: 0,
    outputLimited: 0,
  };
  #nextId = 1;

  constructor(options: ProcessExecutorOptions = {}) {
    const maxActive = integer(options.maxActive, DEFAULT_EXEC_MAX_ACTIVE, "maxActive", 1);
    this.#maxActive = maxActive;
    const maxQueued = integer(options.maxQueued, DEFAULT_EXEC_MAX_QUEUED, "maxQueued", 0);
    this.#maxQueued = maxQueued;
    this.#defaultMaxBuffer = integer(
      options.defaultMaxBuffer,
      DEFAULT_EXEC_MAX_OUTPUT_BYTES,
      "defaultMaxBuffer",
      0,
    );
    this.#interactiveActiveReserve = integer(
      options.interactiveActiveReserve,
      Math.min(DEFAULT_EXEC_INTERACTIVE_ACTIVE_RESERVE, maxActive - 1),
      "interactiveActiveReserve",
      0,
      maxActive - 1,
    );
    this.#interactiveQueueReserve = integer(
      options.interactiveQueueReserve,
      Math.min(DEFAULT_EXEC_INTERACTIVE_QUEUE_RESERVE, Math.floor(maxQueued / 4)),
      "interactiveQueueReserve",
      0,
      maxQueued,
    );
    this.#spawn =
      options.spawn ??
      ((cmd, args) =>
        spawn(cmd, args, {
          stdio: ["ignore", "pipe", "pipe"],
        }));
    this.#clock = options.clock ?? SYSTEM_CLOCK;
  }

  execText(
    cmd: string,
    args: string[],
    options: ExecOpts = {},
  ): Promise<ExecResult<string>> {
    return this.#submit(cmd, args, options, "utf8") as Promise<
      ExecResult<string>
    >;
  }

  execBuffer(
    cmd: string,
    args: string[],
    options: ExecOpts = {},
  ): Promise<ExecResult<Buffer>> {
    return this.#submit(cmd, args, options, "buffer") as Promise<
      ExecResult<Buffer>
    >;
  }

  snapshot(): ExecSnapshot {
    const lanes = Object.fromEntries(
      Object.keys(LANE_PRIORITY).map((lane) => [lane, { active: 0, queued: 0 }]),
    ) as ExecSnapshot["lanes"];
    for (const job of this.#active.values()) lanes[job.opts.lane].active++;
    let oldestSubmittedAt = Infinity;
    for (const job of this.#queue) {
      lanes[job.opts.lane].queued++;
      if (job.submittedAt < oldestSubmittedAt) oldestSubmittedAt = job.submittedAt;
    }
    const now = this.#clock.now();
    return {
      active: this.#active.size,
      queued: this.#queue.length,
      oldestQueuedAgeMs:
        this.#queue.length === 0 ? null : Math.max(0, now - oldestSubmittedAt),
      limits: {
        active: this.#maxActive,
        queued: this.#maxQueued,
        outputBytes: this.#defaultMaxBuffer,
        interactiveActiveReserve: this.#interactiveActiveReserve,
        interactiveQueueReserve: this.#interactiveQueueReserve,
      },
      lanes,
      totals: { ...this.#totals },
    };
  }

  #submit(
    cmd: string,
    args: string[],
    options: ExecOpts,
    encoding: ExecEncoding,
  ): Promise<ExecResult<ExecOutput>> {
    if (!cmd) throw new TypeError("cmd must not be empty");
    const opts = normalizedOptions(options, this.#defaultMaxBuffer);
    this.#totals.submitted++;

    if (opts.signal?.aborted) {
      return this.#failEarly(encoding, abortError(opts.signal), "aborted");
    }
    if (
      !this.#canStartLane(opts.lane) &&
      !this.#queueHasCapacity(opts.lane)
    ) {
      return this.#failEarly(
        encoding,
        new ExecError(
          "queue-full",
          `command queue has no capacity for ${opts.lane} work`,
        ),
        "rejected",
      );
    }

    let resolve!: (result: ExecResult<ExecOutput>) => void;
    const promise = new Promise<ExecResult<ExecOutput>>((done) => {
      resolve = done;
    });
    const job: ExecJob = {
      id: this.#nextId++,
      cmd,
      args: [...args],
      opts,
      encoding,
      state: "queued",
      submittedAt: this.#clock.now(),
      resolve,
      deadlineTimer: null,
      abortListener: null,
      child: null,
      stdoutChunks: [],
      stderrChunks: [],
      outputBytes: 0,
      terminalError: null,
      timedOut: false,
      killRequested: false,
    };

    if (opts.signal) {
      const onAbort = () =>
        this.#stop(job, abortError(opts.signal!), false);
      job.abortListener = onAbort;
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
    }
    if (isSettled(job)) return promise;

    if (opts.timeout > 0) {
      const timer = this.#clock.setTimeout(
        () =>
          this.#stop(
            job,
            new ExecError(
              "deadline-exceeded",
              `command deadline exceeded after ${opts.timeout}ms`,
            ),
            true,
          ),
        opts.timeout,
      );
      if (isSettled(job)) this.#clock.clearTimeout(timer);
      else job.deadlineTimer = timer;
    }
    if (isSettled(job)) return promise;

    if (this.#canStartLane(job.opts.lane)) this.#start(job);
    else this.#queue.push(job);
    return promise;
  }

  #failEarly(
    encoding: ExecEncoding,
    error: Error,
    key: "aborted" | "rejected",
  ): Promise<ExecResult<ExecOutput>> {
    this.#totals.settled++;
    this.#totals.failed++;
    this.#totals[key]++;
    return Promise.resolve(emptyResult(encoding, error));
  }

  #start(job: ExecJob): void {
    if (job.state !== "queued") return;
    job.state = "active";
    this.#active.set(job.id, job);
    if (job.opts.lane === "interactive") this.#activeInteractive++;
    this.#totals.started++;

    let child: ExecChild;
    try {
      child = this.#spawn(job.cmd, job.args);
    } catch (error) {
      job.terminalError =
        error instanceof Error ? error : new Error(String(error));
      this.#finishActive(job, null, null);
      return;
    }
    job.child = child;
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.#collect(job, "stdout", chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      this.#collect(job, "stderr", chunk);
    });
    child.once("error", (error) => {
      this.#processError(job, error);
    });
    child.stdout.once("error", (error) => this.#processError(job, error));
    child.stderr.once("error", (error) => this.#processError(job, error));
    child.once("close", (status, signal) => {
      this.#finishActive(job, status, signal);
    });

    // Cover an abort/deadline fired synchronously inside an injected spawner.
    if (job.terminalError) this.#kill(job);
    if (job.timedOut) this.#expireActive(job);
  }

  #collect(
    job: ExecJob,
    target: "stdout" | "stderr",
    value: Buffer | string,
  ): void {
    if (job.state !== "active" || job.terminalError) return;
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (chunk.byteLength > job.opts.maxBuffer - job.outputBytes) {
      job.terminalError = new ExecError(
        "output-limit",
        `combined stdout and stderr exceed ${job.opts.maxBuffer} bytes`,
      );
      this.#totals.outputLimited++;
      this.#kill(job);
      return;
    }
    job.outputBytes += chunk.byteLength;
    (target === "stdout" ? job.stdoutChunks : job.stderrChunks).push(chunk);
  }

  #processError(job: ExecJob, error: Error): void {
    if (job.state !== "active") return;
    job.terminalError ??= error;
    this.#kill(job);
  }

  #stop(job: ExecJob, error: ExecError, timedOut: boolean): void {
    if (job.state === "settled") return;
    const key = timedOut ? "timedOut" : "aborted";
    if (job.state === "queued") {
      if (timedOut) job.timedOut = true;
      this.#totals[key]++;
      this.#finishQueued(job, error, timedOut);
      return;
    }
    if (!job.terminalError) {
      if (timedOut) job.timedOut = true;
      job.terminalError = error;
      this.#totals[key]++;
    }
    this.#kill(job);
    // A previous abort or output limit still has the same overall deadline.
    if (timedOut) this.#expireActive(job);
  }

  #expireActive(job: ExecJob): void {
    const child = job.child;
    if (!child || job.state !== "active") return;
    // Descendants can keep both pipes open after the direct child exits.
    // Stop reading so they cannot delay close and block the next command.
    child.stdout.destroy();
    child.stderr.destroy();
    // Even an exit code of zero cannot confirm success with incomplete output.
    const signal = child.signalCode ?? (child.killed ? "SIGKILL" : null);
    this.#settleActive(job, null, signal);
  }

  #kill(job: ExecJob): void {
    if (job.state !== "active" || !job.child || job.killRequested) return;
    if (job.child.exitCode !== null || job.child.signalCode !== null) return;
    job.killRequested = true;
    try {
      job.child.kill("SIGKILL");
    } catch (error) {
      job.terminalError ??=
        error instanceof Error ? error : new Error(String(error));
    }
  }

  #finishQueued(job: ExecJob, error: Error, timedOut: boolean): void {
    if (job.state !== "queued") return;
    job.state = "settled";
    const index = this.#queue.indexOf(job);
    if (index >= 0) this.#queue.splice(index, 1);
    this.#settle(job, emptyResult(job.encoding, error, timedOut), false);
  }

  #finishActive(
    job: ExecJob,
    status: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (!this.#active.delete(job.id)) return;
    if (job.opts.lane === "interactive") this.#activeInteractive--;
    if (isSettled(job)) this.#drain();
    else this.#settleActive(job, status, signal);
  }

  #settleActive(
    job: ExecJob,
    status: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (job.state !== "active") return;
    job.state = "settled";
    const stdoutBuffer =
      job.stdoutChunks.length === 0
        ? Buffer.alloc(0)
        : job.stdoutChunks.length === 1
          ? job.stdoutChunks[0]!
          : Buffer.concat(job.stdoutChunks);
    const stderr =
      job.stderrChunks.length === 0
        ? ""
        : job.stderrChunks.length === 1
          ? job.stderrChunks[0]!.toString("utf8")
          : Buffer.concat(job.stderrChunks).toString("utf8");
    const result: ExecResult<ExecOutput> = {
      status,
      signal,
      stdout:
        job.encoding === "buffer"
          ? stdoutBuffer
          : stdoutBuffer.toString("utf8"),
      stderr,
      timedOut: job.timedOut,
      error: job.terminalError,
    };
    // A child that cannot exit must not retain the collected chunks.
    job.stdoutChunks = [];
    job.stderrChunks = [];
    this.#settle(job, result, status === 0 && !result.error);
  }

  /** Releases a settled job's resources, counts it, and starts the next one. */
  #settle(job: ExecJob, result: ExecResult<ExecOutput>, succeeded: boolean): void {
    this.#dispose(job);
    this.#totals.settled++;
    this.#totals[succeeded ? "succeeded" : "failed"]++;
    job.resolve(result);
    this.#drain();
  }

  #dispose(job: ExecJob): void {
    if (job.deadlineTimer !== null) {
      this.#clock.clearTimeout(job.deadlineTimer);
      job.deadlineTimer = null;
    }
    if (job.abortListener && job.opts.signal) {
      job.opts.signal.removeEventListener("abort", job.abortListener);
      job.abortListener = null;
    }
  }

  #canStartLane(lane: ExecLane): boolean {
    if (this.#active.size >= this.#maxActive) return false;
    if (lane !== "background") return true;
    const reserve = Math.max(0, this.#interactiveActiveReserve - this.#activeInteractive);
    return this.#active.size < this.#maxActive - reserve;
  }

  #queueHasCapacity(lane: ExecLane): boolean {
    if (this.#queue.length >= this.#maxQueued) return false;
    if (lane === "interactive") return true;
    let nonInteractive = 0;
    for (const job of this.#queue) {
      if (job.opts.lane !== "interactive") nonInteractive++;
    }
    return nonInteractive < this.#maxQueued - this.#interactiveQueueReserve;
  }

  #drain(): void {
    while (this.#active.size < this.#maxActive && this.#queue.length > 0) {
      let nextIndex = -1;
      for (let index = 0; index < this.#queue.length; index++) {
        const candidate = this.#queue[index]!;
        if (!this.#canStartLane(candidate.opts.lane)) continue;
        if (
          nextIndex === -1 ||
          LANE_PRIORITY[candidate.opts.lane] <
            LANE_PRIORITY[this.#queue[nextIndex]!.opts.lane]
        ) {
          nextIndex = index;
        }
      }
      if (nextIndex === -1) return;
      const [next] = this.#queue.splice(nextIndex, 1);
      if (next?.state === "queued") this.#start(next);
    }
  }
}

const defaultExecutor = new ProcessExecutor();

export function execText(
  cmd: string,
  args: string[],
  opts: ExecOpts = {},
): Promise<ExecResult<string>> {
  return defaultExecutor.execText(cmd, args, opts);
}

export function execBuffer(
  cmd: string,
  args: string[],
  opts: ExecOpts = {},
): Promise<ExecResult<Buffer>> {
  return defaultExecutor.execBuffer(cmd, args, opts);
}

export function getExecSnapshot(): ExecSnapshot {
  return defaultExecutor.snapshot();
}
