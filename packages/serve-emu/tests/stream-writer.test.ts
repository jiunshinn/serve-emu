import { expect, test } from "bun:test";
import { EventEmitter, getEventListeners } from "node:events";
import type { Writable } from "node:stream";
import { StreamWriter } from "../src/stream-writer.ts";

function fixture(write: (chunk: Buffer, done: () => void) => boolean) {
  const stream = Object.assign(new EventEmitter(), { write });
  return { stream, writer: new StreamWriter(stream as unknown as Writable) };
}

const chunk = Buffer.from("test");

test("a synchronous callback still waits for drain before completing", async () => {
  const { stream, writer } = fixture((_, done) => {
    done();
    return false;
  });
  const { signal } = new AbortController();
  const pending = writer.write(chunk, signal);
  expect(getEventListeners(signal, "abort")).toHaveLength(1);
  stream.emit("drain");
  await pending;
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

test("drain waits for callbacks and abort affects only its own write", async () => {
  const callbacks: (() => void)[] = [];
  const { stream, writer } = fixture((_, done) => {
    callbacks.push(done);
    return false;
  });
  const first = new AbortController();
  const second = new AbortController();
  const results = Promise.allSettled([writer.write(chunk, first.signal), writer.write(chunk, second.signal)]);
  stream.emit("drain");
  first.abort("cancelled");
  for (const done of callbacks) done();
  expect(await results).toEqual([
    { status: "rejected", reason: "cancelled" },
    { status: "fulfilled", value: undefined },
  ]);
});

test("a stream that throws undefined fails pending and future writes", async () => {
  let calls = 0;
  const { writer } = fixture(() => {
    if (++calls === 2) throw undefined;
    return false;
  });
  const { signal } = new AbortController();
  const results = await Promise.allSettled(Array.from({ length: 3 }, () => writer.write(chunk, signal)));
  expect(calls).toBe(2);
  for (const result of results) expect(result).toEqual({ status: "rejected", reason: undefined });
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

test("drain during write does not lose a synchronous callback", async () => {
  const { stream, writer } = fixture((_, done) => {
    stream.emit("drain");
    done();
    return false;
  });
  const { signal } = new AbortController();
  await writer.write(chunk, signal);
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});

test("the closing multipart boundary can finish a write without drain", async () => {
  const { writer } = fixture(() => false);
  const { signal } = new AbortController();
  const pending = writer.write(chunk, signal);
  writer.finish();
  await pending;
  expect(getEventListeners(signal, "abort")).toHaveLength(0);
});
