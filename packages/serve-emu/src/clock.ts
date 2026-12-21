// Inject only the clock operations each service uses. Tests can supply opaque timer handles.
export type Clock = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(timer: unknown): void;
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(timer: unknown): void;
};

export type TimeoutClock = Pick<Clock, "now" | "setTimeout" | "clearTimeout">;
export type IntervalClock = Pick<Clock, "now" | "setInterval" | "clearInterval">;

export const SYSTEM_CLOCK: Clock = {
  now: Date.now,
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
};
