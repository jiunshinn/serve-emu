import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import type { RoutePlaybackRequest, RoutePlaybackSnapshot } from "../../shared/api-contracts";
import { apiErrorMessage, apiRequest } from "../lib/api-client";
import {
  deviceSessionStore,
  settledSessionKey,
} from "../lib/device-session-store";
import type { LocationPoint } from "../lib/route-map";
import { useRouteFileLoader } from "../lib/use-route-file-loader";
import { useDevicePoll } from "../lib/use-poll";
import { PanelHeading, TextField } from "./panel-fields";

function formatDistance(meters: number): string {
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

export type RoutePlaybackPanelProps = {
  routePoints: LocationPoint[];
  /** How many points the map draws, when simplification drew fewer. */
  drawnPoints: number | null;
  followRoute: boolean;
  onFollowRouteChange: (follow: boolean) => void;
  /** Where Set Location would apply, for recentering when Follow is turned on. */
  draft: LocationPoint;
  /** True while a pointer is down on the map; a poll then does not recenter. */
  mapPointerActiveRef: MutableRefObject<boolean>;
  onRecenter: (location: LocationPoint) => void;
  onRouteLoaded: (points: LocationPoint[]) => void;
  /** The device's position on the route; `recenter` when Follow applies. */
  onRoutePosition: (location: LocationPoint, recenter: boolean) => void;
  onStatus: (text: string) => void;
};

/**
 * Loads a route file and plays it back on the device: start, pause, resume,
 * and stop, with the route's progress polled once a second.
 */
export function RoutePlaybackPanel({
  routePoints,
  drawnPoints,
  followRoute,
  onFollowRouteChange,
  draft,
  mapPointerActiveRef,
  onRecenter,
  onRouteLoaded,
  onRoutePosition,
  onStatus,
}: RoutePlaybackPanelProps) {
  const fileRef = useRef<HTMLInputElement>(null);
  const routeMutationCountRef = useRef(0);
  const [routeStatus, setRouteStatus] = useState<RoutePlaybackSnapshot | null>(null);
  const [speedKph, setSpeedKph] = useState("30");
  const [multiplier, setMultiplier] = useState("1");
  const [loop, setLoop] = useState(false);

  const loader = useRouteFileLoader({
    onStatus,
    onLoaded: (route) => onRouteLoaded(route.points),
  });
  const clearFileInput = () => {
    if (fileRef.current) fileRef.current.value = "";
  };

  const { refresh: refreshRoute, session: deviceSession } = useDevicePoll({
    intervalMs: 1_000,
    // The typed client rejects failures and malformed snapshots.
    task: ({ signal }) => apiRequest("/api/route", { method: "GET", signal }),
    onResult: (route) => {
      // A start/stop in flight owns the route state until it settles.
      if (routeMutationCountRef.current > 0) return;
      setRouteStatus(route);
      if (route.currentLocation) {
        onRoutePosition(
          route.currentLocation,
          followRoute &&
            route.status === "running" &&
            !mapPointerActiveRef.current,
        );
      }
    },
    // Route state is auxiliary to video and input, so a failed poll keeps the
    // last good snapshot and the next tick retries.
  });

  // Route playback belongs to one device session, so its last snapshot (and
  // error line) must not outlive it. Clear it as soon as a switch starts, and
  // when /health settles on a different session without one (a switch made
  // by another tab or the REST API), rather than showing the old device's
  // route until the new session's first poll returns, or for good if that
  // poll fails.
  const sessionKey = settledSessionKey(deviceSession);
  const routeSessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    if (deviceSession.transitioning) {
      routeSessionKeyRef.current = null;
      setRouteStatus(null);
      return;
    }
    if (sessionKey === null) return;
    const previous = routeSessionKeyRef.current;
    routeSessionKeyRef.current = sessionKey;
    if (previous !== null && previous !== sessionKey) {
      setRouteStatus(null);
    }
  }, [deviceSession.transitioning, sessionKey]);

  // Route commands share the same device revision guard. Refresh after
  // every completion to discard any poll that began before the command.
  const controlRoute = async (action: RoutePlaybackRequest | "pause" | "resume" | "stop") => {
    const revision = deviceSessionStore.getSnapshot().revision;
    routeMutationCountRef.current++;
    try {
      const starting = typeof action !== "string";
      if (starting) onStatus("Starting route...");
      const { route } = starting
        ? await apiRequest("/api/route", { method: "POST", body: action })
        : await apiRequest("/api/route/control", { method: "POST", body: { action } });
      if (deviceSessionStore.getSnapshot().revision === revision) setRouteStatus(route);
      onStatus(starting ? "Route running" : action === "stop" ? "Route stopped" : `Route ${route.status}`);
    } catch (err) {
      onStatus(apiErrorMessage(err));
    } finally {
      routeMutationCountRef.current--;
      refreshRoute();
    }
  };

  const progress =
    routeStatus && routeStatus.totalMeters > 0
      ? Math.min(100, Math.round((routeStatus.progressMeters / routeStatus.totalMeters) * 100))
      : 0;

  const startRoute = async () => {
    if (routePoints.length < 1) {
      onStatus("Load a route first");
      return;
    }
    const speed = Number(speedKph);
    const rate = Number(multiplier);
    if (!Number.isFinite(speed) || speed <= 0) {
      onStatus("Speed must be positive");
      return;
    }
    if (!Number.isFinite(rate) || rate <= 0) {
      onStatus("Rate must be positive");
      return;
    }
    return controlRoute({
      waypoints: routePoints,
      speedKph: speed,
      multiplier: rate,
      intervalMs: 1000,
      loop,
    });
  };

  return (
    <section className="route-panel">
      <PanelHeading title="Route">
        {routeStatus?.status ?? "idle"} {progress}%
      </PanelHeading>
      <input
        ref={fileRef}
        type="file"
        accept=".gpx,.geojson,.json,.kml,application/json,application/geo+json"
        onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          if (file) loader.load(file);
          clearFileInput();
        }}
      />
      <button
        disabled={!loader.parsing}
        onClick={() => {
          loader.cancel();
          clearFileInput();
        }}
      >
        Cancel load
      </button>
      <div className="route-meta">
        {routePoints.length} pts
        {drawnPoints !== null && drawnPoints < routePoints.length
          ? ` • ${drawnPoints} drawn`
          : ""}
        {routeStatus ? ` • ${formatDistance(routeStatus.progressMeters)} / ${formatDistance(routeStatus.totalMeters)}` : ""}
      </div>
      {routeStatus?.lastError ? (
        // Its own line, so the panel status (e.g. "Applied …") is not
        // overwritten on every poll while a route error persists.
        <div className="route-error" role="status">
          {routeStatus.lastError}
        </div>
      ) : null}
      <div className="coordinate-grid">
        <TextField label="km/h" inputMode="decimal" value={speedKph} onChange={setSpeedKph} />
        <TextField label="Rate" inputMode="decimal" value={multiplier} onChange={setMultiplier} />
      </div>
      <label className="toggle-row">
        <input
          checked={loop}
          onChange={(e) => setLoop(e.currentTarget.checked)}
          type="checkbox"
        />
        Loop
      </label>
      <label className="toggle-row">
        <input
          checked={followRoute}
          onChange={(e) => {
            const follow = e.currentTarget.checked;
            onFollowRouteChange(follow);
            if (follow) onRecenter(routeStatus?.currentLocation ?? draft);
          }}
          type="checkbox"
        />
        Follow route (panning turns this off)
      </label>
      <div className="route-actions">
        <button onClick={startRoute}>Play</button>
        <button
          onClick={() => {
            void controlRoute(routeStatus?.status === "paused" ? "resume" : "pause");
          }}
        >
          {routeStatus?.status === "paused" ? "Resume" : "Pause"}
        </button>
        <button
          onClick={() => {
            void controlRoute("stop");
          }}
        >
          Stop
        </button>
      </div>
    </section>
  );
}
