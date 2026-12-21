import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { spawnAdb, terminateChild } from "./adb-command.ts";
import { API_ERROR_STATUS, ApiError, apiErrorResponse } from "./api/api-error.ts";
import type { ApiErrorCode } from "./api/api-error.ts";
import { SYSTEM_CLOCK, type Clock } from "./clock.ts";
import { packagePids } from "./package-pids.ts";
import { positiveInteger } from "./shared/validate.ts";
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

export type LogcatHubOptions = {
  maxSubscribers?: number;
  batchIntervalMs?: number;
  maxQueueLines?: number;
  maxQueueBytes?: number;
  maxSourceLineBytes?: number;
  pidRefreshMs?: number;
  terminationGraceMs?: number;
  dependencies?: LogcatDependencies;
};

const PID_CACHE_TTL_MS = 1_000;
const MAX_PID_CACHE_ENTRIES = 32;
const pidCache = new Map<string, { pids: Set<string>; at: number }>();
const pidInFlight = new Map<string, Promise<Set<string>>>();

// Short-lived, so it goes through the bounded executor (unlike the
// long-running logcat stream). A failed lookup rejects, which keeps the
// subscriber's previous PIDs.
async function resolvePackagePids(
  serial: string,
  packageName: string,
  signal: AbortSignal,
): Promise<Set<string>> {
  const key = `${serial}\u0000${packageName}`;
  const now = Date.now();
  const cached = pidCache.get(key);
  if (cached && now - cached.at < PID_CACHE_TTL_MS) {
    return new Set(cached.pids);
  }
  const existing = pidInFlight.get(key);
  if (existing) return new Set(await existing);
  const lookup = packagePids(serial, packageName, { signal, lane: "background" })
    .then((pids) => {
      const set = new Set(pids);
      if (pidCache.size >= MAX_PID_CACHE_ENTRIES) {
        const oldest = pidCache.keys().next().value;
        if (oldest !== undefined) pidCache.delete(oldest);
      }
      pidCache.set(key, { pids: set, at: Date.now() });
      return set;
    })
    .finally(() => {
      if (pidInFlight.get(key) === lookup) pidInFlight.delete(key);
    });
  pidInFlight.set(key, lookup);
  return new Set(await lookup);
}

function spawnLogcat(serial: string): LogcatChild {
  // Start at the live edge so reconnects do not replay the device ring buffer.
  return spawnAdb(serial, ["logcat", "-T", "1", "-v", "threadtime"]);
}

function subscribeError(
  code: ApiErrorCode,
  message: string,
  reason: string,
  cause?: unknown,
): Response {
  return apiErrorResponse(
    new ApiError(API_ERROR_STATUS[code], code, message, { reason, cause }),
  );
}

const TEXT_ENCODER = new TextEncoder();

// Payloads are typed by the shared contract so the UI parser cannot drift.
function encodeEvent<Event extends keyof LogcatEventMap>(
  event: Event,
  value: LogcatEventMap[Event],
): Uint8Array {
  return TEXT_ENCODER.encode(
    `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`,
  );
}

function isAsciiWs(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function extractThreadtimePid(line: string): string | undefined {
  const len = line.length;
  let i = 0;
  // Skip leading whitespace and first 2 tokens (date, time), then return token 2 (pid).
  for (let token = 0; token < 3; token++) {
    while (i < len && isAsciiWs(line.charCodeAt(i))) i++;
    if (i >= len) return undefined;
    const start = i;
    while (i < len && !isAsciiWs(line.charCodeAt(i))) i++;
    if (token === 2) return line.slice(start, i);
  }
  return undefined;
}

type Subscriber = {
  id: number;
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
  pidRefresh: Promise<void> | null;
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
  readonly #spawn: (serial: string) => LogcatChild;
  readonly #resolvePackagePids: (
    serial: string,
    packageName: string,
    signal: AbortSignal,
  ) => Promise<Set<string>>;
  readonly #now: () => Date;
  readonly #clock: LogcatClock;
  readonly #subscribers = new Map<number, Subscriber>();
  #decoder = new StringDecoder("utf8");
  readonly #totals = {
    childStarts: 0,
    forcedKills: 0,
    batches: 0,
    deliveredLines: 0,
    droppedLines: 0,
    sourceDroppedLines: 0,
  };
  #nextSubscriberId = 1;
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
      return subscribeError(
        "conflict", "logcat session is closed", "logcat-session-closed");
    }
    if (signal?.aborted) {
      return subscribeError(
        "invalid_request", "request was aborted", "logcat-request-aborted");
    }
    if (this.#subscribers.size >= this.#limits.maxSubscribers) {
      return subscribeError(
        "rate_limited",
        `logcat subscriber limit is ${this.#limits.maxSubscribers}`,
        "logcat-subscriber-limit",
      );
    }
    try {
      this.#ensureChild();
    } catch (error) {
      console.error(`[logcat] could not start logcat for ${this.serial}:`, error);
      return subscribeError(
        "downstream_failure",
        "logcat could not start",
        "logcat-start-failed",
        error,
      );
    }

    const packageName = (options.packageName ?? "").trim();
    const search = (options.search ?? "").trim().toLowerCase();
    let subscriber!: Subscriber;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        subscriber = {
          id: this.#nextSubscriberId++,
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
          pidRefresh: null,
          pidAbort: null,
          signal,
          abortListener: null,
        };
        this.#subscribers.set(subscriber.id, subscriber);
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
    for (const subscriber of [...this.#subscribers.values()]) {
      this.#send(subscriber, "close", { reason });
      this.#removeSubscriber(subscriber, true);
    }
  }

  snapshot(): LogcatSnapshot {
    let queuedLines = 0;
    let queuedBytes = 0;
    for (const subscriber of this.#subscribers.values()) {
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
    this.#decoder = new StringDecoder("utf8");
    this.#lineBuffer = "";
    this.#discardingLongLine = false;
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
      for (const subscriber of this.#subscribers.values()) {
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
      this.#resetDecoder();
      for (const subscriber of [...this.#subscribers.values()]) {
        this.#flush(subscriber, true);
        this.#send(subscriber, "close", { code, signal });
        this.#removeSubscriber(subscriber, true);
      }
    });
  }

  #resetDecoder(): void {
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
    let start = 0;
    let nl = text.indexOf("\n");
    if (nl === -1) {
      this.#lineBuffer += text;
    } else {
      const firstEnd = nl > 0 && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      let firstLine =
        this.#lineBuffer.length > 0
          ? `${this.#lineBuffer}${text.slice(0, firstEnd)}`
          : text.slice(0, firstEnd);
      if (firstLine.endsWith("\r")) firstLine = firstLine.slice(0, -1);
      this.#lineBuffer = "";
      this.#acceptSourceLine(firstLine);
      start = nl + 1;
      while ((nl = text.indexOf("\n", start)) !== -1) {
        const lineEnd =
          nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        if (lineEnd > start) {
          this.#acceptSourceLine(text.slice(start, lineEnd));
        }
        start = nl + 1;
      }
      this.#lineBuffer = start < text.length ? text.slice(start) : "";
    }
    if (
      this.#lineBuffer.length * 3 > this.#limits.maxSourceLineBytes &&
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
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > this.#limits.maxSourceLineBytes) {
      this.#recordSourceDrop();
      return;
    }
    this.#dispatchLine(line, lineBytes);
  }

  #dispatchLine(line: string, lineBytes?: number): void {
    if (this.#subscribers.size === 0) return;
    let lowerLine: string | undefined;
    let pid: string | undefined;
    let pidParsed = false;
    let value: LogcatLine | null = null;
    let totalBytes = 0;
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.search) {
        lowerLine ??= line.toLowerCase();
        if (!lowerLine.includes(subscriber.search)) continue;
      }
      if (subscriber.packageName) {
        if (!pidParsed) {
          pid = extractThreadtimePid(line);
          pidParsed = true;
        }
        if (
          !(
            (pid && subscriber.pids.has(pid)) ||
            line.includes(subscriber.packageName)
          )
        ) {
          continue;
        }
      }
      if (!value) {
        const at = this.#now().toISOString();
        value = { line, at };
        totalBytes =
          (lineBytes ?? Buffer.byteLength(line, "utf8")) +
          Buffer.byteLength(at, "utf8");
      }
      const dropped = subscriber.queue.push(value, totalBytes);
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

  #flush(subscriber: Subscriber, final = false): void {
    if (!subscriber.active) return;
    if (
      !final &&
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
    if (
      !subscriber.active ||
      !subscriber.packageName ||
      subscriber.pidRefresh
    ) {
      return;
    }
    const abort = new AbortController();
    subscriber.pidAbort = abort;
    this.#activePidLookups++;
    const refresh = Promise.resolve()
      .then(() =>
        this.#resolvePackagePids(
          this.serial,
          subscriber.packageName,
          abort.signal,
        ),
      )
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
        if (subscriber.pidRefresh === refresh) {
          subscriber.pidRefresh = null;
        }
        if (subscriber.pidAbort === abort) subscriber.pidAbort = null;
      });
    subscriber.pidRefresh = refresh;
  }

  #removeSubscriber(subscriber: Subscriber, closeStream = false): void {
    if (!subscriber.active) return;
    subscriber.active = false;
    this.#subscribers.delete(subscriber.id);
    if (subscriber.batchTimer !== null) {
      this.#clock.clearTimeout(subscriber.batchTimer);
      subscriber.batchTimer = null;
    }
    if (subscriber.pidTimer !== null) {
      this.#clock.clearInterval(subscriber.pidTimer);
      subscriber.pidTimer = null;
    }
    if (subscriber.pidAbort) {
      const abort = subscriber.pidAbort;
      subscriber.pidAbort = null;
      abort.abort("logcat subscriber closed");
    }
    if (subscriber.abortListener && subscriber.signal) {
      subscriber.signal.removeEventListener(
        "abort",
        subscriber.abortListener,
      );
      subscriber.abortListener = null;
    }
    if (closeStream) {
      try {
        subscriber.controller.close();
      } catch {}
    }
    if (this.#subscribers.size === 0) this.#stopChild();
  }

  #recordSourceDrop(): void {
    this.#totals.sourceDroppedLines++;
    for (const subscriber of this.#subscribers.values()) {
      this.#scheduleFlush(subscriber);
    }
  }

  #startReplacementChild(): void {
    try {
      this.#ensureChild();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#lastError = message;
      for (const subscriber of [...this.#subscribers.values()]) {
        this.#send(subscriber, "error", {
          error: message,
          at: this.#now().toISOString(),
        });
        this.#send(subscriber, "close", {
          reason: "logcat restart failed",
        });
        this.#removeSubscriber(subscriber, true);
      }
    }
  }

  #stopChild(): void {
    const child = this.#child;
    if (!child) return;
    this.#child = null;
    this.#terminatingChild = child;
    this.#resetDecoder();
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
