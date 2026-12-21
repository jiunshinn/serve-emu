import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { SYSTEM_CLOCK, type TimeoutClock } from "./clock.ts";

// Bun serves HTTP and pumps video on one JS thread. All short-lived adb and
// emulator commands go through this bounded executor so request bursts cannot
// create an unbounded promise queue or subprocess fan-out.

export const MAX_EXEC_TIMEOUT_MS = 2_147_483_647;

export type ExecLane = (typeof LANES)[number];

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
  signal: NodeJS.Signals | null;
  stdout: T;
  stderr: string;
  timedOut: boolean;
  error: Error | null;
};

export type ExecSnapshot = ReturnType<ProcessExecutor["snapshot"]>;

export type ExecClock = TimeoutClock;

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

const LANES = ["interactive", "default", "background"] as const;

type ExecEncoding = "utf8" | "buffer";
type ExecOutput = string | Buffer;
type JobState = "queued" | "active" | "settled";
type ExecChild = ChildProcessByStdio<null, Readable, Readable>;

type NormalizedExecOpts = Required<Omit<ExecOpts, "signal">> & Pick<ExecOpts, "signal">;

class ExecJob {
  state: JobState = "queued";
  deadlineTimer: unknown = null;
  abortListener: (() => void) | null = null;
  child: ExecChild | null = null;
  readonly stdoutChunks: Buffer[] = [];
  readonly stderrChunks: Buffer[] = [];
  outputBytes = 0;
  terminalError: Error | null = null;
  timedOut = false;
  killRequested = false;

  constructor(
    readonly cmd: string,
    readonly args: string[],
    readonly opts: NormalizedExecOpts,
    readonly encoding: ExecEncoding,
    readonly submittedAt: number,
    readonly resolve: (result: ExecResult<ExecOutput>) => void,
  ) {}
}

function integer(
  value: number,
  name: string,
  minimum: number,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(
      `${name} must be an integer from ${minimum} through ${maximum}`,
    );
  }
  return value;
}

function normalizedOptions(
  options: ExecOpts,
  defaultMaxBuffer: number,
): NormalizedExecOpts {
  const timeout = integer(options.timeout ?? 0, "timeout", 0, MAX_EXEC_TIMEOUT_MS);
  const maxBuffer = integer(options.maxBuffer ?? defaultMaxBuffer, "maxBuffer", 0);
  const lane = options.lane ?? "default";
  if (!LANES.includes(lane)) {
    throw new TypeError("lane must be interactive, default, or background");
  }
  return { timeout, maxBuffer, signal: options.signal, lane };
}

function abortError(signal: AbortSignal): ExecError {
  return new ExecError("aborted", "command was aborted", {
    cause: signal.reason,
  });
}

function decodeText(chunks: Buffer[]): string {
  if (!chunks.length) return "";
  return (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString("utf8");
}

function executorLimits(options: ProcessExecutorOptions) {
  const active = integer(options.maxActive ?? 4, "maxActive", 1);
  const queued = integer(options.maxQueued ?? 64, "maxQueued", 0);
  const outputBytes = integer(options.defaultMaxBuffer ?? 8 * 1024 * 1024, "defaultMaxBuffer", 0);
  // Keep room for interactive work even with custom concurrency limits.
  return {
    active, queued, outputBytes,
    interactiveActiveReserve: integer(
      options.interactiveActiveReserve ?? Math.min(1, active - 1), "interactiveActiveReserve", 0, active - 1,
    ),
    interactiveQueueReserve: integer(
      options.interactiveQueueReserve ?? Math.min(8, Math.floor(queued / 4)), "interactiveQueueReserve", 0, queued,
    ),
  };
}

/**
 * Bounded, priority-aware executor for short-lived subprocesses.
 *
 * The command deadline begins before queue admission. Active permits are held
 * until the child emits `close`, including after SIGKILL for timeout, abort, or
 * output overflow.
 */
export class ProcessExecutor {
  readonly #limits: ReturnType<typeof executorLimits>;
  readonly #spawn: ExecSpawner;
  readonly #clock: ExecClock;
  // Sets keep FIFO order within each lane and allow direct removal on cancellation.
  readonly #queues = {
    interactive: new Set<ExecJob>(),
    default: new Set<ExecJob>(),
    background: new Set<ExecJob>(),
  };
  readonly #active = { interactive: 0, default: 0, background: 0 };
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

  constructor(options: ProcessExecutorOptions = {}) {
    this.#limits = executorLimits(options);
    this.#spawn = options.spawn ?? ((cmd, args) => spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }));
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

  snapshot() {
    const lanes = {
      interactive: { active: this.#active.interactive, queued: this.#queues.interactive.size },
      default: { active: this.#active.default, queued: this.#queues.default.size },
      background: { active: this.#active.background, queued: this.#queues.background.size },
    };
    let oldest = Infinity;
    for (const lane of LANES) {
      for (const job of this.#queues[lane]) oldest = Math.min(oldest, job.submittedAt);
    }
    const now = this.#clock.now();
    return {
      active: this.#activeCount,
      queued: this.#queuedCount,
      oldestQueuedAgeMs: this.#queuedCount ? Math.max(0, now - oldest) : null,
      limits: { ...this.#limits },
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
    const opts = normalizedOptions(options, this.#limits.outputBytes);
    this.#totals.submitted++;

    if (opts.signal?.aborted) return this.#reject(encoding, abortError(opts.signal));
    if (!this.#canStartLane(opts.lane) && !this.#queueHasCapacity(opts.lane)) {
      return this.#reject(encoding, new ExecError(
        "queue-full",
        `command queue has no capacity for ${opts.lane} work`,
      ));
    }

    const { promise, resolve } = Promise.withResolvers<ExecResult<ExecOutput>>();
    const job = new ExecJob(cmd, [...args], opts, encoding, this.#clock.now(), resolve);
    if (opts.signal) {
      const onAbort = () => this.#cancel(job, abortError(opts.signal!));
      job.abortListener = onAbort;
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (opts.signal.aborted) onAbort();
    }
    if (job.state === "settled") return promise;

    if (opts.timeout > 0) {
      const timer = this.#clock.setTimeout(
        () => this.#cancel(job, new ExecError(
          "deadline-exceeded",
          `command deadline exceeded after ${opts.timeout}ms`,
        )),
        opts.timeout,
      );
      if (job.terminalError) this.#clock.clearTimeout(timer);
      else job.deadlineTimer = timer;
    }
    if (job.terminalError) return promise;

    if (this.#canStartLane(job.opts.lane)) this.#start(job);
    else this.#queues[opts.lane].add(job);
    return promise;
  }

  #reject(encoding: ExecEncoding, error: ExecError): Promise<ExecResult<ExecOutput>> {
    this.#totals.settled++;
    this.#totals.failed++;
    if (error.code === "aborted") this.#totals.aborted++;
    else this.#totals.rejected++;
    return Promise.resolve({
      status: null, signal: null,
      stdout: encoding === "buffer" ? Buffer.alloc(0) : "",
      stderr: "", timedOut: false, error,
    });
  }

  #start(job: ExecJob): void {
    if (job.state !== "queued") return;
    job.state = "active";
    this.#active[job.opts.lane]++;
    this.#totals.started++;

    let child: ExecChild;
    try {
      child = this.#spawn(job.cmd, job.args);
    } catch (error) {
      job.terminalError =
        error instanceof Error ? error : new Error(String(error));
      this.#finish(job, null, null);
      return;
    }
    job.child = child;
    const onError = (error: Error) => this.#processError(job, error);
    child.once("error", onError);
    for (const target of ["stdout", "stderr"] as const) {
      child[target].on("data", (chunk: Buffer | string) => this.#collect(job, target, chunk));
      child[target].once("error", onError);
    }
    child.once("close", (status, signal) => {
      this.#finish(job, status, signal);
    });

    // Cover an abort/deadline fired synchronously inside an injected spawner.
    if (job.terminalError) this.#kill(job);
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

  #cancel(job: ExecJob, error: ExecError): void {
    if (job.state === "settled" || job.terminalError) return;
    job.terminalError = error;
    job.timedOut = error.code === "deadline-exceeded";
    if (job.timedOut) this.#totals.timedOut++;
    else this.#totals.aborted++;

    if (job.state === "active") this.#kill(job);
    else this.#finish(job, null, null);
  }

  #kill(job: ExecJob): void {
    if (job.state !== "active" || !job.child || job.killRequested) return;
    job.killRequested = true;
    try {
      job.child.kill("SIGKILL");
    } catch (error) {
      job.terminalError ??=
        error instanceof Error ? error : new Error(String(error));
    }
  }

  #finish(
    job: ExecJob,
    status: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    if (job.state === "settled") return;
    if (job.state === "active") this.#active[job.opts.lane]--;
    else this.#queues[job.opts.lane].delete(job);
    job.state = "settled";
    if (job.deadlineTimer !== null) this.#clock.clearTimeout(job.deadlineTimer);
    if (job.abortListener) job.opts.signal!.removeEventListener("abort", job.abortListener);
    job.deadlineTimer = job.abortListener = null;

    const result: ExecResult<ExecOutput> = {
      status,
      signal,
      stdout: job.encoding === "buffer" ? Buffer.concat(job.stdoutChunks) : decodeText(job.stdoutChunks),
      stderr: decodeText(job.stderrChunks),
      timedOut: job.timedOut,
      error: job.terminalError,
    };
    const succeeded = status === 0 && !result.error;
    this.#totals.settled++;
    if (succeeded) this.#totals.succeeded++;
    else this.#totals.failed++;
    job.resolve(result);
    this.#drain();
  }

  get #activeCount(): number {
    return this.#active.interactive + this.#active.default + this.#active.background;
  }

  get #queuedCount(): number {
    return this.#queues.interactive.size + this.#queues.default.size + this.#queues.background.size;
  }

  #canStartLane(lane: ExecLane): boolean {
    if (this.#activeCount >= this.#limits.active) return false;
    return lane !== "background" ||
      this.#active.default + this.#active.background < this.#limits.active - this.#limits.interactiveActiveReserve;
  }

  #queueHasCapacity(lane: ExecLane): boolean {
    if (this.#queuedCount >= this.#limits.queued) return false;
    return lane === "interactive" ||
      this.#queues.default.size + this.#queues.background.size < this.#limits.queued - this.#limits.interactiveQueueReserve;
  }

  #drain(): void {
    if (!this.#queuedCount) return;
    for (const lane of LANES) {
      const queue = this.#queues[lane];
      while (queue.size && this.#canStartLane(lane)) {
        const job = queue.values().next().value!;
        queue.delete(job);
        this.#start(job);
      }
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
