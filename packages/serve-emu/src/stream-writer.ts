import type { Writable } from "node:stream";

type PendingWrite = {
  signal: AbortSignal;
  onAbort: () => void;
  resolve: () => void;
  reject: (reason: unknown) => void;
  callbackDone: boolean;
  writable: boolean | undefined;
};

/**
 * A write needs both its callback and, on backpressure, a drain event.
 * A stream failure ends all writes. An abort affects only its own write.
 * The owner translates stream errors and close events into calls to fail().
 */
export class StreamWriter {
  readonly #pending = new Set<PendingWrite>();
  #failure?: { reason: unknown };

  constructor(
    private readonly stream: Writable,
    private readonly writeError: (cause: unknown) => unknown = (cause) => cause,
    private readonly abortError: (signal: AbortSignal) => unknown = (signal) => signal.reason,
  ) {
    stream.on("drain", () => {
      for (const write of this.#pending) {
        if (write.writable !== false) continue;
        write.writable = true;
        if (write.callbackDone) this.#settle(write);
      }
    });
  }

  async write(chunk: Buffer, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw this.abortError(signal);
    if (this.#failure) throw this.#failure.reason;

    await new Promise<void>((resolve, reject) => {
      const write: PendingWrite = {
        signal, resolve, reject,
        onAbort: () => this.#settle(write, { reason: this.abortError(signal) }),
        callbackDone: false,
        writable: undefined,
      };
      this.#pending.add(write);
      signal.addEventListener("abort", write.onAbort, { once: true });
      if (signal.aborted) return write.onAbort();
      if (this.#failure) return this.#settle(write, this.#failure);
      try {
        write.writable = this.stream.write(chunk, (error) => {
          if (error) return this.fail(this.writeError(error));
          write.callbackDone = true;
          if (write.writable) this.#settle(write);
        });
        // A test double or a stream implementation can call back synchronously.
        if (write.writable && write.callbackDone) this.#settle(write);
      } catch (error) {
        this.fail(this.writeError(error));
      }
    });
  }

  fail(reason: unknown): void {
    this.#failure ??= { reason };
    for (const write of this.#pending) this.#settle(write, this.#failure);
  }

  #settle(write: PendingWrite, failure?: { reason: unknown }): void {
    if (!this.#pending.delete(write)) return;
    write.signal.removeEventListener("abort", write.onAbort);
    if (failure) write.reject(failure.reason);
    else write.resolve();
  }
}
