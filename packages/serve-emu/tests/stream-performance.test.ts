import { describe, expect, test } from "bun:test";
import {
  StreamPerformance,
  StreamClockSync,
  admitDuringRecovery,
  type RecoveryAdmission,
} from "../src/ui/lib/stream-performance.ts";

describe("decoder latency budget", () => {
  test("recovers a low-FPS queue by elapsed time, without resetting an idle hardware pipeline", () => {
    const tracker = new StreamPerformance();
    tracker.submitted(0, 0);
    tracker.submitted(66_667, 67);
    expect(tracker.decodeRecovery(2, 250)).toBe("none");
    expect(tracker.decodeRecovery(2, 251)).toBe("soft");
    expect(tracker.decodeRecovery(0, 5000)).toBe("none");
    tracker.decoded(0, 100);
    expect(tracker.pendingMs(300)).toBe(233);
    tracker.decoded(66_667, 200);
    expect(tracker.pendingMs(300)).toBe(0);
  });

  test("only continuous queued work without output triggers the stall timeout", () => {
    const tracker = new StreamPerformance();
    tracker.submitted(1, 0);
    tracker.submitted(2, 1);
    expect(tracker.decodeRecovery(2, 100)).toBe("none");
    tracker.decoded(2, 2_900);
    expect(tracker.decodeRecovery(1, 3_100)).toBe("soft");
    expect(tracker.decodeRecovery(0, 6_100)).toBe("none");
    expect(tracker.decodeRecovery(1, 10_000)).toBe("soft");
    expect(tracker.decodeRecovery(1, 12_999)).toBe("soft");
    expect(tracker.decodeRecovery(1, 13_000)).toBe("hard");
    tracker.reset();
    expect(tracker.decodeRecovery(1, 13_001)).toBe("none");
  });

  test("reports bounded p95 samples and resets them with each statistics interval", () => {
    const tracker = new StreamPerformance();
    for (let i = 1; i <= 100; i++) {
      tracker.submitted(i, 100);
      tracker.decoded(i, 100 + i);
      tracker.presented(100, 100 + i * 2);
    }
    expect(tracker.takeStats()).toEqual({ decodeMsP95: 95, presentMsP95: 190 });
    expect(tracker.takeStats()).toEqual({
      decodeMsP95: null,
      presentMsP95: null,
    });
    tracker.submitted(101, 0);
    tracker.reset();
    tracker.decoded(101, 1000);
    expect(tracker.takeStats().decodeMsP95).toBeNull();
    expect(tracker.pendingMs(1000)).toBe(0);
  });

  test("bounds pending timestamps and sample retention even without decoder output", () => {
    const tracker = new StreamPerformance();
    for (let i = 0; i < 1000; i++) tracker.submitted(i, i);
    expect(tracker.pendingMs(1000)).toBe(256);
    tracker.presented(10, 1);
    tracker.presented(0, Number.NaN);
    for (let i = 0; i < 1000; i++) tracker.presented(0, i);
    expect(tracker.takeStats().presentMsP95).toBe(987);
  });
});

describe("stream clock synchronization", () => {
  test("corrects positive and negative server clock offsets and exposes uncertainty", () => {
    for (const skew of [-60_000, 60_000]) {
      const sync = new StreamClockSync();
      expect(sync.elapsedSinceServer(0, 100)).toBeNull();
      sync.observe(100_000, 100_020, 100_010 + skew);
      expect(sync.estimate(100_020)).toMatchObject({
        offsetMs: skew,
        uncertaintyMs: 10,
      });
      expect(sync.elapsedSinceServer(100_100 + skew, 100_140)).toBe(40);
    }
  });

  test("uses the lowest RTT, expires old samples, and rejects malformed measurements", () => {
    const sync = new StreamClockSync();
    sync.observe(1000, 1020, 3010);
    sync.observe(2000, 2100, 4090);
    expect(sync.estimate(2100)?.offsetMs).toBe(2000);
    expect(sync.elapsedSinceServer(9999, 2100)).toBe(0);
    sync.observe(2, 1, 1);
    sync.observe(0, 9999, 1);
    sync.observe(Number.NaN, 1, 1);
    expect(sync.estimate(61_020)?.uncertaintyMs).toBe(50);
    expect(sync.estimate(62_100)).toBeNull();
    sync.reset();
    expect(sync.estimate(0)).toBeNull();
  });
});

describe("admitDuringRecovery", () => {
  test("a requested keyframe cannot push the decode queue past 48 (#247)", () => {
    const tracker = new StreamPerformance();
    tracker.submitted(1, 0);
    const admit = (size: number) => admitDuringRecovery({
      dropping: true,
      isKey: true,
      decoderReady: true,
      recovery: tracker.decodeRecovery(size, 300),
    });
    expect(admit(47)).toEqual({ action: "decode", endsDrop: true });
    expect(admit(48)).toEqual({ action: "replace" });
    expect(admit(49)).toEqual({ action: "replace" });
  });

  test.each([
    { dropping: true, isKey: true, decoderReady: true, expected: { action: "decode", endsDrop: true } },
    { dropping: true, isKey: false, decoderReady: true, expected: { action: "drop", requestKeyframe: true } },
    { dropping: true, isKey: true, decoderReady: false, expected: { action: "drop", requestKeyframe: true } },
    { dropping: false, isKey: false, decoderReady: false, expected: { action: "drop", requestKeyframe: true } },
    { dropping: false, isKey: true, decoderReady: false, expected: { action: "drop", requestKeyframe: false } },
  ])("admits %o", ({ dropping, isKey, decoderReady, expected }) => {
    expect(
      admitDuringRecovery({ dropping, isKey, decoderReady, recovery: "soft" }),
    ).toEqual(expected);
  });

  test("starts recovery on a backlog and otherwise decodes", () => {
    const base = { dropping: false, isKey: false, decoderReady: true };
    expect(admitDuringRecovery({ ...base, recovery: "soft" })).toEqual({
      action: "recover",
    });
    expect(admitDuringRecovery({ ...base, recovery: "none" })).toEqual({
      action: "decode",
      endsDrop: false,
    });
  });

  test("a slow decoder recovers to the keyframe it requested", () => {
    // Backlog → recovery → deltas dropped (each re-requests) → the requested
    // keyframe arrives while the old backlog has not drained yet.
    const perf = new StreamPerformance();
    perf.submitted(1, 0);
    let dropping = false;
    const sequence = [
      { isKey: false, expected: "recover" },
      { isKey: false, expected: "drop" },
      { isKey: false, expected: "drop" },
      { isKey: true, expected: "decode" },
    ];
    const requests: boolean[] = [];
    for (const step of sequence) {
      const admission = admitDuringRecovery({
        dropping,
        isKey: step.isKey,
        decoderReady: true,
        recovery: perf.decodeRecovery(3, 400),
      });
      expect(admission.action).toBe(step.expected as RecoveryAdmission["action"]);
      if (admission.action === "recover") dropping = true;
      if (admission.action === "drop") requests.push(admission.requestKeyframe);
      if (admission.action === "decode" && admission.endsDrop) dropping = false;
    }
    expect(requests).toEqual([true, true]);
    expect(dropping).toBe(false);
  });
});
