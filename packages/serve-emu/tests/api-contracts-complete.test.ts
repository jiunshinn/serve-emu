import { describe, expect, test } from "bun:test";
import {
  parseAccessibilitySnapshot,
  parseAccessibilityTapResponse,
  parseApiInfoResponse,
  parseApiSuccess,
  parseAppActionResponse,
  parseAvdStartResponse,
  parseAvdStopResponse,
  parseDeviceListResponse,
  parseDeviceSelectionResponse,
  parseEmptyResponse,
  parseFileImportResponse,
  parseFontScaleResponse,
  parseForegroundResponse,
  parseHealthResponse,
  parseLocationResponse,
  parseLocationUpdateResponse,
  parseLogcatEvent,
  parseLogcatEventJson,
  parseNetworkResponse,
  parseNightModeResponse,
  parseOrientationResponse,
  parseRouteMutationResponse,
  parseRoutePlaybackSnapshot,
  parseScreenshotBase64Response,
  parseSessionClearResponse,
  parseSessionExport,
  parseSessionMutationResponse,
  parseSessionPage,
  parseSessionSnapshot,
  parseSessionSummary,
  type SessionSnapshot,
} from "../src/shared/api-contracts.ts";
import {
  appliedLocation,
  routeSnapshot,
  sessionSummary,
  timestamp,
} from "./api-fixtures.ts";

/** Asserts that a parser accepts `value` and returns it unchanged. */
function expectRoundTrip<T>(parse: (value: unknown) => T, value: unknown): void {
  expect(parse(value)).toEqual(value as T);
}

/** Asserts that running `parse` throws with `message`. */
function expectRejects(parse: () => unknown, message: string): void {
  expect(parse).toThrow(message);
}

const accessibilityNode = {
  id: "node-1",
  text: "Continue",
  contentDescription: "Continue to checkout",
  resourceId: "com.example:id/continue",
  className: "android.widget.Button",
  packageName: "com.example",
  clickable: true,
  enabled: true,
  bounds: { left: 10, top: 20, right: 210, bottom: 80 },
};

const sessionSnapshot: SessionSnapshot = {
  events: [
    {
      id: 1,
      at: timestamp,
      delayMs: 0,
      source: "rest",
      kind: "gesture",
      gesture: { type: "tap", x: 0.25, y: 0.75 },
    },
    {
      id: 2,
      at: timestamp,
      delayMs: 500,
      source: "route",
      kind: "location",
      location: { latitude: 51.5, longitude: -0.12, altitude: 10, satellites: 5, velocity: 1 },
    },
  ],
  recording: true,
  replaying: false,
  replayStatus: "completed",
  replayStartedAt: timestamp,
  replayCompletedAt: null,
  replayCancelledAt: null,
  lastError: null,
};

describe("complete API success contracts", () => {
  test("parses discovery and device mutation payloads", () => {
    expectRoundTrip(parseApiInfoResponse, {
      serial: "emulator-5554",
      device: "Pixel 8",
      codec: "h264",
      size: { width: 1080, height: 1920 },
      status: "streaming",
      clients: 2,
    });
    expectRoundTrip(parseDeviceListResponse, {
      ok: true,
      currentSerial: "emulator-5554",
      devices: [
        { serial: "emulator-5554", state: "device", current: true },
        { serial: "offline-device", state: "offline", current: false },
      ],
    });
    expectRoundTrip(parseDeviceSelectionResponse, {
      ok: true,
      serial: "emulator-5554",
      generation: 2,
      device: "Pixel 8",
    });
    expectRoundTrip(parseAvdStartResponse, {
      ok: true,
      serial: "emulator-5556",
      avd: "Pixel_9",
      device: "Pixel 9",
    });
    expectRoundTrip(parseAvdStartResponse, {
      ok: true,
      serial: "emulator-5556",
      avd: "Pixel_9",
    });
    expectRoundTrip(parseAvdStopResponse, { ok: true, serial: "emulator-5556" });
  });

  test("parses orientation, appearance, and network status payloads", () => {
    expectRoundTrip(parseOrientationResponse, {
      ok: true,
      orientation: { mode: "lock", rotation: 1, orientation: "landscape", raw: "1" },
    });
    expectRoundTrip(parseOrientationResponse, {
      ok: true,
      orientation: { mode: "unknown", rotation: null, orientation: "unknown", raw: "" },
    });
    expectRoundTrip(parseNightModeResponse, {
      ok: true,
      nightMode: { mode: "dark", raw: "yes" },
    });
    expectRoundTrip(parseFontScaleResponse, {
      ok: true,
      fontScale: { scale: 1.15, raw: "1.15" },
    });
    expectRoundTrip(parseNetworkResponse, {
      ok: true,
      network: {
        enabled: null,
        wifi: "enabled",
        mobileData: "unknown",
        raw: { wifi: "1", mobileData: "null" },
      },
    });
  });

  test("parses foreground and accessibility inspection payloads", () => {
    expectRoundTrip(parseForegroundResponse, {
      ok: true,
      app: {
        packageName: "com.example",
        activity: "com.example.MainActivity",
        pid: 1234,
        label: "Example",
        versionName: "1.2.3",
        versionCode: "42",
        debuggable: false,
      },
    });
    expectRoundTrip(parseForegroundResponse, {
      ok: true,
      app: {
        packageName: null,
        activity: null,
        pid: null,
        label: null,
        versionName: null,
        versionCode: null,
        debuggable: null,
      },
    });
    expectRoundTrip(parseAccessibilitySnapshot, {
      ok: true,
      capturedAt: timestamp,
      nodes: [accessibilityNode],
    });
    expectRoundTrip(parseAccessibilityTapResponse, {
      ok: true,
      capturedAt: timestamp,
      node: accessibilityNode,
    });
  });

  test("parses complete location and route payloads", () => {
    expectRoundTrip(parseLocationResponse, {
      serial: "emulator-5554",
      emulator: true,
      location: null,
    });
    expectRoundTrip(parseLocationResponse, {
      serial: "emulator-5554",
      emulator: true,
      location: appliedLocation,
    });
    expectRoundTrip(parseLocationUpdateResponse, {
      ok: true,
      location: appliedLocation,
    });
    expectRoundTrip(parseRoutePlaybackSnapshot, routeSnapshot);
    expectRoundTrip(parseRouteMutationResponse, { ok: true, route: routeSnapshot });
  });

  test("parses both recorded event variants and session mutations", () => {
    expectRoundTrip(parseSessionSnapshot, sessionSnapshot);
    expectRoundTrip(parseSessionMutationResponse, {
      ok: true,
      session: sessionSnapshot,
    });
    expectRoundTrip(parseSessionSummary, sessionSummary);
    expectRoundTrip(parseSessionClearResponse, { ok: true, session: sessionSummary });
    expectRoundTrip(parseSessionPage, {
      session: sessionSummary,
      events: sessionSnapshot.events,
      nextBefore: 1,
      hasMore: true,
    });
    expectRoundTrip(parseSessionExport, {
      session: sessionSummary,
      events: sessionSnapshot.events,
    });
  });

  test("parses simple action, import, screenshot, and logcat payloads", () => {
    expectRoundTrip(parseEmptyResponse, { ok: true });
    expectRoundTrip(parseAppActionResponse, { ok: true, output: "started" });
    expectRoundTrip(parseFileImportResponse, {
      ok: true,
      output: "pushed",
      path: "/sdcard/Download/photo.png",
      kind: "image",
    });
    expectRoundTrip(parseScreenshotBase64Response, {
      ok: true,
      mimeType: "image/png",
      data: "iVBORw==",
    });
    expectRoundTrip(
      (value) => parseLogcatEvent("ready", value),
      { serial: "emulator-5554", package: null, search: null, batchIntervalMs: 100 },
    );
    expectRoundTrip(
      (value) => parseLogcatEvent("logs", value),
      {
        lines: [{ line: "I/Test: hello", at: timestamp }],
        dropped: 0,
        totalDropped: 3,
        sourceDropped: 1,
      },
    );
    expectRoundTrip(
      (value) => parseLogcatEvent("error", value),
      { error: "denied", at: timestamp },
    );
    expectRoundTrip(
      (value) => parseLogcatEvent("close", value),
      { reason: "device session ended" },
    );
    expectRoundTrip(
      (value) => parseLogcatEvent("close", value),
      { code: null, signal: "SIGTERM" },
    );
    expectRoundTrip(
      (value) => parseLogcatEvent("close", value),
      { code: 0, signal: null },
    );
    expectRejects(() => parseLogcatEventJson("logs", "not-json"), "valid JSON");
  });
});

describe("generic and detailed API contracts", () => {
  test("parses health diagnostics including frame stats, clients, and error metadata", () => {
    const health = {
      stream: { capture: "scrcpy" },
      ok: true,
      status: "streaming",
      serial: "emulator-5554",
      device: "Pixel 8",
      codec: "h264",
      size: { width: 1080, height: 1920 },
      clients: 1,
      frames: 120,
      sourceFps: 60,
      frameStats: {
        windowFrames: 60,
        intervalMs: { p50: 16.6, p95: 20.1, max: 25.2 },
        avgKeyFrameBytes: 50_000,
        avgDeltaFrameBytes: 4_000,
        keyFramesInWindow: 2,
      },
      configPackets: 2,
      droppedFrames: 3,
      backpressureEvents: 1,
      videoResetRequests: 1,
      lastVideoResetAt: timestamp,
      lastVideoResetReason: "backpressure",
      videoResetsByReason: { backpressure: 1 },
      videoResetsLastMinute: 1,
      contention: { otherScrcpySessions: 1, checkedAt: "2026-10-10T00:00:00.000Z" },
      location: appliedLocation,
      route: routeSnapshot,
      session: sessionSummary,
      clientsDetail: [
        {
          id: 7,
          frameMeta: true,
          sentFrames: 100,
          droppedFrames: 3,
          backpressureEvents: 1,
          bufferedBytes: 1024,
          awaitingKeyFrame: false,
        },
      ],
      startedAt: timestamp,
      stoppedAt: null,
      lastFrameAt: timestamp,
      lastError: "temporary",
      lastErrorCode: "socket",
      lastErrorMeta: { attempt: 2, phase: "connect" },
      generation: 3,
    };
    expectRoundTrip(parseHealthResponse, health);
  });

  test("supports binary screenshots and rejects streaming JSON through the registry", () => {
    const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47);
    expect(parseApiSuccess("/api/screenshot", "GET", png)).toBe(png);
    expectRejects(
      () => parseApiSuccess("/api/logcat", "GET", {}),
      "streaming responses are not JSON API payloads",
    );
  });
});

describe("API parser rejection boundaries", () => {
  test("rejects invalid primitives, dimensions, discriminants, and nested collections", () => {
    expectRejects(() => parseApiInfoResponse([]), "must be an object");
    expectRejects(
      () =>
        parseApiInfoResponse({
          serial: "a",
          device: "d",
          codec: "h264",
          size: { width: 0, height: 1 },
          status: "streaming",
          clients: 0,
        }),
      "dimensions must be positive",
    );
    expectRejects(() => parseDeviceListResponse({ ok: true, devices: {} }), "must be an array");
    expectRejects(
      () => parseAccessibilitySnapshot({ ok: true, nodes: {} }),
      "must be an array",
    );
    expectRejects(
      () =>
        parseSessionSnapshot({
          ...sessionSnapshot,
          events: [{ ...sessionSnapshot.events[0], kind: "unknown" }],
        }),
      "kind is invalid",
    );
    expectRejects(
      () => parseFileImportResponse({ ok: true, output: "x", path: "/x", kind: "apk" }),
      "kind is invalid",
    );
    expectRejects(
      () => parseScreenshotBase64Response({ ok: true, mimeType: "image/jpeg", data: "x" }),
      "must be image/png",
    );
  });
});
