import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { spawnAdb, terminateChild } from "./adb-command.ts";
import { ApiError, apiErrorResponse } from "./api/api-error.ts";
import { SYSTEM_CLOCK, type Clock } from "./clock.ts";
import { packagePids } from "./package-pids.ts";
import { positiveInteger } from "./shared/validation.ts";
import { BoundedHistory } from "./shared/bounded-history.ts";
import { numericOptions } from "./numeric-options.ts";

const LOGCAT_DEFAULTS = {
  maxSubscribers: 8,
  batchIntervalMs: 75,
  maxQueueLines: 256,
  maxQueueBytes: 256 * 1024,
  maxSourceLineBytes: 16 * 1024,
  pidRefreshMs: 5_000,
  terminationGraceMs: 1_000,
};

export type { LogcatLine } from "./shared/api-contracts.ts";
import type { LogcatEventMap, LogcatLine } from "./shared/api-contracts.ts";

export type LogcatSubscriptionOptions = {
  packageName?: string;
  search?: string;
};

export type LogcatSnapshot = {
  serial: string;
  closed: boolean;
  childActive: boolean;
  childTerminating: boolean;
  childCount: number;
  subscribers: number;
  activePidLookups: number;
  queuedLines: number;
  queuedBytes: number;
  limits: {
    subscribers: number;
    queueLinesPerSubscriber: number;
    queueBytesPerSubscriber: number;
    sourceLineBytes: number;
    batchIntervalMs: number;
    terminationGraceMs: number;
  };
  totals: {
    childStarts: number;
    forcedKills: number;
    batches: number;
    deliveredLines: number;
    droppedLines: number;
    sourceDroppedLines: number;
  };
  lastError: string | null;
};

export type LogcatClock = Omit<Clock, "now">;

type LogcatChild = ChildProcessByStdio<null, Readable, Readable>;

export type LogcatDependencies = {
  spawn?: (serial: string) => LogcatChild;
  /**
   * Resolves the package's running PIDs (empty when it is not running) and
   * rejects when the lookup failed; a rejection keeps the previous PIDs.
   */
  resolvePackagePids?: (
    serial: string,
    packageName: string,
    signal: AbortSignal,
  ) => Promise<Set<string>>;
  now?: () => Date;
  clock?: LogcatClock;
};

export type LogcatHubOptions = Partial<typeof LOGCAT_DEFAULTS> & {
  dependencies?: LogcatDependencies;
};

// Short-lived, so it goes through the bounded executor (unlike the
// long-running logcat stream). A failed lookup rejects, which keeps the
// subscriber's previous PIDs.
async function resolvePackagePids(
  serial: string,
  packageName: string,
  signal: AbortSignal,
): Promise<Set<string>> {
  return new Set(
    await packagePids(serial, packageName, { signal, lane: "background" }),
  );
}

function spawnLogcat(serial: string): LogcatChild {
  // Start at the live edge so reconnects do not replay the device ring buffer.
  return spawnAdb(serial, ["logcat", "-T", "1", "-v", "threadtime"]);
}

// Payloads are typed by the shared contract so the UI parser cannot drift.
const encoder = new TextEncoder();
function encodeEvent<Event extends keyof LogcatEventMap>(
  event: Event,
  value: LogcatEventMap[Event],
): Uint8Array {
  return encoder.encode(
    `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`,
  );
}

type Subscriber = {
  active: boolean;
  packageName: string;
  search: string;
  pids: Set<string>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  queue: BoundedHistory<LogcatLine>;
  dropped: number;
  totalDropped: number;
  sourceDroppedReported: number;
  batchTimer: unknown | null;
  waitingForPull: boolean;
  pidTimer: unknown | null;
  pidAbort: AbortController | null;
  signal?: AbortSignal;
  abortListener: (() => void) | null;
};

/**
 * One logcat child per immutable device session with bounded server-side
 * fan-out. Slow consumers drop their oldest queued lines and receive the drop
 * count in the next batch rather than growing ReadableStream queues forever.
 */
export class LogcatHub {
  readonly serial: string;
  readonly #limits: typeof LOGCAT_DEFAULTS;
  readonly #spawn: typeof spawnLogcat;
  readonly #resolvePackagePids: typeof resolvePackagePids;
  readonly #now: () => Date;
  readonly #clock: LogcatClock;
  readonly #subscribers = new Set<Subscriber>();
  #decoder = new StringDecoder("utf8");
  readonly #totals = {
    childStarts: 0,
    forcedKills: 0,
    batches: 0,
    deliveredLines: 0,
    droppedLines: 0,
    sourceDroppedLines: 0,
  };
  #child: LogcatChild | null = null;
  #terminatingChild: LogcatChild | null = null;
  #lineBuffer = "";
  #discardingLongLine = false;
  #activePidLookups = 0;
  #closed = false;
  #lastError: string | null = null;

  constructor(serial: string, options: LogcatHubOptions = {}) {
    if (!serial) throw new TypeError("serial must not be empty");
    this.serial = serial;
    this.#limits = numericOptions(LOGCAT_DEFAULTS, options, positiveInteger);
    this.#spawn = options.dependencies?.spawn ?? spawnLogcat;
    this.#resolvePackagePids =
      options.dependencies?.resolvePackagePids ?? resolvePackagePids;
    this.#now = options.dependencies?.now ?? (() => new Date());
    this.#clock = options.dependencies?.clock ?? SYSTEM_CLOCK;
  }

  subscribe(
    options: LogcatSubscriptionOptions,
    signal?: AbortSignal,
  ): Response {
    if (this.#closed) {
      return apiErrorResponse(
        new ApiError(409, "conflict", "logcat session is closed", {
          reason: "logcat-session-closed",
        }),
      );
    }
    if (signal?.aborted) {
      return apiErrorResponse(
        new ApiError(400, "invalid_request", "request was aborted", {
          reason: "logcat-request-aborted",
        }),
      );
    }
    if (this.#subscribers.size >= this.#limits.maxSubscribers) {
      return apiErrorResponse(
        new ApiError(429, "rate_limited", `logcat subscriber limit is ${this.#limits.maxSubscribers}`, {
          reason: "logcat-subscriber-limit",
        }),
      );
    }
    try {
      this.#ensureChild();
    } catch (error) {
      console.error(`[logcat] could not start logcat for ${this.serial}:`, error);
      return apiErrorResponse(
        new ApiError(502, "downstream_failure", "logcat could not start", {
          cause: error,
          reason: "logcat-start-failed",
        }),
      );
    }

    const packageName = (options.packageName ?? "").trim();
    const search = (options.search ?? "").trim().toLowerCase();
    let subscriber!: Subscriber;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        subscriber = {
          active: true,
          packageName,
          search,
          pids: new Set(),
          controller,
          queue: new BoundedHistory(this.#limits.maxQueueLines, this.#limits.maxQueueBytes),
          dropped: 0,
          totalDropped: 0,
          sourceDroppedReported: this.#totals.sourceDroppedLines,
          batchTimer: null,
          waitingForPull: false,
          pidTimer: null,
          pidAbort: null,
          signal,
          abortListener: null,
        };
        this.#subscribers.add(subscriber);
        this.#send(subscriber, "ready", {
          serial: this.serial,
          package: packageName || null,
          search: search || null,
          batchIntervalMs: this.#limits.batchIntervalMs,
        });
        if (packageName) {
          this.#refreshPids(subscriber);
          subscriber.pidTimer = this.#clock.setInterval(
            () => this.#refreshPids(subscriber),
            this.#limits.pidRefreshMs,
          );
        }
        if (signal) {
          const onAbort = () => this.#removeSubscriber(subscriber, true);
          subscriber.abortListener = onAbort;
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
      },
      pull: () => {
        if (!subscriber?.active) return;
        subscriber.waitingForPull = false;
        this.#flush(subscriber);
      },
      cancel: () => {
        if (subscriber) this.#removeSubscriber(subscriber);
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  close(reason = "device session closed"): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopChild();
    this.#endSubscriptions({ reason });
  }

  snapshot(): LogcatSnapshot {
    let queuedLines = 0;
    let queuedBytes = 0;
    for (const subscriber of this.#subscribers) {
      queuedLines += subscriber.queue.length;
      queuedBytes += subscriber.queue.bytes;
    }
    return {
      serial: this.serial,
      closed: this.#closed,
      childActive: this.#child !== null,
      childTerminating: this.#terminatingChild !== null,
      childCount:
        Number(this.#child !== null) +
        Number(this.#terminatingChild !== null),
      subscribers: this.#subscribers.size,
      activePidLookups: this.#activePidLookups,
      queuedLines,
      queuedBytes,
      limits: {
        subscribers: this.#limits.maxSubscribers,
        queueLinesPerSubscriber: this.#limits.maxQueueLines,
        queueBytesPerSubscriber: this.#limits.maxQueueBytes,
        sourceLineBytes: this.#limits.maxSourceLineBytes,
        batchIntervalMs: this.#limits.batchIntervalMs,
        terminationGraceMs: this.#limits.terminationGraceMs,
      },
      totals: { ...this.#totals },
      lastError: this.#lastError,
    };
  }

  #ensureChild(): void {
    if (this.#child || this.#terminatingChild) return;
    const child = this.#spawn(this.serial);
    this.#child = child;
    this.#totals.childStarts++;
    child.stdout.on("data", (chunk: Buffer | string) => {
      if (this.#child !== child) return;
      this.#consumeSource(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.#child !== child) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      const line = text.trim();
      if (!line) return;
      this.#lastError = line.slice(0, this.#limits.maxSourceLineBytes);
      this.#dispatchLine(`[logcat stderr] ${this.#lastError}`);
    });
    child.once("error", (error) => {
      if (this.#child !== child) return;
      this.#lastError = error.message;
      for (const subscriber of this.#subscribers) {
        this.#send(subscriber, "error", {
          error: error.message,
          at: this.#now().toISOString(),
        });
      }
    });
    child.once("close", (code, signal) => {
      if (this.#terminatingChild === child) {
        this.#terminatingChild = null;
        if (!this.#closed && this.#subscribers.size > 0) {
          this.#startReplacementChild();
        }
        return;
      }
      if (this.#child !== child) return;
      this.#child = null;
      this.#resetSource();
      this.#endSubscriptions({ code, signal });
    });
  }

  #resetSource(): void {
    this.#decoder.end();
    this.#decoder = new StringDecoder("utf8");
    this.#lineBuffer = "";
    this.#discardingLongLine = false;
  }

  #consumeSource(value: Buffer | string): void {
    let text = Buffer.isBuffer(value)
      ? this.#decoder.write(value)
      : value;
    if (this.#discardingLongLine) {
      const newline = text.indexOf("\n");
      if (newline === -1) return;
      text = text.slice(newline + 1);
      this.#discardingLongLine = false;
    }
    const lines = `${this.#lineBuffer}${text}`.split("\n");
    this.#lineBuffer = lines.pop() ?? "";
    for (const rawLine of lines) {
      this.#acceptSourceLine(rawLine.replace(/\r$/, ""));
    }
    if (
      Buffer.byteLength(this.#lineBuffer, "utf8") >
      this.#limits.maxSourceLineBytes
    ) {
      this.#lineBuffer = "";
      this.#discardingLongLine = true;
      this.#recordSourceDrop();
    }
  }

  #acceptSourceLine(line: string): void {
    if (!line) return;
    const bytes = Buffer.byteLength(line);
    if (bytes > this.#limits.maxSourceLineBytes) {
      this.#recordSourceDrop();
      return;
    }
    this.#dispatchLine(line, bytes);
  }

  #dispatchLine(line: string, lineBytes = Buffer.byteLength(line)): void {
    const value = { line, at: this.#now().toISOString() };
    const bytes = lineBytes + Buffer.byteLength(value.at);
    let lower: string | undefined;
    let pid: string | undefined;
    for (const subscriber of this.#subscribers) {
      if (subscriber.search && !(lower ??= line.toLowerCase()).includes(subscriber.search)) continue;
      if (subscriber.packageName) {
        pid ??= line.trim().split(/\s+/, 3)[2] ?? "";
        if (!(pid && subscriber.pids.has(pid)) && !line.includes(subscriber.packageName)) continue;
      }
      const dropped = subscriber.queue.push(value, bytes);
      if (dropped > 0) {
        subscriber.dropped += dropped;
        subscriber.totalDropped += dropped;
        this.#totals.droppedLines += dropped;
      }
      this.#scheduleFlush(subscriber);
    }
  }

  #scheduleFlush(subscriber: Subscriber): void {
    if (
      !subscriber.active ||
      subscriber.batchTimer !== null ||
      subscriber.waitingForPull
    ) {
      return;
    }
    subscriber.batchTimer = this.#clock.setTimeout(() => {
      subscriber.batchTimer = null;
      this.#flush(subscriber);
    }, this.#limits.batchIntervalMs);
  }

  #flush(subscriber: Subscriber): void {
    if (!subscriber.active) return;
    if (
      subscriber.controller.desiredSize !== null &&
      subscriber.controller.desiredSize <= 0
    ) {
      subscriber.waitingForPull = true;
      return;
    }
    const { queue, dropped, totalDropped } = subscriber;
    const sourceDropped = this.#totals.sourceDroppedLines;
    if (!queue.length && !dropped && sourceDropped === subscriber.sourceDroppedReported) return;

    const lines = queue.drain();
    subscriber.dropped = 0;
    if (this.#send(subscriber, "logs", { lines, dropped, totalDropped, sourceDropped })) {
      subscriber.sourceDroppedReported = sourceDropped;
      this.#totals.batches++;
      this.#totals.deliveredLines += lines.length;
    }
  }

  #send<Event extends keyof LogcatEventMap>(
    subscriber: Subscriber,
    event: Event,
    value: LogcatEventMap[Event],
  ): boolean {
    if (!subscriber.active) return false;
    try {
      subscriber.controller.enqueue(encodeEvent(event, value));
      return true;
    } catch {
      this.#removeSubscriber(subscriber);
      return false;
    }
  }

  #refreshPids(subscriber: Subscriber): void {
    if (!subscriber.active || !subscriber.packageName || subscriber.pidAbort) return;
    const abort = new AbortController();
    subscriber.pidAbort = abort;
    this.#activePidLookups++;
    void Promise.resolve()
      .then(() => this.#resolvePackagePids(this.serial, subscriber.packageName, abort.signal))
      .then((pids) => {
        if (subscriber.active) subscriber.pids = pids;
      })
      .catch((error) => {
        if (subscriber.active) {
          this.#lastError =
            error instanceof Error ? error.message : String(error);
        }
      })
      .finally(() => {
        this.#activePidLookups--;
        subscriber.pidAbort = null;
      });
  }

  #removeSubscriber(subscriber: Subscriber, closeStream = false): void {
    if (!subscriber.active) return;
    subscriber.active = false;
    this.#subscribers.delete(subscriber);
    subscriber.queue.clear();
    if (subscriber.batchTimer !== null) this.#clock.clearTimeout(subscriber.batchTimer);
    if (subscriber.pidTimer !== null) this.#clock.clearInterval(subscriber.pidTimer);
    subscriber.pidAbort?.abort("logcat subscriber closed");
    if (subscriber.abortListener) subscriber.signal?.removeEventListener("abort", subscriber.abortListener);
    if (closeStream) {
      try {
        subscriber.controller.close();
      } catch {}
    }
    if (this.#subscribers.size === 0) this.#stopChild();
  }

  #recordSourceDrop(): void {
    this.#totals.sourceDroppedLines++;
    for (const subscriber of this.#subscribers) {
      this.#scheduleFlush(subscriber);
    }
  }

  #startReplacementChild(): void {
    try {
      this.#ensureChild();
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : String(error);
      this.#endSubscriptions({ reason: "logcat restart failed" }, this.#lastError);
    }
  }

  #endSubscriptions(close: LogcatEventMap["close"], error?: string): void {
    for (const subscriber of [...this.#subscribers]) {
      if (error !== undefined) this.#send(subscriber, "error", { error, at: this.#now().toISOString() });
      this.#send(subscriber, "close", close);
      this.#removeSubscriber(subscriber, true);
    }
  }

  #stopChild(): void {
    const child = this.#child;
    if (!child) return;
    this.#child = null;
    this.#terminatingChild = child;
    this.#resetSource();
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    void terminateChild(child, {
      exited: closed,
      graceMs: this.#limits.terminationGraceMs,
      label: "logcat",
      onEscalate: () => {
        this.#totals.forcedKills++;
      },
      setTimer: (callback, ms) => this.#clock.setTimeout(callback, ms),
      clearTimer: (timer) => this.#clock.clearTimeout(timer),
    }).catch((error: unknown) => {
      this.#lastError = error instanceof Error ? error.message : String(error);
    });
  }

}
