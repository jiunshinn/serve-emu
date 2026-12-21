import { describe, expect, test } from "bun:test";
import { MAX_TEXT_BYTES } from "../src/input.ts";
import {
  DEFAULT_MAX_SESSION_BYTES,
  DEFAULT_MAX_SESSION_EVENTS,
  SessionRecorder,
  type RecordedEvent,
} from "../src/session-recorder.ts";

function arrayBytes(events: RecordedEvent[]): number {
  return Buffer.byteLength(JSON.stringify(events), "utf8");
}

function clock(start = 0, step = 10): () => number {
  let now = start;
  return () => {
    const current = now;
    now += step;
    return current;
  };
}

function recordTaps(recorder: SessionRecorder, count: number): void {
  for (let index = 0; index < count; index++) {
    recorder.recordGesture(
      { type: "tap", x: index / Math.max(1, count), y: 0.5 },
      "test",
    );
  }
}

describe("SessionRecorder retention", () => {
  test("starts with a compact empty summary and configured defaults", () => {
    const recorder = new SessionRecorder();

    expect(recorder.summary()).toEqual({
      eventCount: 0,
      retainedBytes: 2,
      limits: {
        maxEvents: DEFAULT_MAX_SESSION_EVENTS,
        maxBytes: DEFAULT_MAX_SESSION_BYTES,
      },
      droppedEvents: 0,
      oldestEventId: null,
      newestEventId: null,
      oldestEventAt: null,
      newestEventAt: null,
      recording: true,
      replaying: false,
      replayStartedAt: null,
      replayCompletedAt: null,
      lastError: null,
    });
    expect(recorder.export().events).toEqual([]);
  });

  test("evicts by count through ring wrap without losing chronological order", () => {
    const recorder = new SessionRecorder({
      maxEvents: 3,
      maxBytes: 100_000,
      now: clock(0, 10),
    });

    recordTaps(recorder, 8);

    const exported = recorder.export();
    expect(exported.events.map((event) => event.id)).toEqual([6, 7, 8]);
    expect(exported.events.map((event) => event.delayMs)).toEqual([0, 10, 10]);
    expect(exported.session).toMatchObject({
      eventCount: 3,
      droppedEvents: 5,
      oldestEventId: 6,
      newestEventId: 8,
      oldestEventAt: new Date(50).toISOString(),
      newestEventAt: new Date(70).toISOString(),
    });
    expect(exported.session.retainedBytes).toBe(arrayBytes(exported.events));
  });

  test("eviction in a history copy preserves the original delays and byte count", () => {
    const recorder = new SessionRecorder({ maxEvents: 2, now: clock() });
    recordTaps(recorder, 2);
    const original = recorder.export();
    const copy = recorder.copyHistory();

    recordTaps(copy, 1);

    expect(copy.export().events.map((event) => event.delayMs)).toEqual([0, 10]);
    expect(recorder.export()).toEqual(original);
  });

  test("evicts by exact serialized JSON byte size including brackets and commas", () => {
    const inputs = ["one", "two", "three"];
    const probe = new SessionRecorder({
      maxEvents: 10,
      maxBytes: 100_000,
      now: clock(1_000, 25),
    });
    for (const text of inputs) {
      probe.recordGesture({ type: "text", text }, "rest:text");
    }
    const probeEvents = probe.export().events;
    const lastTwoBytes = arrayBytes([
      { ...probeEvents[1]!, delayMs: 0 },
      probeEvents[2]!,
    ]);
    expect(arrayBytes(probeEvents)).toBeGreaterThan(lastTwoBytes);

    const recorder = new SessionRecorder({
      maxEvents: 10,
      maxBytes: lastTwoBytes,
      now: clock(1_000, 25),
    });
    for (const text of inputs) {
      recorder.recordGesture({ type: "text", text }, "rest:text");
    }

    const exported = recorder.export();
    expect(exported.events.map((event) => event.id)).toEqual([2, 3]);
    expect(exported.events.map((event) => event.delayMs)).toEqual([0, 25]);
    expect(exported.session.retainedBytes).toBe(lastTwoBytes);
    expect(exported.session.retainedBytes).toBe(arrayBytes(exported.events));
    expect(exported.session.droppedEvents).toBe(1);
  });

  test("keeps an event that fits the byte limit with a zero initial delay", () => {
    const probe = new SessionRecorder({ now: () => 0 });
    probe.recordGesture({ type: "home" }, "test");
    const maxBytes = probe.summary().retainedBytes;
    const recorder = new SessionRecorder({ maxBytes, now: clock(0, 3_600_000) });

    recorder.recordGesture({ type: "back" }, "x".repeat(maxBytes));
    recorder.recordGesture({ type: "home" }, "test");
    expect(recorder.export().events).toMatchObject([{ id: 2, delayMs: 0 }]);
    recorder.recordGesture({ type: "home" }, "test");

    const exported = recorder.export();
    expect(exported.events).toMatchObject([{ id: 3, delayMs: 0 }]);
    expect(exported.session.retainedBytes).toBe(maxBytes);
    expect(exported.session.retainedBytes).toBe(arrayBytes(exported.events));
  });

  test("rejects an oversized singleton without evicting retained history", () => {
    const probe = new SessionRecorder({ now: () => 100 });
    probe.recordGesture({ type: "home" }, "test");
    const oneEventBytes = probe.summary().retainedBytes;
    const recorder = new SessionRecorder({
      maxEvents: 4,
      maxBytes: oneEventBytes,
      now: clock(100, 10),
    });

    recorder.recordGesture({ type: "home" }, "test");
    recorder.recordGesture({ type: "back" }, "x".repeat(oneEventBytes * 2));

    expect(recorder.export().events.map((event) => event.id)).toEqual([1]);
    expect(recorder.summary()).toMatchObject({
      eventCount: 1,
      retainedBytes: oneEventBytes,
      droppedEvents: 1,
      oldestEventId: 1,
      newestEventId: 1,
    });
  });

  test("clear resets retention diagnostics but keeps IDs monotonic", () => {
    const recorder = new SessionRecorder({
      maxEvents: 1,
      maxBytes: 10_000,
      now: clock(0, 10),
    });
    recordTaps(recorder, 2);
    expect(recorder.summary().droppedEvents).toBe(1);

    expect(recorder.clear()).toMatchObject({
      eventCount: 0,
      retainedBytes: 2,
      droppedEvents: 0,
      oldestEventId: null,
      newestEventId: null,
    });

    recorder.recordGesture({ type: "home" }, "test");
    expect(recorder.export().events.map((event) => event.id)).toEqual([3]);
    expect(recorder.export().events[0]!.delayMs).toBe(0);
  });

  test("defensively normalizes direct text recordings exactly like control input", () => {
    const recorder = new SessionRecorder({ now: () => 0 });
    const raw = `${"😀".repeat(80)}\ud800tail`;
    recorder.recordGesture({ type: "text", text: raw }, "test");

    const event = recorder.export().events[0]!;
    expect(event.kind).toBe("gesture");
    if (event.kind !== "gesture" || event.gesture.type !== "text") {
      throw new Error("expected a text gesture");
    }
    expect(Buffer.byteLength(event.gesture.text, "utf8")).toBeLessThanOrEqual(
      MAX_TEXT_BYTES,
    );
    expect(event.gesture.text).toBe("😀".repeat(75));

    const surrogateRecorder = new SessionRecorder({ now: () => 0 });
    surrogateRecorder.recordGesture(
      { type: "text", text: "before\ud800after" },
      "test",
    );
    const surrogateEvent = surrogateRecorder.export().events[0]!;
    if (
      surrogateEvent.kind !== "gesture" ||
      surrogateEvent.gesture.type !== "text"
    ) {
      throw new Error("expected a text gesture");
    }
    expect(surrogateEvent.gesture.text).toBe("before�after");
  });

  test("bounds 2,000 maximum text events by the default byte ceiling", () => {
    const recorder = new SessionRecorder({ now: clock(0, 1) });
    const rawText = "\0".repeat(MAX_TEXT_BYTES + 50);

    for (let index = 0; index < DEFAULT_MAX_SESSION_EVENTS; index++) {
      recorder.recordGesture({ type: "text", text: rawText }, "ws");
    }

    const exported = recorder.export();
    expect(exported.session.eventCount).toBeLessThan(DEFAULT_MAX_SESSION_EVENTS);
    expect(exported.session.droppedEvents).toBe(
      DEFAULT_MAX_SESSION_EVENTS - exported.session.eventCount,
    );
    expect(exported.session.newestEventId).toBe(DEFAULT_MAX_SESSION_EVENTS);
    expect(exported.session.retainedBytes).toBe(arrayBytes(exported.events));
    expect(exported.session.retainedBytes).toBeLessThanOrEqual(
      DEFAULT_MAX_SESSION_BYTES,
    );
    for (const event of exported.events) {
      if (event.kind !== "gesture" || event.gesture.type !== "text") {
        throw new Error("expected only text gestures");
      }
      expect(Buffer.byteLength(event.gesture.text, "utf8")).toBe(MAX_TEXT_BYTES);
    }
  });

  test("copies input and output values so retained byte accounting cannot drift", () => {
    const recorder = new SessionRecorder({ now: () => 0 });
    const gesture = { type: "tap", x: 0.2, y: 0.4 } as const;
    recorder.recordGesture(gesture, "test");

    const firstExport = recorder.export();
    const first = firstExport.events[0]!;
    if (first.kind !== "gesture" || first.gesture.type !== "tap") {
      throw new Error("expected a tap gesture");
    }
    first.gesture.x = 0.9;

    const secondExport = recorder.export();
    const second = secondExport.events[0]!;
    if (second.kind !== "gesture" || second.gesture.type !== "tap") {
      throw new Error("expected a tap gesture");
    }
    expect(second.gesture.x).toBe(0.2);
    expect(recorder.summary().retainedBytes).toBe(arrayBytes(secondExport.events));
  });
});

describe("SessionRecorder paging", () => {
  test("returns newest pages chronologically with an exclusive before cursor", () => {
    const recorder = new SessionRecorder({
      maxEvents: 5,
      maxBytes: 100_000,
      now: clock(0, 10),
    });
    recordTaps(recorder, 8);

    const latest = recorder.page({ limit: 2 });
    expect(latest.events.map((event) => event.id)).toEqual([7, 8]);
    expect(latest.hasMore).toBe(true);
    expect(latest.nextBefore).toBe(7);

    const middle = recorder.page({ limit: 2, before: latest.nextBefore! });
    expect(middle.events.map((event) => event.id)).toEqual([5, 6]);
    expect(middle.hasMore).toBe(true);
    expect(middle.nextBefore).toBe(5);

    const oldest = recorder.page({ limit: 2, before: middle.nextBefore! });
    expect(oldest.events.map((event) => event.id)).toEqual([4]);
    expect(oldest.hasMore).toBe(false);
    expect(oldest.nextBefore).toBeNull();

    expect(recorder.page({ limit: 10, before: 4 }).events).toEqual([]);
    expect(recorder.page({ limit: 2, before: 100 }).events.map((event) => event.id)).toEqual([
      7,
      8,
    ]);
    expect(recorder.export().events.map((event) => event.id)).toEqual([4, 5, 6, 7, 8]);
  });

  test("a cursor inside a gap still selects older events and preserves the byte count", () => {
    const recorder = new SessionRecorder({ maxBytes: 1024, maxEvents: 3, now: clock() });
    recorder.recordGesture({ type: "home" }, "test");
    recorder.recordLocation({ latitude: 1, longitude: 2 }, "test");
    recorder.recordGesture({ type: "power" }, "x".repeat(1024));
    recorder.recordGesture({ type: "back" }, "test");
    recorder.recordGesture({ type: "text", text: "🌍" }, "test");

    const page = recorder.page({ limit: 1, before: 3 });
    expect(page.events.map((event) => event.id)).toEqual([2]);
    expect(page.hasMore).toBe(false);
    expect(page.nextBefore).toBeNull();
    expect(page.session.droppedEvents).toBe(2);
    expect(page.session.retainedBytes).toBe(arrayBytes(recorder.export().events));
  });

  test("validates page arguments", () => {
    const recorder = new SessionRecorder();
    expect(() => recorder.page({ limit: 0 })).toThrow("limit");
    expect(() => recorder.page({ limit: 1.5 })).toThrow("limit");
    expect(() => recorder.page({ limit: 1, before: 0 })).toThrow("before");
  });
});

describe("SessionRecorder configuration", () => {
  test("rejects invalid limits", () => {
    expect(() => new SessionRecorder({ maxEvents: 0 })).toThrow("maxEvents");
    expect(() => new SessionRecorder({ maxEvents: 1.5 })).toThrow("maxEvents");
    expect(() => new SessionRecorder({ maxBytes: 1 })).toThrow("maxBytes");
  });
});
