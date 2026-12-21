import { describe, expect, test } from "bun:test";
import {
  LogcatBatchPublisher,
  LogcatRingBuffer,
  type LogcatBufferSnapshot,
  type LogcatEntry,
} from "../src/ui/lib/logcat-buffer.ts";

const log = (line: string, at = ""): LogcatEntry => ({ line, at });

describe("LogcatRingBuffer", () => {
  test("drops the oldest lines when the line limit is reached", () => {
    const buffer = new LogcatRingBuffer(3, 1_024);

    expect(buffer.append([log("one"), log("two"), log("three"), log("four")])).toEqual({
      appended: 4,
      dropped: 1,
    });
    expect(buffer.snapshot()).toEqual({
      lines: [log("two"), log("three"), log("four")],
      text: "two\nthree\nfour",
      count: 3,
      bytes: 14,
      dropped: 1,
    });
  });

  test("enforces the UTF-8 byte limit while retaining the newest lines", () => {
    const buffer = new LogcatRingBuffer(10, 6);

    buffer.append([log("éé"), log("a")]);
    expect(buffer.snapshot().text).toBe("éé\na");
    expect(buffer.snapshot().bytes).toBe(6);

    expect(buffer.append([log("xy")])).toEqual({ appended: 1, dropped: 1 });
    expect(buffer.snapshot()).toMatchObject({
      lines: [log("a"), log("xy")],
      text: "a\nxy",
      bytes: 4,
      dropped: 1,
    });
  });

  test("counts UTF-8 bytes across the short-line encoding limit", () => {
    const at = "월";
    const lines = [log("한".repeat(1024), at), log("😀".repeat(513), at)];
    const bytes = Buffer.byteLength(lines.map(({ line, at }) => at + line).join("\n"));
    const buffer = new LogcatRingBuffer(500, bytes);
    expect(buffer.append(lines)).toEqual({ appended: 2, dropped: 0 });
    expect(buffer.snapshot().bytes).toBe(bytes);
  });

  test("drops an oversized line without evicting buffered content", () => {
    const buffer = new LogcatRingBuffer(4, 5);
    buffer.append([log("ok")]);

    expect(buffer.append([log("123456")])).toEqual({ appended: 0, dropped: 1 });
    expect(buffer.snapshot()).toMatchObject({
      lines: [log("ok")],
      bytes: 2,
      dropped: 1,
    });
  });

  test("reuses cached snapshots and clear retains the lifetime drop count", () => {
    const buffer = new LogcatRingBuffer(1, 10);
    buffer.append([log("old"), log("new")]);
    const first = buffer.snapshot();

    expect(buffer.snapshot()).toBe(first);
    buffer.clear();

    const cleared = buffer.snapshot();
    expect(cleared).not.toBe(first);
    expect(cleared).toEqual({
      lines: [],
      text: "",
      count: 0,
      bytes: 0,
      dropped: 1,
    });
    expect(buffer.snapshot()).toBe(cleared);
  });

  test("accounts for timestamps in the byte bound", () => {
    const buffer = new LogcatRingBuffer(3, 5);

    expect(buffer.append([log("a", "1234")])).toEqual({
      appended: 1,
      dropped: 0,
    });
    expect(buffer.snapshot().bytes).toBe(5);
    expect(buffer.append([log("b", "12345")])).toEqual({
      appended: 0,
      dropped: 1,
    });
    expect(buffer.snapshot().lines).toEqual([log("a", "1234")]);
  });

  test("rejects invalid limits", () => {
    expect(() => new LogcatRingBuffer(0)).toThrow(RangeError);
    expect(() => new LogcatRingBuffer(undefined, 1.5)).toThrow(RangeError);
  });
});

describe("LogcatBatchPublisher", () => {
  function publisherFixture(canceled: number[] = []) {
    let nextHandle = 1;
    const callbacks = new Map<number, () => void>();
    const published: LogcatBufferSnapshot[] = [];
    const buffer = new LogcatRingBuffer();
    const publisher = new LogcatBatchPublisher(
      buffer,
      (snapshot) => published.push(snapshot),
      (callback) => {
        const handle = nextHandle++;
        callbacks.set(handle, callback);
        return handle;
      },
      (handle) => {
        canceled.push(handle);
        callbacks.delete(handle);
      },
    );
    return { publisher, published, callbacks, buffer };
  }

  test("coalesces many appends into one scheduled snapshot", () => {
    const { publisher, published, callbacks } = publisherFixture();

    publisher.append([log("one")]);
    publisher.append([log("two"), log("three")]);
    publisher.append([log("four")]);

    expect(callbacks.size).toBe(1);
    expect(published).toHaveLength(0);
    callbacks.get(1)!();
    callbacks.delete(1);

    expect(published).toHaveLength(1);
    expect(published[0].text).toBe("one\ntwo\nthree\nfour");

    publisher.append([log("five")]);
    expect(callbacks.size).toBe(1);
  });

  test("clear shares a pending frame and publishes an empty snapshot", () => {
    const { publisher, published, callbacks } = publisherFixture();

    publisher.append([log("line")]);
    publisher.clear();
    expect(callbacks.size).toBe(1);

    callbacks.get(1)!();
    expect(published).toHaveLength(1);
    expect(published[0].text).toBe("");
  });

  test("dispose cancels pending work and prevents future work", () => {
    const canceled: number[] = [];
    const { publisher, published, callbacks, buffer } = publisherFixture(canceled);

    publisher.append([log("line")]);
    publisher.append([log("later")]);
    publisher.dispose();
    expect(canceled).toEqual([1]);
    publisher.append([log("ignored")]);
    publisher.clear();

    expect(callbacks.size).toBe(0);
    expect(published).toHaveLength(0);
    expect(buffer.snapshot().text).toBe("line\nlater");
  });
});
