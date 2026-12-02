const DEFAULT_LOGCAT_MAX_LINES = 500;
const DEFAULT_LOGCAT_MAX_BYTES = 512 * 1024;

const NEWLINE_BYTES = 1;
const NON_ASCII_RE = /[^\x00-\x7f]/;

function utf8ByteLength(value: string): number {
  const len = value.length;
  if (len === 0 || !NON_ASCII_RE.test(value)) return len;
  let bytes = 0;
  for (let i = 0; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < len &&
      (value.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export type LogcatBufferOptions = {
  maxLines?: number;
  maxBytes?: number;
};

export type LogcatEntry = Readonly<{
  line: string;
  at: string;
}>;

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

  #values: Array<LogcatEntry | undefined>;
  #entryBytes: Uint32Array;
  #start = 0;
  #count = 0;
  #bytes = 0;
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
    this.#values = new Array(this.maxLines);
    this.#entryBytes = new Uint32Array(this.maxLines);
  }

  append(entries: Iterable<LogcatEntry>): LogcatAppendResult {
    let appended = 0;
    let dropped = 0;
    const maxLines = this.maxLines;
    const maxBytes = this.maxBytes;

    for (const entry of entries) {
      const entryBytes = utf8ByteLength(entry.line) + utf8ByteLength(entry.at);

      // A line that cannot fit by itself must not evict useful existing lines.
      if (entryBytes > maxBytes) {
        dropped++;
        this.#recordDrop();
        continue;
      }

      while (
        this.#count > 0 &&
        (this.#count >= maxLines ||
          this.#bytes + NEWLINE_BYTES + entryBytes > maxBytes)
      ) {
        this.#dropOldest();
        dropped++;
      }

      const index = (this.#start + this.#count) % maxLines;
      this.#values[index] = { line: entry.line, at: entry.at };
      this.#entryBytes[index] = entryBytes;
      if (this.#count > 0) this.#bytes += NEWLINE_BYTES;
      this.#bytes += entryBytes;
      this.#count++;
      appended++;
      this.#cachedSnapshot = null;
    }

    return { appended, dropped };
  }

  clear(): void {
    if (this.#count === 0) return;

    const maxLines = this.maxLines;
    for (let offset = 0; offset < this.#count; offset++) {
      this.#values[(this.#start + offset) % maxLines] = undefined;
    }
    this.#start = 0;
    this.#count = 0;
    this.#bytes = 0;
    this.#cachedSnapshot = null;
  }

  snapshot(): LogcatBufferSnapshot {
    if (this.#cachedSnapshot) return this.#cachedSnapshot;

    const count = this.#count;
    const lines = new Array<LogcatEntry>(count);
    const rawLines = new Array<string>(count);
    const maxLines = this.maxLines;
    let idx = this.#start;
    for (let offset = 0; offset < count; offset++) {
      const value = this.#values[idx];
      idx++;
      if (idx === maxLines) idx = 0;
      if (value) {
        if (!Object.isFrozen(value)) Object.freeze(value);
        lines[offset] = value;
        rawLines[offset] = value.line;
      }
    }

    Object.freeze(lines);
    this.#cachedSnapshot = Object.freeze({
      lines,
      text: rawLines.join("\n"),
      count,
      bytes: this.#bytes,
      dropped: this.#dropped,
    });
    return this.#cachedSnapshot;
  }

  #dropOldest(): void {
    if (this.#count === 0) return;

    const oldBytes = this.#entryBytes[this.#start];
    this.#values[this.#start] = undefined;
    this.#start++;
    if (this.#start === this.maxLines) this.#start = 0;
    this.#count--;
    this.#bytes -= oldBytes;
    if (this.#count > 0) this.#bytes -= NEWLINE_BYTES;
    if (this.#count === 0) this.#start = 0;
    this.#recordDrop();
  }

  #recordDrop(): void {
    if (this.#dropped < Number.MAX_SAFE_INTEGER) this.#dropped++;
    this.#cachedSnapshot = null;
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
    if (this.#scheduled !== null) {
      this.#cancel(this.#scheduled);
      this.#scheduled = null;
    }
    this.#publish(this.buffer.snapshot());
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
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
