import { describe, expect, test } from "bun:test";
import { buildCodecString, scanAU } from "../src/ui/lib/h264.ts";

describe("H.264 access-unit helpers", () => {
  test("builds an AVC codec string from the SPS profile bytes", () => {
    expect(buildCodecString(Uint8Array.of(0x67, 0x64, 0x00, 0x29))).toBe(
      "avc1.640029",
    );
    expect(buildCodecString(Uint8Array.of(0x67, 0x4d, 0x40, 0x1f))).toBe(
      "avc1.4d401f",
    );
  });

  test.each<[string, number[], boolean, number[]]>([
    [
      "SPS and IDR NAL units with mixed Annex-B start codes",
      [0, 0, 0, 1, 0x67, 0x64, 0, 0x29, 0, 0, 1, 0x68, 0xaa, 0, 0, 1, 0x65, 0xbb],
      true,
      [0x67, 0x64, 0, 0x29],
    ],
    [
      "the first SPS of non-IDR access units",
      [9, 0, 0, 1, 0x67, 0x42, 0, 0x1e, 0, 0, 0, 1, 0x67, 0x64, 0, 0x29, 0, 0, 1, 0x41, 1],
      false,
      [0x67, 0x42, 0, 0x1e],
    ],
  ])("detects %s", (_, bytes, isKey, sps) => {
    const result = scanAU(Uint8Array.of(...bytes));
    expect(result.isKey).toBe(isKey);
    expect(Array.from(result.spsBytes!.subarray(0, 4))).toEqual(sps);
  });

  test("returns an empty result for padding, short, and truncated start codes", () => {
    for (const bytes of [
      Uint8Array.of(),
      Uint8Array.of(0, 0),
      Uint8Array.of(1, 2, 3, 4),
      Uint8Array.of(0, 0, 1),
      Uint8Array.of(0, 0, 0, 1),
    ]) {
      expect(scanAU(bytes)).toEqual({ isKey: false, spsBytes: null });
    }
  });
});
