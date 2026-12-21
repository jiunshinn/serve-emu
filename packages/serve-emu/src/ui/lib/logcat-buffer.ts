import { BoundedHistory } from "../../shared/bounded-history";
import type { LogcatLine } from "../../shared/api-contracts";

const DEFAULT_LOGCAT_MAX_LINES = 500;
const DEFAULT_LOGCAT_MAX_BYTES = 512 * 1024;

const textEncoder = new TextEncoder();
const utf8Scratch = new Uint8Array(3 * 1024);
const nonAscii = /[^\x00-\x7f]/;

// Each UTF-16 code unit needs at most three UTF-8 bytes. Reuse storage for short lines.
function utf8Bytes(text: string): number {
  if (!nonAscii.test(text)) return text.length;
  return text.length <= 1024
    ? textEncoder.encodeInto(text, utf8Scratch).written
    : textEncoder.encode(text).byteLength;
}

export type LogcatBufferOptions = {
  maxLines?: number;
  maxBytes?: number;
};

export type LogcatEntry = Readonly<LogcatLine>;

export type LogcatAppendResult = {
  appended: number;
  dropped: number;
};

export type LogcatBufferSnapshot = Readonly<{
  lines: readonly LogcatEntry[];
  text: string;
  count: number;
  bytes: number;
  dropped: number;
}>;

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

/**
 * A mutable, fixed-capacity log buffer. Snapshots are immutable and cached until
 * the buffer changes, so React renders can reuse the already joined text.
 */
export class LogcatRingBuffer {
  readonly maxLines: number;
  readonly maxBytes: number;

  readonly #entries: BoundedHistory<LogcatEntry>;
  #dropped = 0;
  #cachedSnapshot: LogcatBufferSnapshot | null = null;

  constructor();
  constructor(maxLines: number, maxBytes?: number);
  constructor(options: LogcatBufferOptions);
  constructor(
    optionsOrMaxLines: LogcatBufferOptions | number = {},
    positionalMaxBytes = DEFAULT_LOGCAT_MAX_BYTES,
  ) {
    const options =
      typeof optionsOrMaxLines === "number"
        ? { maxLines: optionsOrMaxLines, maxBytes: positionalMaxBytes }
        : optionsOrMaxLines;
    this.maxLines = positiveInteger(
      options.maxLines ?? DEFAULT_LOGCAT_MAX_LINES,
      "maxLines",
    );
    this.maxBytes = positiveInteger(
      options.maxBytes ?? DEFAULT_LOGCAT_MAX_BYTES,
      "maxBytes",
    );
    if (this.maxLines > 0xffffffff) throw new RangeError("Invalid array length");
    this.#entries = new BoundedHistory(this.maxLines, this.maxBytes, 1);
  }

  append(entries: Iterable<LogcatEntry>): LogcatAppendResult {
    let appended = 0;
    let dropped = 0;
    let lastTimestamp = "";
    let timestampBytes = 0;
    for (const entry of entries) {
      if (entry.at !== lastTimestamp) {
        lastTimestamp = entry.at;
        timestampBytes = utf8Bytes(lastTimestamp);
      }
      const size = utf8Bytes(entry.line) + timestampBytes;
      let lost = 1;
      if (size <= this.maxBytes) {
        const value = Object.freeze({ line: entry.line, at: entry.at });
        lost = this.#entries.push(value, size);
        appended++;
      }
      dropped += lost;
      if (lost) this.#dropped = Math.min(Number.MAX_SAFE_INTEGER, this.#dropped + lost);
      this.#cachedSnapshot = null;
    }
    return { appended, dropped };
  }

  clear(): void {
    if (!this.#entries.length) return;
    this.#entries.clear();
    this.#cachedSnapshot = null;
  }

  snapshot(): LogcatBufferSnapshot {
    if (this.#cachedSnapshot) return this.#cachedSnapshot;

    const count = this.#entries.length;
    const lines = new Array<LogcatEntry>(count);
    const messages = new Array<string>(count);
    for (let i = 0; i < count; i++) {
      lines[i] = this.#entries.at(i)!;
      messages[i] = lines[i].line;
    }

    return this.#cachedSnapshot = Object.freeze({
      lines: Object.freeze(lines),
      text: messages.join("\n"),
      count,
      bytes: this.#entries.bytes,
      dropped: this.#dropped,
    });
  }
}

export type LogcatPublishScheduler<Handle = number> = (
  callback: () => void,
) => Handle;
export type LogcatPublishCanceler<Handle = number> = (handle: Handle) => void;

/** Coalesces any number of appends into at most one scheduled publication. */
export class LogcatBatchPublisher<Handle = number> {
  readonly buffer: LogcatRingBuffer;

  #publish: (snapshot: LogcatBufferSnapshot) => void;
  #schedule: LogcatPublishScheduler<Handle>;
  #cancel: LogcatPublishCanceler<Handle>;
  #scheduled: Handle | null = null;
  #disposed = false;

  constructor(
    buffer: LogcatRingBuffer,
    publish: (snapshot: LogcatBufferSnapshot) => void,
    schedule: LogcatPublishScheduler<Handle> = (callback) =>
      requestAnimationFrame(callback) as Handle,
    cancel: LogcatPublishCanceler<Handle> = (handle) =>
      cancelAnimationFrame(handle as number),
  ) {
    this.buffer = buffer;
    this.#publish = publish;
    this.#schedule = schedule;
    this.#cancel = cancel;
  }

  append(entries: Iterable<LogcatEntry>): LogcatAppendResult {
    if (this.#disposed) return { appended: 0, dropped: 0 };

    const result = this.buffer.append(entries);
    if (result.appended > 0 || result.dropped > 0) this.#requestPublish();
    return result;
  }

  clear(): void {
    if (this.#disposed) return;
    this.buffer.clear();
    this.#requestPublish();
  }

  flush(): void {
    if (this.#disposed) return;
    this.#cancelPublish();
    this.#publish(this.buffer.snapshot());
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#cancelPublish();
  }

  #cancelPublish(): void {
    if (this.#scheduled !== null) {
      this.#cancel(this.#scheduled);
      this.#scheduled = null;
    }
  }

  #requestPublish(): void {
    if (this.#scheduled !== null) return;
    this.#scheduled = this.#schedule(() => {
      this.#scheduled = null;
      if (!this.#disposed) this.#publish(this.buffer.snapshot());
    });
  }
}
