import type {
  HealthResponse,
  RoutePlaybackSnapshot,
  SessionSummary,
} from "../src/shared/api-contracts.ts";

export const timestamp = "2026-07-12T10:00:00.000Z";

export const appliedLocation = {
  latitude: 51.5072,
  longitude: -0.1276,
  altitude: 35,
  satellites: 7,
  velocity: 2.5,
  appliedAt: timestamp,
};

export const routeSnapshot: RoutePlaybackSnapshot = {
  status: "paused",
  waypointCount: 2,
  totalMeters: 125.5,
  progressMeters: 25.5,
  speedKph: 30,
  multiplier: 2,
  intervalMs: 500,
  loop: true,
  startedAt: timestamp,
  updatedAt: timestamp,
  pausedAt: timestamp,
  completedAt: null,
  lastError: null,
  currentLocation: appliedLocation,
};

export const sessionSummary: SessionSummary = {
  eventCount: 2,
  retainedBytes: 512,
  limits: { maxEvents: 2_000, maxBytes: 1_048_576 },
  droppedEvents: 0,
  oldestEventId: 1,
  newestEventId: 2,
  oldestEventAt: timestamp,
  newestEventAt: timestamp,
  recording: true,
  replaying: false,
  replayStartedAt: timestamp,
  replayCompletedAt: null,
  lastError: null,
};

export const healthResponse: HealthResponse = {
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
