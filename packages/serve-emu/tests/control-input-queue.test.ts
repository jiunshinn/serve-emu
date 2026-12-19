import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  ControlInputError,
  ControlInputQueue,
  SocketControlWriter,
  type ControlBinaryWriter,
  type ControlInputClock,
} from "../src/control-input-queue.ts";
import type { Gesture } from "../src/input.ts";
import { deferred, type Deferred } from "./helpers/deferred.ts";

const SCREEN = { width: 1080, height: 1920 };
type Touch = Extract<Gesture, { type: "touch" }>;
const swipe = (
  durationMs = 80,
  x1 = 0,
  y1 = 0,
  x2 = 1,
  y2 = 1,
): Gesture => ({
  type: "swipe",
  x1,
  y1,
  x2,
  y2,
  durationMs,
});
const touch = (
  action: Touch["action"],
  x: number,
  y: number,
  pointerId = 5,
): Touch => ({ type: "touch", action, x, y, pointerId });
const text = (value: string): Gesture => ({ type: "text", text: value });
const tap = (x: number, y: number): Gesture => ({ type: "tap", x, y });
const key = (keycode: number, action?: "down" | "up"): Gesture => ({
  type: "key",
  keycode,
  action,
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function abortable(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason));
    signal.addEventListener("abort", onAbort, { once: true });
    gate.then(
      () => finish(resolve),
      (reason) => finish(() => reject(reason)),
    );
  });
}

class FakeWriter implements ControlBinaryWriter {
  readonly writes: Buffer[] = [];
  readonly closeReasons: Error[] = [];
  #plans: Array<
    | { type: "deferred"; gate: Deferred }
    | { type: "reject"; reason: unknown }
  > = [];

  deferNext(): Deferred {
    const gate = deferred();
    this.#plans.push({ type: "deferred", gate });
    return gate;
  }

  rejectNext(reason: unknown): void {
    this.#plans.push({ type: "reject", reason });
  }

  write(packet: Buffer, signal: AbortSignal): Promise<void> {
    this.writes.push(Buffer.from(packet));
    const plan = this.#plans.shift();
    if (!plan) return Promise.resolve();
    if (plan.type === "reject") return Promise.reject(plan.reason);
    return abortable(plan.gate.promise, signal);
  }

  close(reason: Error): void {
    this.closeReasons.push(reason);
  }
}

class FakeSocket extends EventEmitter {
  writable = true;
  destroyed = false;
  readonly writes: Buffer[] = [];
  writeResult = true;
  writeError: unknown = null;
  errorAfterWrite: Error | null = null;
  holdCallback = false;
  callback?: (err?: Error | null) => void;
  readonly destroyErrors: Error[] = [];

  destroy(error: Error) {
    this.destroyed = true;
    this.destroyErrors.push(error);
    this.emit("error", error);
    this.emit("close");
  }

  write(packet: Buffer, callback?: (err?: Error | null) => void): boolean {
    if (this.writeError) throw this.writeError;
    this.writes.push(Buffer.from(packet));
    if (this.errorAfterWrite) {
      const failure = this.errorAfterWrite;
      queueMicrotask(() => this.emit("error", failure));
    }
    if (this.holdCallback) this.callback = callback;
    else queueMicrotask(() => callback?.(null));
    return this.writeResult;
  }
}

type ClockWaiter = {
  ms: number;
  signal: AbortSignal;
  resolve: () => void;
  reject: (reason: unknown) => void;
  onAbort: () => void;
};

/** Sleeps that end only when the test calls `advanceNext`. */
class ManualSleeper implements ControlInputClock {
  readonly waits: ClockWaiter[] = [];

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const waiter: ClockWaiter = {
        ms,
        signal,
        resolve,
        reject,
        onAbort: () => {},
      };
      waiter.onAbort = () => {
        const index = this.waits.indexOf(waiter);
        if (index >= 0) this.waits.splice(index, 1);
        signal.removeEventListener("abort", waiter.onAbort);
        reject(signal.reason);
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.waits.push(waiter);
    });
  }

  get pendingDelays(): number[] {
    return this.waits.map((waiter) => waiter.ms);
  }

  async advanceNext(): Promise<void> {
    const waiter = this.waits.shift();
    if (!waiter) throw new Error("manual clock has no pending sleep");
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve();
    await flushMicrotasks();
  }
}

function makeQueue(
  writer: FakeWriter,
  clock: ManualSleeper,
  options: { maxDepth?: number; maxBytes?: number } = {},
): ControlInputQueue {
  return new ControlInputQueue({
    writer,
    clock,
    maxDepth: options.maxDepth ?? 32,
    maxBytes: options.maxBytes ?? 4096,
  });
}

/** A queue whose writes complete immediately, with a manual clock. */
function plainQueue(options: { maxDepth?: number; maxBytes?: number } = {}) {
  const writer = new FakeWriter();
  const clock = new ManualSleeper();
  return { writer, clock, queue: makeQueue(writer, clock, options) };
}

/** A queue whose first write is held open behind `gate` until the test releases it. */
function gatedQueue(options: { maxDepth?: number; maxBytes?: number } = {}) {
  const writer = new FakeWriter();
  const clock = new ManualSleeper();
  const gate = writer.deferNext();
  return { writer, clock, gate, queue: makeQueue(writer, clock, options) };
}

function expectOverloaded(callback: () => unknown): ControlInputError {
  try {
    callback();
  } catch (error) {
    expect(error).toBeInstanceOf(ControlInputError);
    expect((error as ControlInputError).code).toBe("control-queue-overloaded");
    return error as ControlInputError;
  }
  throw new Error("expected the control queue to reject an overloaded input");
}

describe("ControlInputQueue ordering and backpressure", () => {
  test("keeps an overlapping swipe and tap atomic", async () => {
    const { writer, clock, queue } = plainQueue();
    const swipeInput = queue.enqueue(swipe(), SCREEN);
    const tapInput = queue.enqueue(tap(0.25, 0.5), SCREEN);

    await flushMicrotasks();
    expect(writer.writes).toHaveLength(1);
    expect(writer.writes[0]![1]).toBe(0);
    expect(clock.pendingDelays).toEqual([10]);
    expect(queue.snapshot()).toMatchObject({
      depth: 2,
      bytes: 352,
      entries: 2,
      active: true,
      closed: false,
    });

    for (let i = 0; i < 8; i++) {
      expect(clock.pendingDelays).toEqual([10]);
      await clock.advanceNext();
    }

    expect(writer.writes.slice(0, 9).map((packet) => packet[1])).toEqual([
      0,
      2,
      2,
      2,
      2,
      2,
      2,
      2,
      1,
    ]);
    expect(await swipeInput.completion).toEqual({ status: "completed" });
    expect(writer.writes).toHaveLength(10);
    expect(writer.writes[9]![1]).toBe(0);
    expect(clock.pendingDelays).toEqual([20]);

    await clock.advanceNext();
    expect(await tapInput.completion).toEqual({ status: "completed" });
    expect(writer.writes).toHaveLength(11);
    expect(writer.writes[10]![1]).toBe(1);
    expect(queue.snapshot()).toMatchObject({
      depth: 0,
      bytes: 0,
      entries: 0,
      active: false,
    });
  });

  test("does not start the next packet until a deferred write completes", async () => {
    const { writer, queue } = plainQueue();
    const gate = writer.deferNext();
    const input = queue.enqueue(key(66), SCREEN);
    let completed = false;
    void input.completion.then(() => {
      completed = true;
    });

    await flushMicrotasks();
    expect(writer.writes).toHaveLength(1);
    expect(writer.writes[0]![1]).toBe(0);
    expect(completed).toBe(false);

    gate.resolve();
    await flushMicrotasks();
    expect(writer.writes).toHaveLength(2);
    expect(writer.writes[1]![1]).toBe(1);
    expect(await input.completion).toEqual({ status: "completed" });
    expect(completed).toBe(true);
  });
});

describe("SocketControlWriter", () => {
  const writerFor = (socket = new FakeSocket()) => ({
    socket,
    writer: new SocketControlWriter(socket as unknown as Socket),
  });

  for (const stalled of ["drain", "callback"]) {
    test(`a stalled ${stalled} destroys the socket and never retries`, async () => {
      const socket = new FakeSocket();
      socket.writeResult = stalled !== "drain";
      socket.holdCallback = stalled === "callback";
      const writer = new SocketControlWriter(socket as unknown as Socket, 15);
      const signal = new AbortController().signal;
      const pending = writer.write(Buffer.from([1]), signal);
      await expect(pending).rejects.toMatchObject({
        code: "control-writer-error",
        message: expect.stringContaining("delivery is uncertain"),
      });
      expect(socket.destroyErrors).toHaveLength(1);
      socket.callback?.(null);
      socket.emit("drain");
      await expect(writer.write(Buffer.from([2]), signal)).rejects.toBe(socket.destroyErrors[0]);
      expect(socket.writes).toHaveLength(1);
      expect(socket.destroyErrors).toHaveLength(1);
    });
  }

  test("successful writes leave the socket usable past the deadline", async () => {
    const socket = new FakeSocket();
    const writer = new SocketControlWriter(socket as unknown as Socket, 15);
    const signal = new AbortController().signal;
    await writer.write(Buffer.from([1]), signal);
    await Bun.sleep(35);
    await writer.write(Buffer.from([2]), signal);
    expect(socket.writes).toHaveLength(2);
    expect(socket.destroyed).toBe(false);
  });

  for (const event of ["abort", "error", "close"]) {
    test(`${event} cancels the write deadline`, async () => {
      const socket = new FakeSocket();
      socket.holdCallback = true;
      const writer = new SocketControlWriter(socket as unknown as Socket, 15);
      const controller = new AbortController();
      const pending = writer.write(Buffer.from([1]), controller.signal);
      if (event === "abort") controller.abort();
      else socket.emit(event, new Error("stopped"));
      await expect(pending).rejects.toBeDefined();
      await Bun.sleep(35);
      expect(socket.destroyErrors).toHaveLength(0);
    });
  }

  test("waits for drain when Socket.write returns false", async () => {
    const { socket, writer } = writerFor();
    socket.writeResult = false;
    const controller = new AbortController();
    let settled = false;
    const write = writer
      .write(Buffer.from([1, 2, 3]), controller.signal)
      .then(() => {
        settled = true;
      });

    await flushMicrotasks();
    expect(socket.writes).toEqual([Buffer.from([1, 2, 3])]);
    expect(settled).toBe(false);
    socket.emit("drain");
    await write;
    expect(settled).toBe(true);
  });

  test("rejects a blocked write on error and remembers the fatal state", async () => {
    const { socket, writer } = writerFor();
    socket.writeResult = false;
    const controller = new AbortController();
    const blocked = writer.write(Buffer.from([1]), controller.signal);
    const failure = new Error("socket failed");

    socket.emit("error", failure);
    await expect(blocked).rejects.toMatchObject({
      code: "control-writer-error",
    });
    await expect(
      writer.write(Buffer.from([2]), controller.signal),
    ).rejects.toMatchObject({ code: "control-writer-error" });
    expect(socket.writes).toHaveLength(1);
  });

  test("does not acknowledge a true-returning write that errors immediately", async () => {
    const { socket, writer } = writerFor();
    socket.errorAfterWrite = new Error("async write failed");

    await expect(
      writer.write(Buffer.from([1]), new AbortController().signal),
    ).rejects.toMatchObject({
      code: "control-writer-error",
      message: expect.stringContaining("async write failed"),
    });
  });

  test.each([
    ["the socket closes", false],
    ["the queue aborts", true],
  ])("rejects a blocked write when %s", async (_, abort) => {
    const { socket, writer } = writerFor();
    socket.writeResult = false;
    const controller = new AbortController();
    const blocked = writer.write(Buffer.from([1]), controller.signal);
    const reason = new Error("device switched");

    if (abort) {
      controller.abort(reason);
      await expect(blocked).rejects.toBe(reason);
    } else {
      socket.emit("close");
      await expect(blocked).rejects.toMatchObject({ code: "control-writer-closed" });
    }
  });

  test("turns synchronous socket write failures into typed errors", async () => {
    const { socket, writer } = writerFor();
    socket.writeError = new Error("write exploded");

    await expect(
      writer.write(Buffer.from([1]), new AbortController().signal),
    ).rejects.toMatchObject({
      code: "control-writer-error",
      message: expect.stringContaining("write exploded"),
    });
  });
});

describe("ControlInputQueue bounds and coalescing", () => {
  test.each([
    [
      "depth",
      { maxDepth: 2 },
      { depth: 2, bytes: 12, maxDepth: 2, maxBytes: 4096 },
    ],
    [
      "compiled packet bytes",
      { maxDepth: 10, maxBytes: 11 },
      { depth: 1, bytes: 6, maxDepth: 10, maxBytes: 11 },
    ],
  ] as const)("bounds active and pending input by %s", async (_, limits, meta) => {
    const { gate, queue } = gatedQueue(limits);
    const first = queue.enqueue(text("a"), SCREEN);
    const second = limits.maxDepth === 2 ? queue.enqueue(text("b"), SCREEN) : null;

    await flushMicrotasks();
    expect(queue.snapshot()).toMatchObject({ depth: meta.depth, bytes: meta.bytes });
    expect(expectOverloaded(() => queue.enqueue(text("b"), SCREEN)).meta).toEqual(meta);

    gate.resolve();
    await expect(first.completion).resolves.toEqual({ status: "completed" });
    if (second) await expect(second.completion).resolves.toEqual({ status: "completed" });
    expect(queue.snapshot()).toMatchObject({ depth: 0, bytes: 0 });
  });

  test("coalesces only a same-pointer move at the pending tail", async () => {
    const { writer, clock, gate, queue } = gatedQueue();
    const active = queue.enqueue(text("hold"), SCREEN);
    const firstMove = queue.enqueue(touch("move", 0.1, 0.2, 7), SCREEN);
    const latestMove = queue.enqueue(touch("move", 0.9, 0.8, 7), SCREEN);
    const completionOrder: string[] = [];
    void firstMove.completion.then(() => completionOrder.push("first"));
    void latestMove.completion.then(() => completionOrder.push("latest"));

    await flushMicrotasks();
    expect(queue.snapshot()).toMatchObject({
      depth: 3,
      bytes: 41,
      entries: 2,
      active: true,
    });

    gate.resolve();
    expect(await active.completion).toEqual({ status: "completed" });
    expect(await firstMove.completion).toEqual({ status: "coalesced" });
    expect(await latestMove.completion).toEqual({ status: "completed" });
    await flushMicrotasks();

    expect(completionOrder).toEqual(["first", "latest"]);
    expect(writer.writes).toHaveLength(2);
    expect(writer.writes[1]!.readBigUInt64BE(2)).toBe(7n);
    expect(writer.writes[1]!.readInt32BE(10)).toBe(972);
    expect(writer.writes[1]!.readInt32BE(14)).toBe(1536);
  });

  test("does not coalesce across a different pointer at the tail", async () => {
    const { writer, clock, gate, queue } = gatedQueue();
    const active = queue.enqueue(text("hold"), SCREEN);
    const moves = [
      queue.enqueue(touch("move", 0.1, 0.1, 7), SCREEN),
      queue.enqueue(touch("move", 0.2, 0.2, 8), SCREEN),
      queue.enqueue(touch("move", 0.3, 0.3, 7), SCREEN),
    ];

    await flushMicrotasks();
    expect(queue.snapshot()).toMatchObject({ depth: 4, entries: 4 });
    gate.resolve();
    await active.completion;
    expect(await Promise.all(moves.map((move) => move.completion))).toEqual([
      { status: "completed" },
      { status: "completed" },
      { status: "completed" },
    ]);

    expect(writer.writes.slice(1).map((packet) => packet.readBigUInt64BE(2))).toEqual([
      7n,
      8n,
      7n,
    ]);
    expect(writer.writes.slice(1).map((packet) => packet.readInt32BE(10))).toEqual([
      108,
      216,
      324,
    ]);
  });

  test("never removes touch down or up while coalescing moves", async () => {
    const { writer, clock, gate, queue } = gatedQueue();
    const active = queue.enqueue(text("hold"), SCREEN);
    const down = queue.enqueue(touch("down", 0.1, 0.1, 5), SCREEN);
    const firstMove = queue.enqueue(touch("move", 0.2, 0.2, 5), SCREEN);
    const latestMove = queue.enqueue(touch("move", 0.8, 0.8, 5), SCREEN);
    const up = queue.enqueue(touch("up", 0.8, 0.8, 5), SCREEN);

    await flushMicrotasks();
    expect(queue.snapshot()).toMatchObject({ depth: 5, entries: 4 });
    gate.resolve();
    await active.completion;
    expect(await down.completion).toEqual({ status: "completed" });
    expect(await firstMove.completion).toEqual({ status: "coalesced" });
    expect(await latestMove.completion).toEqual({ status: "completed" });
    expect(await up.completion).toEqual({ status: "completed" });

    const touches = writer.writes.slice(1);
    expect(touches.map((packet) => packet[1])).toEqual([0, 2, 1]);
    expect(touches.map((packet) => packet.readBigUInt64BE(2))).toEqual([
      5n,
      5n,
      5n,
    ]);
    expect(touches[1]!.readInt32BE(10)).toBe(864);
  });

  test("reserves capacity for touch up while move events flood", async () => {
    const { writer, clock, gate, queue } = gatedQueue({ maxDepth: 3 });
    const down = queue.enqueue(touch("down", 0.1, 0.1, 9), SCREEN);
    const move = queue.enqueue(touch("move", 0.4, 0.4, 9), SCREEN);
    expectOverloaded(() => queue.enqueue(touch("move", 0.8, 0.8, 9), SCREEN));
    const up = queue.enqueue(touch("up", 0.8, 0.8, 9), SCREEN);

    await flushMicrotasks();
    expect(queue.snapshot()).toMatchObject({
      depth: 3,
      reservedReleases: 0,
    });
    gate.resolve();
    await Promise.all([down.completion, move.completion, up.completion]);

    expect(writer.writes.map((packet) => packet[1])).toEqual([0, 2, 1]);
    expect(queue.snapshot()).toMatchObject({
      depth: 0,
      bytes: 0,
      reservedReleases: 0,
    });
  });
});

describe("ControlInputQueue cancellation and failures", () => {
  test("the system clock preserves the queue-close error while aborting sleep", async () => {
    const writer = new FakeWriter();
    const queue = new ControlInputQueue({ writer });
    const tapInput = queue.enqueue(tap(0.5, 0.5), SCREEN);

    await flushMicrotasks();
    expect(writer.writes).toHaveLength(1);
    queue.close(new Error("device switched"));

    await expect(tapInput.completion).rejects.toMatchObject({
      code: "control-queue-closed",
      message: "device switched",
    });
  });

  test("cancels sleeping and queued work without further writes", async () => {
    const { writer, clock, queue } = plainQueue();
    const swipeInput = queue.enqueue(swipe(), SCREEN);
    const tapInput = queue.enqueue(tap(0.5, 0.5), SCREEN);
    const swipeError = swipeInput.completion.catch((error) => error);
    const tapError = tapInput.completion.catch((error) => error);

    await flushMicrotasks();
    expect(writer.writes).toHaveLength(1);
    expect(clock.pendingDelays).toEqual([10]);

    queue.close(new Error("device session changed"));
    queue.close(new Error("ignored second close"));
    const [activeError, pendingError] = await Promise.all([
      swipeError,
      tapError,
    ]);
    await flushMicrotasks();

    for (const error of [activeError, pendingError]) {
      expect(error).toBeInstanceOf(ControlInputError);
      expect(error.code).toBe("control-queue-closed");
      expect(error.message).toBe("device session changed");
    }
    expect(clock.pendingDelays).toEqual([]);
    expect(writer.writes).toHaveLength(1);
    expect(writer.closeReasons).toHaveLength(1);
    expect(queue.snapshot()).toMatchObject({
      closed: true,
      depth: 0,
      bytes: 0,
      entries: 0,
      active: false,
    });
    expect(() =>
      queue.enqueue(text("late"), SCREEN),
    ).toThrow("device session changed");
  });

  test("rejects active and queued work when the writer fails", async () => {
    const failure = new Error("write failed");
    const { writer, queue } = plainQueue();
    writer.rejectNext(failure);
    const first = queue.enqueue({ type: "home" }, SCREEN);
    const second = queue.enqueue(text("never"), SCREEN);
    const firstError = first.completion.catch((error) => error);
    const secondError = second.completion.catch((error) => error);

    const [activeError, pendingError] = await Promise.all([
      firstError,
      secondError,
    ]);
    await flushMicrotasks();

    for (const error of [activeError, pendingError]) {
      expect(error).toBeInstanceOf(ControlInputError);
      expect(error.code).toBe("control-dispatch-failed");
      expect(error.message).toContain("write failed");
    }
    expect((activeError as Error).cause).toBe(failure);
    expect(pendingError).toBe(activeError);
    expect(writer.writes).toHaveLength(1);
    expect(writer.closeReasons).toEqual([activeError]);
    expect(queue.snapshot()).toMatchObject({
      closed: true,
      depth: 0,
      bytes: 0,
      entries: 0,
      active: false,
    });
  });

  test("a close racing the final write cannot produce a completed result", async () => {
    let queue!: ControlInputQueue;
    const writer: ControlBinaryWriter = {
      write: async () => {
        queueMicrotask(() => queue.close(new Error("device switched")));
      },
    };
    queue = new ControlInputQueue({ writer });
    const input = queue.enqueue(text("race"), SCREEN);

    await expect(input.completion).rejects.toMatchObject({
      code: "control-queue-closed",
      message: "device switched",
    });
    expect(queue.snapshot()).toMatchObject({
      closed: true,
      depth: 0,
      bytes: 0,
      active: false,
    });
  });
});

describe("ControlInputQueue priority packets", () => {
  const RESET = Buffer.from([17]);
  const types = (writer: FakeWriter) => writer.writes.map((packet) => packet[0]);

  async function drain(clock: ManualSleeper): Promise<void> {
    while (clock.waits.length > 0) await clock.advanceNext();
  }

  test("writes a reset at the next step boundary of a long swipe", async () => {
    const { writer, clock, queue } = plainQueue();
    const swipeInput = queue.enqueue(swipe(1_000, 0.5, 0.8, 0.5, 0.2), SCREEN);
    await flushMicrotasks();
    expect(types(writer)).toEqual([2]); // touch down, now sleeping

    const reset = queue.enqueuePacket(RESET, {
      coalesceKey: "reset-video",
      priority: true,
    });
    await clock.advanceNext();
    expect(types(writer)).toEqual([2, 17, 2]);
    expect(await reset.completion).toEqual({ status: "completed" });

    await drain(clock);
    await swipeInput.completion;
    const swipePackets = writer.writes.filter((packet) => packet[0] === 2);
    expect(swipePackets).toHaveLength(64); // down, 62 moves, up
    expect(types(writer).filter((type) => type === 17)).toHaveLength(1);
  });

  test("merges resets even with gestures queued between them", async () => {
    const { writer, clock, queue } = plainQueue();
    const swipeInput = queue.enqueue(swipe(500, 0.5, 0.8, 0.5, 0.2), SCREEN);
    await flushMicrotasks();
    const first = queue.enqueuePacket(RESET, { coalesceKey: "reset-video", priority: true });
    const tapInput = queue.enqueue(tap(0.5, 0.5), SCREEN);
    const second = queue.enqueuePacket(RESET, { coalesceKey: "reset-video", priority: true });

    await drain(clock);
    await Promise.all([swipeInput.completion, tapInput.completion]);
    expect(await first.completion).toEqual({ status: "coalesced" });
    expect(await second.completion).toEqual({ status: "completed" });
    expect(types(writer).filter((type) => type === 17)).toHaveLength(1);
  });

  test("a full gesture queue cannot block a reset", async () => {
    const { writer, clock, queue } = plainQueue({ maxDepth: 2 });
    queue.enqueue(tap(0.1, 0.1), SCREEN);
    queue.enqueue(tap(0.2, 0.2), SCREEN);
    expectOverloaded(() => queue.enqueue(tap(0.3, 0.3), SCREEN));
    const reset = queue.enqueuePacket(RESET, { coalesceKey: "reset-video", priority: true });
    await flushMicrotasks();
    await drain(clock);
    expect(await reset.completion).toEqual({ status: "completed" });
  });

  test("an idle queue writes a priority packet at once and close rejects queued ones", async () => {
    const { writer, clock, queue } = plainQueue();
    const idle = queue.enqueuePacket(RESET, { coalesceKey: "reset-video", priority: true });
    await flushMicrotasks();
    expect(await idle.completion).toEqual({ status: "completed" });

    const blocked = writer.deferNext();
    const keyInput = queue.enqueue(key(3), SCREEN);
    const keyResult = keyInput.completion.catch((error: unknown) => error);
    await flushMicrotasks();
    const pending = queue.enqueuePacket(RESET, { coalesceKey: "reset-video", priority: true });
    expect(queue.snapshot().entries).toBe(2);
    queue.close(new Error("session ended"));
    blocked.resolve();
    await expect(pending.completion).rejects.toThrow("session ended");
    expect(await keyResult).toBeInstanceOf(Error);
  });

  test("bounds distinct priority keys", () => {
    const queue = makeQueue(new FakeWriter(), new ManualSleeper());
    for (let key = 0; key < 8; key++) {
      queue.enqueuePacket(RESET, { coalesceKey: `k${key}`, priority: true });
    }
    expectOverloaded(() =>
      queue.enqueuePacket(RESET, { coalesceKey: "k8", priority: true }),
    );
  });

  test("queues and coalesces non-priority standalone packets and compacts drained buffers", async () => {
    const { writer, clock, queue } = plainQueue({ maxDepth: 256 });
    const first = queue.enqueuePacket(Buffer.from([17, 1]), {
      coalesceKey: "sync",
    });
    const second = queue.enqueuePacket(Buffer.from([17, 2]), {
      coalesceKey: "sync",
    });
    const distinct = queue.enqueuePacket(Buffer.from([17, 3]));
    await flushMicrotasks();
    expect(await first.completion).toEqual({ status: "coalesced" });
    expect(await second.completion).toEqual({ status: "completed" });
    expect(await distinct.completion).toEqual({ status: "completed" });
    expect(writer.writes).toEqual([Buffer.from([17, 2]), Buffer.from([17, 3])]);

    // Enqueue >64 distinct entries to exercise head compaction without dropping order.
    const gate = writer.deferNext();
    const handles = [];
    for (let i = 0; i < 130; i++) {
      handles.push(queue.enqueue(key(3, "down"), SCREEN));
    }
    await flushMicrotasks();
    gate.resolve();
    const results = await Promise.all(handles.map((h) => h.completion));
    expect(results).toHaveLength(130);
    expect(results.every((r) => r.status === "completed")).toBe(true);
    expect(() => queue.enqueuePacket(Buffer.alloc(0))).toThrow(
      "control packet must be a non-empty Buffer",
    );
  });
});
