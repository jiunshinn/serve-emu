import { describe, expect, test } from "bun:test";
import {
  MAX_TEXT_BYTES,
  compileGesture,
  normalizeTextForControl,
  parseGesture,
  type Gesture,
} from "../src/input.ts";

function parsedText(text: string): Extract<Gesture, { type: "text" }> {
  const gesture = parseGesture({ type: "text", text });
  if (gesture.type !== "text") throw new Error("expected a text gesture");
  return gesture;
}

function decodeTextPacket(packet: Buffer): string {
  expect(packet.readUInt8(0)).toBe(1);
  const length = packet.readUInt32BE(1);
  expect(packet.length).toBe(5 + length);
  return packet.subarray(5).toString("utf8");
}

// The control queue writes compileGesture's steps to the socket as they are.
async function dispatchText(gesture: Extract<Gesture, { type: "text" }>) {
  const { steps } = compileGesture(gesture, { width: 1080, height: 1920 });
  expect(steps).toHaveLength(1);
  return steps[0]!.packet;
}

async function expectParsedPacketParity(input: string, expected: string) {
  const gesture = parsedText(input);
  expect(gesture.text).toBe(expected);
  expect(Buffer.byteLength(gesture.text, "utf8")).toBeLessThanOrEqual(MAX_TEXT_BYTES);

  const packet = await dispatchText(gesture);
  expect(packet.readUInt32BE(1)).toBe(Buffer.byteLength(gesture.text, "utf8"));
  expect(decodeTextPacket(packet)).toBe(gesture.text);
}

describe("normalizeTextForControl", () => {
  test.each<[string, string, number]>([
    ["hello", "hello", 5],
    ["", "", 0],
    ["a".repeat(MAX_TEXT_BYTES + 1), "a".repeat(MAX_TEXT_BYTES), 300],
    [`${"a".repeat(298)}éZ`, `${"a".repeat(298)}é`, 300],
    [`${"a".repeat(298)}😀`, "a".repeat(298), 298],
    ["before\ud800after", "before�after", 14],
  ])("normalizes %p within the byte limit", (input, expected, bytes) => {
    const normalized = normalizeTextForControl(input);
    expect(normalized).toBe(expected);
    expect(Buffer.byteLength(normalized, "utf8")).toBe(bytes);
    // The string must round-trip through the bytes scrcpy actually receives.
    expect(Buffer.from(normalized, "utf8").toString("utf8")).toBe(normalized);
  });
});

describe("text control packet parity", () => {
  test.each([
    ["", ""],
    ["plain text", "plain text"],
    ["x".repeat(301), "x".repeat(MAX_TEXT_BYTES)],
    [`${"a".repeat(298)}étail`, `${"a".repeat(298)}é`],
    [`${"a".repeat(296)}😀tail`, `${"a".repeat(296)}😀`],
    [`${"a".repeat(298)}😀tail`, "a".repeat(298)],
    ["before\ud800after", "before�after"],
  ])("parsed and packet text match for %p", async (input, expected) => {
    await expectParsedPacketParity(input, expected);
  });

  test("compileGesture normalizes callers that bypass parseGesture", async () => {
    const input = `${"한".repeat(100)}😀extra`;
    const expected = "한".repeat(100);
    const packet = await dispatchText({ type: "text", text: input });

    expect(decodeTextPacket(packet)).toBe(expected);
    expect(packet.readUInt32BE(1)).toBe(MAX_TEXT_BYTES);
  });
});
