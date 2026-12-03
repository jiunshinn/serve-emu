import type {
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
