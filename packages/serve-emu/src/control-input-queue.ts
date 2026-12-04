import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
  compileGesture,
  type ControlStep,
  type Gesture,
  type Screen,
} from "./input.ts";

const DEFAULT_CONTROL_QUEUE_MAX_DEPTH = 128;
const DEFAULT_CONTROL_QUEUE_MAX_BYTES = 1024 * 1024;
// Priority packets coalesce by key, so this only bounds distinct keys.
const MAX_PRIORITY_ENTRIES = 8;

export type ControlInputErrorCode =
  | "control-queue-overloaded"
  | "control-queue-closed"
  | "control-writer-closed"
  | "control-writer-error"
  | "control-dispatch-failed";

export class ControlInputError extends Error {
  constructor(
    readonly code: ControlInputErrorCode,
    message: string,
    readonly meta?: Record<string, number>,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ControlInputError";
  }
}

export type ControlInputCompletion = {
  status: "completed" | "coalesced";
};

export type ControlInputHandle = {
  gesture: Gesture;
  completion: Promise<ControlInputCompletion>;
};

export type ControlPacketHandle = {
  completion: Promise<ControlInputCompletion>;
};

export type ControlBinaryWriter = {
  write(packet: Buffer, signal: AbortSignal): Promise<void>;
  close?: (reason: Error) => void;
};

export type ControlInputClock = {
  sleep(ms: number, signal: AbortSignal): Promise<void>;
};

type WriteWaiter = {
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
  callbackDone: boolean;
  drained: boolean;
  needsDrain: boolean;
  writeReturned: boolean;
};

function signalError(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new ControlInputError("control-queue-closed", fallback);
}

export class SocketControlWriter implements ControlBinaryWriter {
  #failure: ControlInputError | null = null;
  #waiters = new Set<WriteWaiter>();

  constructor(readonly socket: Socket) {
    socket.on("drain", this.#onDrain);
    socket.on("error", this.#onError);
    socket.on("close", this.#onClose);
    if (socket.destroyed || !socket.writable) {
      this.#failure = new ControlInputError(
        "control-writer-closed",
        "scrcpy control socket is not writable",
      );
    }
  }

  async write(packet: Buffer, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signalError(signal, "control write aborted");
    if (this.#failure) throw this.#failure;

    await new Promise<void>((resolve, reject) => {
      const waiter: WriteWaiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {},
        callbackDone: false,
        drained: false,
        needsDrain: false,
        writeReturned: false,
      };
      waiter.onAbort = () => {
        if (!this.#waiters.delete(waiter)) return;
        signal.removeEventListener("abort", waiter.onAbort);
        reject(signalError(signal, "control write aborted"));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.#waiters.add(waiter);

      if (this.#failure) {
        this.#rejectWaiter(waiter, this.#failure);
      } else if (signal.aborted) {
        waiter.onAbort();
      } else {
        try {
          const writable = this.socket.write(packet, (err?: Error | null) => {
            if (err) {
              this.#fail(
                new ControlInputError(
                  "control-writer-error",
                  `scrcpy control write failed: ${err.message}`,
                  undefined,
                  { cause: err },
                ),
              );
              return;
            }
            waiter.callbackDone = true;
            this.#finishWaiterIfReady(waiter);
          });
          waiter.needsDrain = !writable;
          waiter.drained = writable;
          waiter.writeReturned = true;
          this.#finishWaiterIfReady(waiter);
        } catch (err) {
          this.#fail(
            new ControlInputError(
              "control-writer-error",
              `scrcpy control write failed: ${err instanceof Error ? err.message : String(err)}`,
              undefined,
              { cause: err },
            ),
          );
        }
      }
    });
  }

  close(reason: Error): void {
    const failure =
      reason instanceof ControlInputError
        ? reason
        : new ControlInputError(
            "control-writer-closed",
            reason.message,
            undefined,
            { cause: reason },
          );
    this.#fail(failure);
  }

  #onDrain = () => {
    for (const waiter of Array.from(this.#waiters)) {
      waiter.drained = true;
      this.#finishWaiterIfReady(waiter);
    }
  };

  #onError = (err: Error) => {
    this.#fail(
      new ControlInputError(
        "control-writer-error",
        `scrcpy control socket error: ${err.message}`,
        undefined,
        { cause: err },
      ),
    );
  };

  #onClose = () => {
    this.#fail(
      new ControlInputError(
        "control-writer-closed",
        "scrcpy control socket closed",
      ),
    );
  };

  #fail(failure: ControlInputError): void {
    if (!this.#failure) this.#failure = failure;
    for (const waiter of Array.from(this.#waiters)) {
      this.#rejectWaiter(waiter, this.#failure);
    }
  }

  #finishWaiterIfReady(waiter: WriteWaiter): void {
    if (
      !waiter.writeReturned ||
      !waiter.callbackDone ||
      (waiter.needsDrain && !waiter.drained)
    ) {
      return;
    }
    if (!this.#waiters.delete(waiter)) return;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.resolve();
  }

  #rejectWaiter(waiter: WriteWaiter, reason: unknown): void {
    if (!this.#waiters.delete(waiter)) return;
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    waiter.reject(reason);
  }
}

type CompletionWaiter = {
  status: ControlInputCompletion["status"];
  resolve: (result: ControlInputCompletion) => void;
  reject: (reason: unknown) => void;
};

type QueueEntry = {
  steps: ControlStep[];
  bytes: number;
  gesture: Gesture | null;
  moveKey: string | null;
  coalesceKey: string | null;
  waiters: CompletionWaiter[];
};

export type ControlInputQueueSnapshot = {
  closed: boolean;
  depth: number;
  bytes: number;
  entries: number;
  active: boolean;
  reservedReleases: number;
  maxDepth: number;
  maxBytes: number;
};

export type ControlInputQueueOptions = {
  writer?: ControlBinaryWriter;
  socket?: Socket;
  clock?: ControlInputClock;
  maxDepth?: number;
  maxBytes?: number;
};

const SYSTEM_CLOCK: ControlInputClock = {
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};

export class ControlInputQueue {
  readonly #writer: ControlBinaryWriter;
  readonly #clock: ControlInputClock;
  readonly #maxDepth: number;
  readonly #maxBytes: number;
  readonly #controller = new AbortController();
  #pending: QueueEntry[] = [];
  #pendingHead = 0;
  #priority: QueueEntry[] = [];
  #priorityHead = 0;
  #active: QueueEntry | null = null;
  #depth = 0;
  #bytes = 0;
  #running = false;
  #scheduled = false;
  #closedError: Error | null = null;
  #heldInputs = new Set<string>();

  constructor(options: ControlInputQueueOptions) {
    if (Boolean(options.writer) === Boolean(options.socket)) {
      throw new Error("ControlInputQueue requires exactly one writer or socket");
    }
    this.#writer =
      options.writer ?? new SocketControlWriter(options.socket as Socket);
    this.#clock = options.clock ?? SYSTEM_CLOCK;
    this.#maxDepth = positiveInteger(
      options.maxDepth ?? DEFAULT_CONTROL_QUEUE_MAX_DEPTH,
      "maxDepth",
    );
    this.#maxBytes = positiveInteger(
      options.maxBytes ?? DEFAULT_CONTROL_QUEUE_MAX_BYTES,
      "maxBytes",
    );
  }

  enqueue(gesture: Gesture, screen: Screen): ControlInputHandle {
    this.#assertOpen();
    const compiled = compileGesture(gesture, screen);
    const input = compiled.gesture;
    const touchKey = input.type === "touch" ? `touch:${input.pointerId ?? 0}` : null;
    const moveKey = input.type === "touch" && input.action === "move" ? touchKey : null;
    const action = input.type === "touch" || input.type === "key" ? input.action : undefined;
    const heldKey = input.type === "key" ? `key:${input.keycode}` : touchKey;
    const newHold = heldKey !== null && action === "down" && !this.#heldInputs.has(heldKey);
    const release = heldKey !== null && action === "up" && this.#heldInputs.has(heldKey);
    const nextReservedReleases = this.#heldInputs.size + Number(newHold) - Number(release);
    const waiter = this.#createWaiter();
    const tail =
      this.#pendingHead < this.#pending.length
        ? this.#pending[this.#pending.length - 1]
        : undefined;

    if (moveKey && tail?.moveKey === moveKey) {
      this.#reserveCoalesced(tail, compiled.bytes);
      const previous = tail.waiters[tail.waiters.length - 1];
      if (previous) previous.status = "coalesced";
      tail.steps = compiled.steps;
      tail.bytes = compiled.bytes;
      tail.gesture = compiled.gesture;
      tail.waiters.push(waiter.waiter);
      return { gesture: compiled.gesture, completion: waiter.promise };
    }

    this.#reserveNew(compiled.bytes, nextReservedReleases);
    if (newHold) this.#heldInputs.add(heldKey);
    if (release) this.#heldInputs.delete(heldKey);
    this.#pending.push({
      steps: compiled.steps,
      bytes: compiled.bytes,
      gesture: compiled.gesture,
      moveKey,
      coalesceKey: null,
      waiters: [waiter.waiter],
    });
    this.#schedule();
    return { gesture: compiled.gesture, completion: waiter.promise };
  }

  /**
   * Queues a standalone control packet. A `priority` packet (one that does not
   * touch pointer state, such as reset-video) is written at the next step
   * boundary of whatever gesture is running instead of waiting behind the
   * queue, merges into a pending priority packet with the same key, and does
   * not count against the gesture depth limit.
   */
  enqueuePacket(
    packet: Buffer,
    options: { coalesceKey?: string; priority?: boolean } = {},
  ): ControlPacketHandle {
    this.#assertOpen();
    if (!Buffer.isBuffer(packet) || packet.length === 0) {
      throw new Error("control packet must be a non-empty Buffer");
    }
    const bytes = packet.length;
    const coalesceKey = options.coalesceKey ?? null;
    const waiter = this.#createWaiter();
    if (options.priority) {
      let queued: QueueEntry | undefined;
      if (coalesceKey) {
        for (let i = this.#priorityHead; i < this.#priority.length; i++) {
          if (this.#priority[i]!.coalesceKey === coalesceKey) {
            queued = this.#priority[i];
            break;
          }
        }
      }
      if (queued) {
        const previous = queued.waiters[queued.waiters.length - 1];
        if (previous) previous.status = "coalesced";
        queued.steps = [{ delayMs: 0, packet: Buffer.from(packet) }];
        queued.bytes = bytes;
        queued.waiters.push(waiter.waiter);
        return { completion: waiter.promise };
      }
      const priorityCount = this.#priority.length - this.#priorityHead;
      if (priorityCount >= MAX_PRIORITY_ENTRIES) {
        throw new ControlInputError(
          "control-queue-overloaded",
          "scrcpy control priority queue is full",
          { entries: priorityCount },
        );
      }
      this.#priority.push({
        steps: [{ delayMs: 0, packet: Buffer.from(packet) }],
        bytes,
        gesture: null,
        moveKey: null,
        coalesceKey,
        waiters: [waiter.waiter],
      });
      this.#schedule();
      return { completion: waiter.promise };
    }
    const tail =
      this.#pendingHead < this.#pending.length
        ? this.#pending[this.#pending.length - 1]
        : undefined;

    if (coalesceKey && tail?.coalesceKey === coalesceKey) {
      this.#reserveCoalesced(tail, bytes);
      const previous = tail.waiters[tail.waiters.length - 1];
      if (previous) previous.status = "coalesced";
      tail.steps = [{ delayMs: 0, packet: Buffer.from(packet) }];
      tail.bytes = bytes;
      tail.waiters.push(waiter.waiter);
      return { completion: waiter.promise };
    }

    this.#reserveNew(bytes);
    this.#pending.push({
      steps: [{ delayMs: 0, packet: Buffer.from(packet) }],
      bytes,
      gesture: null,
      moveKey: null,
      coalesceKey,
      waiters: [waiter.waiter],
    });
    this.#schedule();
    return { completion: waiter.promise };
  }

  close(reason: Error = new Error("control input queue closed")): void {
    if (this.#closedError) return;
    this.#closedError =
      reason instanceof ControlInputError
        ? reason
        : new ControlInputError(
            "control-queue-closed",
            reason.message,
            undefined,
            { cause: reason },
          );
    this.#controller.abort(this.#closedError);
    this.#writer.close?.(this.#closedError);
    this.#heldInputs.clear();

    const pending = this.#pending;
    const pendingHead = this.#pendingHead;
    this.#pending = [];
    this.#pendingHead = 0;
    for (let i = pendingHead; i < pending.length; i++) {
      const entry = pending[i]!;
      this.#rejectEntry(entry, this.#closedError);
      this.#release(entry);
    }
    const priority = this.#priority;
    const priorityHead = this.#priorityHead;
    this.#priority = [];
    this.#priorityHead = 0;
    for (let i = priorityHead; i < priority.length; i++) {
      this.#rejectEntry(priority[i]!, this.#closedError);
    }
  }

  snapshot(): ControlInputQueueSnapshot {
    return {
      closed: this.#closedError !== null,
      depth: this.#depth,
      bytes: this.#bytes,
      entries:
        this.#pending.length -
        this.#pendingHead +
        (this.#priority.length - this.#priorityHead) +
        (this.#active ? 1 : 0),
      active: this.#active !== null,
      reservedReleases: this.#heldInputs.size,
      maxDepth: this.#maxDepth,
      maxBytes: this.#maxBytes,
    };
  }

  assertOpen(): void {
    this.#assertOpen();
  }

  #assertOpen(): void {
    if (this.#closedError) throw this.#closedError;
  }

  #createWaiter(): {
    waiter: CompletionWaiter;
    promise: Promise<ControlInputCompletion>;
  } {
    let resolve!: (result: ControlInputCompletion) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<ControlInputCompletion>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return {
      promise,
      waiter: { status: "completed", resolve, reject },
    };
  }

  #reserveNew(
    bytes: number,
    reservedReleases = this.#heldInputs.size,
  ): void {
    this.#assertCapacity(
      this.#depth + 1,
      this.#bytes + bytes,
      reservedReleases,
    );
    this.#depth++;
    this.#bytes += bytes;
  }

  #reserveCoalesced(entry: QueueEntry, bytes: number): void {
    const nextBytes = this.#bytes - entry.bytes + bytes;
    this.#assertCapacity(
      this.#depth + 1,
      nextBytes,
      this.#heldInputs.size,
    );
    this.#depth++;
    this.#bytes = nextBytes;
  }

  #assertCapacity(
    depth: number,
    bytes: number,
    reservedReleases: number,
  ): void {
    if (
      depth + reservedReleases <= this.#maxDepth &&
      bytes + reservedReleases * 32 <= this.#maxBytes
    ) {
      return;
    }
    throw new ControlInputError(
      "control-queue-overloaded",
      "scrcpy control input queue is full",
      {
        depth: this.#depth,
        bytes: this.#bytes,
        maxDepth: this.#maxDepth,
        maxBytes: this.#maxBytes,
      },
    );
  }

  #schedule(): void {
    if (this.#scheduled || this.#running || this.#closedError) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      void this.#pump();
    });
  }

  async #pump(): Promise<void> {
    if (this.#running || this.#closedError) return;
    this.#running = true;
    try {
      while (
        !this.#closedError &&
        (this.#pendingHead < this.#pending.length ||
          this.#priorityHead < this.#priority.length)
      ) {
        if (this.#priorityHead < this.#priority.length) {
          try {
            await this.#writePriority();
          } catch {
            return; // #writePriority already closed the queue with the failure.
          }
        }
        if (this.#closedError || this.#pendingHead >= this.#pending.length)
          continue;
        const entry = this.#pending[this.#pendingHead]!;
        this.#pending[this.#pendingHead] = undefined as unknown as QueueEntry;
        this.#pendingHead++;
        if (this.#pendingHead === this.#pending.length) {
          this.#pending.length = 0;
          this.#pendingHead = 0;
        } else if (
          this.#pendingHead >= 64 &&
          this.#pendingHead * 2 >= this.#pending.length
        ) {
          this.#pending = this.#pending.slice(this.#pendingHead);
          this.#pendingHead = 0;
        }
        this.#active = entry;
        try {
          await this.#dispatch(entry.steps);
          if (this.#controller.signal.aborted) {
            throw signalError(
              this.#controller.signal,
              "control input queue closed",
            );
          }
          for (const waiter of entry.waiters) {
            waiter.resolve({ status: waiter.status });
          }
        } catch (err) {
          const failure =
            this.#controller.signal.aborted
              ? signalError(
                  this.#controller.signal,
                  "control input queue closed",
                )
              : err instanceof ControlInputError
              ? err
              : new ControlInputError(
                  "control-dispatch-failed",
                  `scrcpy control dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                  undefined,
                  { cause: err },
                );
          this.#rejectEntry(entry, failure);
          this.#release(entry);
          this.#active = null;
          this.close(failure);
          return;
        }
        this.#release(entry);
        this.#active = null;
      }
    } finally {
      this.#running = false;
      if (
        !this.#closedError &&
        (this.#pendingHead < this.#pending.length ||
          this.#priorityHead < this.#priority.length)
      ) {
        this.#schedule();
      }
    }
  }

  /** Writes queued priority packets; a failure closes the queue. */
  async #writePriority(): Promise<void> {
    while (!this.#closedError && this.#priorityHead < this.#priority.length) {
      const entry = this.#priority[this.#priorityHead]!;
      this.#priority[this.#priorityHead] = undefined as unknown as QueueEntry;
      this.#priorityHead++;
      if (this.#priorityHead === this.#priority.length) {
        this.#priority.length = 0;
        this.#priorityHead = 0;
      }
      try {
        for (const step of entry.steps) {
          await this.#writer.write(step.packet, this.#controller.signal);
        }
        if (this.#controller.signal.aborted) {
          throw signalError(this.#controller.signal, "control input queue closed");
        }
      } catch (err) {
        const failure = this.#controller.signal.aborted
          ? signalError(this.#controller.signal, "control input queue closed")
          : err instanceof ControlInputError
            ? err
            : new ControlInputError(
                "control-dispatch-failed",
                `scrcpy control dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
                undefined,
                { cause: err },
              );
        this.#rejectEntry(entry, failure);
        this.close(failure);
        throw failure;
      }
      for (const waiter of entry.waiters) {
        waiter.resolve({ status: waiter.status });
      }
    }
  }

  async #dispatch(steps: ControlStep[]): Promise<void> {
    let behindMs = 0;
    for (const step of steps) {
      if (this.#controller.signal.aborted) {
        throw signalError(
          this.#controller.signal,
          "control input queue closed",
        );
      }
      if (step.delayMs > 0) {
        const targetDelayMs = step.delayMs - behindMs;
        if (targetDelayMs > 0) {
          const startedAt = performance.now();
          await this.#clock.sleep(targetDelayMs, this.#controller.signal);
          const actualMs = performance.now() - startedAt;
          // Carry real timer overshoot forward so multi-step swipes stay close
          // to their requested duration. Instant fake clocks report ~0 ms,
          // which clamps behindMs to 0 and keeps scheduled delays exact.
          behindMs = Math.max(0, behindMs + actualMs - step.delayMs);
        } else {
          behindMs = Math.max(0, behindMs - step.delayMs);
        }
      }
      if (this.#controller.signal.aborted) {
        throw signalError(
          this.#controller.signal,
          "control input queue closed",
        );
      }
      // Between two steps of a long gesture, let a waiting priority packet
      // (a video reset) go out ahead of the next step instead of holding it
      // for the whole gesture. Checking after the step's sleep also sends a
      // reset that arrived during that sleep before the step, not after it.
      if (this.#priorityHead < this.#priority.length) {
        await this.#writePriority();
      }
      await this.#writer.write(step.packet, this.#controller.signal);
      if (this.#controller.signal.aborted) {
        throw signalError(
          this.#controller.signal,
          "control input queue closed",
        );
      }
    }
  }

  #rejectEntry(entry: QueueEntry, reason: unknown): void {
    for (const waiter of entry.waiters) waiter.reject(reason);
  }

  #release(entry: QueueEntry): void {
    this.#depth -= entry.waiters.length;
    this.#bytes -= entry.bytes;
  }
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
