import { expect, test } from "bun:test";
import { BoundedHistory } from "../src/shared/bounded-history.ts";

test("history grows after wrapping without changing order or byte counts", () => {
  const history = new BoundedHistory<number>(4096, 4096);
  for (let i = 0; i < 2148; i++) history.push(i, 2);
  expect(history.push(2148, 1)).toBe(1);
  expect(history.push(2149, 1)).toBe(0);
  expect(history.bytes).toBe(4096);
  expect(history.at(history.length)).toBeUndefined();
  const saved = history.drain();
  expect(history.bytes).toBe(0);
  history.push(2150, 1);
  expect(saved).toEqual(Array.from({ length: 2049 }, (_, i) => i + 101));
  expect(history.drain()).toEqual([2150]);
});

test("only adjacent values cost a separator and oversized values leave history intact", () => {
  const history = new BoundedHistory<string>(3, 5, 1);
  history.push("ab", 2);
  history.push("cd", 2);
  expect(history.push("abcdef", 6)).toBe(1);
  expect(history.bytes).toBe(5);
  expect(history.at(0)).toBe("ab");
  expect(history.push("12345", 5)).toBe(2);
  expect(history.bytes).toBe(5);
  expect(history.drain()).toEqual(["12345"]);
});
