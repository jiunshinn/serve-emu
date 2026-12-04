import { spyOn } from "bun:test";

export type ConsoleSpy = ReturnType<typeof spyOn<Console, "error">>;

/** Runs `run` with `console[method]` silenced, restoring it afterwards. */
export async function withConsoleSpy<T>(
  method: "log" | "warn" | "error",
  run: (spy: ConsoleSpy) => T | Promise<T>,
): Promise<T> {
  const spy = spyOn(console, method as "error").mockImplementation(() => {});
  try {
    return await run(spy);
  } finally {
    spy.mockRestore();
  }
}
