import type { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { StreamWriter } from "./stream-writer.ts";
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

function signalError(signal: AbortSignal, fallback: string): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new ControlInputError("control-queue-closed", fallback);
}

function controlFailure(
  code: ControlInputErrorCode,
  message: string,
  cause: unknown,
): ControlInputError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new ControlInputError(code, `${message}: ${detail}`, undefined, { cause });
}

function closedError(code: "control-queue-closed" | "control-writer-closed", reason: Error) {
  return reason instanceof ControlInputError
    ? reason
    : new ControlInputError(code, reason.message, undefined, { cause: reason });
}

export class SocketControlWriter extends StreamWriter implements ControlBinaryWriter {
  constructor(readonly socket: Socket) {
    super(
      socket,
      (err) => controlFailure("control-writer-error", "scrcpy control write failed", err),
      (signal) => signalError(signal, "control write aborted"),
    );
    socket.on("error", (err) => {
      this.fail(controlFailure("control-writer-error", "scrcpy control socket error", err));
    });
    socket.on("close", () => {
      this.fail(new ControlInputError("control-writer-closed", "scrcpy control socket closed"));
    });
    if (socket.destroyed || !socket.writable) {
      this.fail(new ControlInputError("control-writer-closed", "scrcpy control socket is not writable"));
    }
  }

  close(reason: Error): void {
    this.fail(closedError("control-writer-closed", reason));
  }
}

type QueueEntry = {
  steps: ControlStep[];
  bytes: number;
  // Numeric pointer IDs and caller-supplied packet names cannot collide.
  key: number | string | null;
  waiters: ReturnType<typeof Promise.withResolvers<ControlInputCompletion>>[];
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
  #priority: QueueEntry[] = [];
  #active: QueueEntry | null = null;
  #depth = 0;
  #bytes = 0;
  #running = false;
  #closedError: Error | null = null;
  #openPointers = new Set<number>();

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
    this.assertOpen();
    const { gesture: parsed, steps, bytes } = compileGesture(gesture, { ...screen });
    const touch = parsed.type === "touch" ? parsed : null;
    const pointer = touch ? touch.pointerId ?? 0 : null;
    const pressed = pointer !== null && this.#openPointers.has(pointer);
    const key = touch?.action === "move" ? pointer : null;
    const tail = this.#pending.at(-1);
    const match = key !== null && tail?.key === key ? tail : undefined;
    let releases = this.#openPointers.size;
    if (touch?.action === "down" && !pressed) releases++;
    if (touch?.action === "up" && pressed) releases--;
    this.#reserve(bytes - (match?.bytes ?? 0), releases);
    if (pointer !== null && touch?.action === "down") this.#openPointers.add(pointer);
    if (pointer !== null && touch?.action === "up") this.#openPointers.delete(pointer);
    return { gesture: parsed, completion: this.#add(this.#pending, steps, bytes, key, match) };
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
    this.assertOpen();
    if (!Buffer.isBuffer(packet) || packet.length === 0) {
      throw new Error("control packet must be a non-empty Buffer");
    }
    const bytes = packet.length;
    const coalesceKey = options.coalesceKey ?? null;
    const queue = options.priority ? this.#priority : this.#pending;
    const queued = options.priority && coalesceKey
      ? queue.find((entry) => entry.key === coalesceKey)
      : queue.at(-1);
    const match = coalesceKey && queued?.key === coalesceKey ? queued : undefined;
    if (!options.priority) {
      this.#reserve(bytes - (match?.bytes ?? 0));
    } else if (!match && queue.length >= MAX_PRIORITY_ENTRIES) {
      throw new ControlInputError(
        "control-queue-overloaded",
        "scrcpy control priority queue is full",
        { entries: queue.length },
      );
    }
    const steps = [{ delayMs: 0, packet: Buffer.from(packet) }];
    return { completion: this.#add(queue, steps, bytes, coalesceKey, match) };
  }

  #add(
    queue: QueueEntry[], steps: ControlStep[], bytes: number,
    key: QueueEntry["key"], match?: QueueEntry,
  ): Promise<ControlInputCompletion> {
    const waiter = Promise.withResolvers<ControlInputCompletion>();
    if (match) {
      match.steps = steps;
      match.bytes = bytes;
      match.waiters.push(waiter);
    } else {
      queue.push({ steps, bytes, key, waiters: [waiter] });
      if (!this.#running) {
        this.#running = true;
        queueMicrotask(() => void this.#pump());
      }
    }
    return waiter.promise;
  }

  close(reason: Error = new Error("control input queue closed")): void {
    if (this.#closedError) return;
    this.#closedError = closedError("control-queue-closed", reason);
    this.#controller.abort(this.#closedError);
    this.#writer.close?.(this.#closedError);
    this.#openPointers.clear();

    const pending = this.#pending;
    this.#pending = [];
    for (const entry of pending) {
      this.#rejectEntry(entry, this.#closedError);
      this.#release(entry);
    }
    const priority = this.#priority;
    this.#priority = [];
    for (const entry of priority) this.#rejectEntry(entry, this.#closedError);
  }

  snapshot(): ControlInputQueueSnapshot {
    return {
      closed: this.#closedError !== null,
      depth: this.#depth,
      bytes: this.#bytes,
      entries:
        this.#pending.length + this.#priority.length + (this.#active ? 1 : 0),
      active: this.#active !== null,
      reservedReleases: this.#openPointers.size,
      maxDepth: this.#maxDepth,
      maxBytes: this.#maxBytes,
    };
  }

  assertOpen(): void {
    if (this.#closedError) throw this.#closedError;
  }

  #reserve(deltaBytes: number, releases = this.#openPointers.size): void {
    const bytes = this.#bytes + deltaBytes;
    // Each down must leave room for its matching 32-byte release packet.
    if (this.#depth + 1 + releases > this.#maxDepth || bytes + releases * 32 > this.#maxBytes) {
      throw new ControlInputError(
        "control-queue-overloaded",
        "scrcpy control input queue is full",
        { depth: this.#depth, bytes: this.#bytes, maxDepth: this.#maxDepth, maxBytes: this.#maxBytes },
      );
    }
    this.#depth++;
    this.#bytes = bytes;
  }

  async #pump(): Promise<void> {
    try {
      while (!this.#closedError && (this.#pending.length || this.#priority.length)) {
        await this.#writePriority();
        if (this.#closedError) return;
        const entry = this.#pending.shift();
        if (!entry) continue;
        this.#active = entry;
        await this.#dispatch(entry.steps);
        this.#complete(entry);
        this.#release(entry);
        this.#active = null;
      }
    } catch (err) {
      const failure = this.#dispatchFailure(err);
      if (this.#active) {
        this.#rejectEntry(this.#active, failure);
        this.#release(this.#active);
        this.#active = null;
      }
      this.close(failure);
    } finally {
      this.#running = false;
    }
  }

  /** Writes queued priority packets; a failure closes the queue. */
  async #writePriority(): Promise<void> {
    while (!this.#closedError && this.#priority.length > 0) {
      const entry = this.#priority.shift()!;
      try {
        for (const step of entry.steps) {
          await this.#writer.write(step.packet, this.#controller.signal);
        }
        this.#complete(entry);
      } catch (err) {
        const failure = this.#dispatchFailure(err);
        this.#rejectEntry(entry, failure);
        this.close(failure);
        throw failure;
      }
    }
  }

  #complete(entry: QueueEntry): void {
    this.assertOpen();
    const last = entry.waiters.at(-1);
    for (const waiter of entry.waiters) {
      waiter.resolve({ status: waiter === last ? "completed" : "coalesced" });
    }
  }

  #dispatchFailure(err: unknown): Error {
    const { signal } = this.#controller;
    if (signal.aborted) return signalError(signal, "control input queue closed");
    if (err instanceof ControlInputError) return err;
    return controlFailure("control-dispatch-failed", "scrcpy control dispatch failed", err);
  }

  async #dispatch(steps: ControlStep[]): Promise<void> {
    for (const step of steps) {
      this.assertOpen();
      if (step.delayMs > 0) {
        await this.#clock.sleep(step.delayMs, this.#controller.signal);
        this.assertOpen();
      }
      // Between two steps of a long gesture, let a waiting priority packet
      // (a video reset) go out ahead of the next step instead of holding it
      // for the whole gesture. Checking after the step's sleep also sends a
      // reset that arrived during that sleep before the step, not after it.
      await this.#writePriority();
      await this.#writer.write(step.packet, this.#controller.signal);
      this.assertOpen();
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
