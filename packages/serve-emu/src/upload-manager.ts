import { positiveInteger } from "./shared/validation.ts";
import { SYSTEM_CLOCK, type TimeoutClock } from "./clock.ts";

export type UploadContext = {
  serial: string;
  generation: number;
};

export type UploadManagerErrorCode =
  | "queue-full"
  | "queue-timeout"
  | "upload-cancelled"
  | "device-session-changed"
  | "closed";

export class UploadManagerError extends Error {
  constructor(
    readonly code: UploadManagerErrorCode,
    message: string,
    readonly context?: UploadContext,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UploadManagerError";
  }
}

export type UploadManagerClock = TimeoutClock;

// Disposed generations are also rejected through their aborted session
// signal; this set only closes the window before that signal is observed, so
// remembering the most recent ones is enough.
const MAX_REMEMBERED_CANCELLED_GENERATIONS = 32;

export type UploadManagerOptions = {
  maxActive?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
  clock?: UploadManagerClock;
};

export type UploadRunOptions = {
  context: UploadContext;
  requestSignal?: AbortSignal;
  sessionSignal?: AbortSignal;
};

export type UploadOperationInput = {
  context: UploadContext;
  signal: AbortSignal;
};

export type UploadManagerSnapshot = ReturnType<UploadManager["snapshot"]>;

type JobState = "queued" | "active" | "finished";

type Deferred<T> = {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
};

type UploadJob<T> = {
  context: UploadContext;
  operation: (input: UploadOperationInput) => T | Promise<T>;
  controller: AbortController;
  deferred: Deferred<T>;
  enqueuedMs: number;
  state: JobState;
  queueTimer: unknown | null;
  cancellation: UploadManagerError | null;
  listenerCleanup: Array<() => void>;
  cleanup: Promise<void> | null;
};

export const DEFAULT_MAX_ACTIVE_UPLOADS = 2;
export const DEFAULT_MAX_QUEUED_UPLOADS = 4;
export const DEFAULT_UPLOAD_QUEUE_TIMEOUT_MS = 5_000;
export const MAX_UPLOAD_QUEUE_TIMEOUT_MS = 2_147_483_647;

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function contextError(
  code: UploadManagerErrorCode,
  context: UploadContext,
  cause?: unknown,
): UploadManagerError {
  const message =
    code === "queue-full"
      ? "upload queue is full"
      : code === "queue-timeout"
        ? "upload queue deadline exceeded"
        : code === "upload-cancelled"
          ? "upload request was cancelled"
          : code === "device-session-changed"
            ? `device session ${context.generation} is no longer active`
            : "upload manager is closed";
  return new UploadManagerError(code, message, context, { cause });
}

function isUploadCleanupFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return (
    error.code === "upload-cleanup-failed" ||
    error.code === "adb-cleanup-failed"
  );
}

/**
 * Bounds upload work and owns its cancellation/cleanup lifecycle.
 *
 * A slot is not released until the operation promise settles after an abort.
 * Callers should stop their I/O when `signal` aborts and resolve/reject only
 * after their temporary-file and subprocess cleanup has finished.
 */
export class UploadManager {
  readonly #maxActive: number;
  readonly #maxQueued: number;
  readonly #queueTimeoutMs: number;
  readonly #clock: UploadManagerClock;
  readonly #queue: Array<UploadJob<unknown>> = [];
  readonly #active = new Set<UploadJob<unknown>>();
  readonly #cancelledGenerations = new Set<number>();
  readonly #totals = {
    accepted: 0,
    started: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    rejected: 0,
    timedOut: 0,
  };
  #closePromise: Promise<void> | null = null;

  constructor(options: UploadManagerOptions = {}) {
    this.#maxActive = positiveInteger(
      options.maxActive ?? DEFAULT_MAX_ACTIVE_UPLOADS,
      "maxActive",
    );
    this.#maxQueued = nonNegativeInteger(
      options.maxQueued ?? DEFAULT_MAX_QUEUED_UPLOADS,
      "maxQueued",
    );
    this.#queueTimeoutMs = nonNegativeInteger(
      options.queueTimeoutMs ?? DEFAULT_UPLOAD_QUEUE_TIMEOUT_MS,
      "queueTimeoutMs",
    );
    if (this.#queueTimeoutMs > MAX_UPLOAD_QUEUE_TIMEOUT_MS) {
      throw new TypeError(
        `queueTimeoutMs must be at most ${MAX_UPLOAD_QUEUE_TIMEOUT_MS}`,
      );
    }
    this.#clock = options.clock ?? SYSTEM_CLOCK;
  }

  run<T>(
    options: UploadRunOptions,
    operation: (input: UploadOperationInput) => T | Promise<T>,
  ): Promise<T> {
    const context = this.#copyContext(options.context);
    const { sessionSignal, requestSignal } = options;
    if (this.#closePromise) return this.#reject(context, "closed");
    if (this.#cancelledGenerations.has(context.generation)) {
      return this.#reject(context, "device-session-changed");
    }
    if (sessionSignal?.aborted) return this.#reject(context, "device-session-changed", sessionSignal.reason);
    if (requestSignal?.aborted) return this.#reject(context, "upload-cancelled", requestSignal.reason);
    if (this.#active.size >= this.#maxActive && this.#queue.length >= this.#maxQueued) {
      return this.#reject(context, "queue-full");
    }

    const job: UploadJob<T> = {
      context,
      operation,
      controller: new AbortController(),
      deferred: Promise.withResolvers<T>(),
      enqueuedMs: this.#clock.now(),
      state: "queued",
      queueTimer: null,
      cancellation: null,
      listenerCleanup: [],
      cleanup: null,
    };
    this.#totals.accepted++;
    this.#listenForAbort(job, requestSignal, "upload-cancelled");
    this.#listenForAbort(job, sessionSignal, "device-session-changed");
    if (job.cancellation) return job.deferred.promise;
    if (this.#active.size < this.#maxActive) {
      this.#start(job);
    } else {
      this.#queue.push(job);
      const timer = this.#clock.setTimeout(() => {
        if (job.state !== "queued") return;
        this.#cancel(job, contextError("queue-timeout", job.context));
      }, this.#queueTimeoutMs);
      if (job.state === "queued") job.queueTimer = timer;
      else this.#clock.clearTimeout(timer);
    }
    return job.deferred.promise;
  }

  async cancelGeneration(
    generation: number,
    cause?: unknown,
  ): Promise<void> {
    nonNegativeInteger(generation, "generation");
    this.#cancelledGenerations.add(generation);
    if (this.#cancelledGenerations.size > MAX_REMEMBERED_CANCELLED_GENERATIONS) {
      const [oldest] = this.#cancelledGenerations;
      this.#cancelledGenerations.delete(oldest!);
    }
    await Promise.allSettled(this.#cancelJobs("device-session-changed", cause, generation));
  }

  close(cause?: unknown): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    // An operation's abort listener can call close() again synchronously.
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#closePromise = promise;
    void Promise.allSettled(this.#cancelJobs("closed", cause)).then(() => resolve());
    return promise;
  }

  #cancelJobs(
    code: "closed" | "device-session-changed",
    cause: unknown,
    generation?: number,
  ): Promise<void>[] {
    const cleanups: Promise<void>[] = [];
    for (const job of [...this.#queue, ...this.#active]) {
      if (generation !== undefined && job.context.generation !== generation) continue;
      this.#cancel(job, contextError(code, job.context, cause));
      if (job.cleanup) cleanups.push(job.cleanup);
    }
    return cleanups;
  }

  snapshot() {
    const now = this.#clock.now();
    return {
      closed: this.#closePromise !== null,
      active: this.#active.size,
      queued: this.#queue.length,
      oldestQueuedAgeMs:
        this.#queue.length === 0
          ? null
          : Math.max(0, now - this.#queue[0]!.enqueuedMs),
      limits: {
        active: this.#maxActive,
        queued: this.#maxQueued,
        queueTimeoutMs: this.#queueTimeoutMs,
      },
      totals: { ...this.#totals },
    };
  }

  #copyContext(context: UploadContext): UploadContext {
    if (typeof context.serial !== "string" || context.serial.length === 0) {
      throw new TypeError("context.serial must be a non-empty string");
    }
    nonNegativeInteger(context.generation, "context.generation");
    return { serial: context.serial, generation: context.generation };
  }

  #reject(context: UploadContext, code: UploadManagerErrorCode, cause?: unknown): Promise<never> {
    this.#totals.rejected++;
    return Promise.reject(contextError(code, context, cause));
  }

  #listenForAbort<T>(
    job: UploadJob<T>,
    signal: AbortSignal | undefined,
    code: "upload-cancelled" | "device-session-changed",
  ): void {
    if (!signal || job.cancellation) return;
    const onAbort = () => {
      this.#cancel(job, contextError(code, job.context, signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    job.listenerCleanup.push(() =>
      signal.removeEventListener("abort", onAbort),
    );
    if (signal.aborted) onAbort();
  }

  #start<T>(job: UploadJob<T>): void {
    if (job.state !== "queued") return;
    job.state = "active";
    this.#active.add(job);
    this.#totals.started++;

    job.cleanup = Promise.resolve()
      .then(() => {
        if (job.cancellation) throw job.cancellation;
        return job.operation({ context: job.context, signal: job.controller.signal });
      })
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      )
      .then((result) => this.#finish(job, result));
    this.#clearQueueTimer(job);
  }

  #finish<T>(job: UploadJob<T>, result: { value: T } | { error: unknown }): void {
    if (job.state === "finished") return;
    if (job.state === "active") this.#active.delete(job);
    else {
      const index = this.#queue.indexOf(job);
      if (index >= 0) this.#queue.splice(index, 1);
    }
    job.state = "finished";
    this.#clearQueueTimer(job);
    for (const cleanup of job.listenerCleanup) cleanup();

    // Cancellation wins completion races, but never hide a failed cleanup.
    if (job.cancellation && !("error" in result && isUploadCleanupFailure(result.error))) {
      if (job.cancellation.code === "queue-timeout") this.#totals.timedOut++;
      else this.#totals.cancelled++;
      job.deferred.reject(job.cancellation);
    } else if ("error" in result) {
      this.#totals.failed++;
      job.deferred.reject(result.error);
    } else {
      this.#totals.completed++;
      job.deferred.resolve(result.value);
    }
    this.#drain();
  }

  #cancel<T>(job: UploadJob<T>, error: UploadManagerError): void {
    if (job.state === "finished" || job.cancellation) return;
    job.cancellation = error;
    job.controller.abort(error);
    if (job.state === "queued") this.#finish(job, { error });
  }

  #clearQueueTimer<T>(job: UploadJob<T>): void {
    if (job.queueTimer === null) return;
    this.#clock.clearTimeout(job.queueTimer);
    job.queueTimer = null;
  }

  #drain(): void {
    if (this.#closePromise) return;
    while (this.#active.size < this.#maxActive) {
      const job = this.#queue.shift();
      if (!job) return;
      if (job.state !== "queued") continue;
      this.#start(job);
    }
  }
}
