/**
 * Keep the newest values that fit both limits. JSON commas and display
 * newlines cost one byte between values. Independent log records cost zero.
 * Parallel arrays avoid a wrapper object per entry and repeated encoding.
 */
export class BoundedHistory<T> {
  #values: (T | undefined)[] = [];
  #sizes: number[] = [];
  #head = 0;
  #slots: number;
  length = 0;
  bytes = 0;

  constructor(
    readonly capacity: number,
    readonly maxBytes: number,
    readonly separatorBytes = 0,
  ) {
    // A large configured count must not allocate a huge array for a small byte budget.
    this.#slots = Math.min(capacity, 2048);
  }

  at(index: number): T | undefined {
    if (index < 0 || index >= this.length) return undefined;
    const slot = this.#head + index;
    return this.#values[slot < this.#slots ? slot : slot - this.#slots];
  }

  /** Return the number dropped. An oversized value leaves all old entries intact. */
  push(value: T, size: number): number {
    if (size > this.maxBytes) return 1;
    let dropped = 0;
    while (this.length && (this.length === this.capacity ||
      this.bytes + this.separatorBytes + size > this.maxBytes)) {
      this.#values[this.#head] = undefined;
      this.bytes -= this.#sizes[this.#head];
      if (++this.#head === this.#slots) this.#head = 0;
      if (--this.length) this.bytes -= this.separatorBytes;
      dropped++;
    }
    if (this.length === this.#slots) this.#grow();
    let index = this.#head + this.length;
    if (index >= this.#slots) index -= this.#slots;
    this.#values[index] = value;
    this.#sizes[index] = size;
    this.bytes += size + (this.length ? this.separatorBytes : 0);
    this.length++;
    return dropped;
  }

  #grow(): void {
    if (this.#head) {
      this.#values = this.#values.slice(this.#head).concat(this.#values.slice(0, this.#head));
      this.#sizes = this.#sizes.slice(this.#head).concat(this.#sizes.slice(0, this.#head));
      this.#head = 0;
    }
    this.#slots = Math.min(this.capacity, this.#slots * 2);
  }

  clear(): void {
    this.#values = [];
    this.#sizes = [];
    this.#slots = Math.min(this.capacity, 2048);
    this.#head = this.length = this.bytes = 0;
  }

  drain(): T[] {
    const result = new Array<T>(this.length);
    for (let i = 0; i < this.length; i++) result[i] = this.at(i)!;
    this.clear();
    return result;
  }
}
