import type { AccessibilitySnapshot } from "../accessibility.ts";
import { AgentSession } from "../agent-session.ts";
import { loadDeviceGrid, type DeviceGridDependencies } from "../device-grid.ts";
import type { DeviceSessionManager } from "../device-session-context.ts";
import type { Gesture, Screen } from "../input.ts";
import type { GeoFix } from "../location.ts";
import { readJsonLimited } from "../request-body.ts";
import type { DeviceGridResponse } from "../shared/api-contracts.ts";
import type { DeviceContext } from "./types.ts";

type ApplyLocationOptions = {
  /** Session-recording source, for example "rest:location". */
  source: string;
  /** Defaults to true; replay applies without recording. */
  record?: boolean;
  /** Defaults to the device session's signal. */
  signal?: AbortSignal;
  /** Throws when the caller may no longer apply; defaults to the session check. */
  ensureCurrent?: () => void;
};

/**
 * Work the API routes and the WebSocket do against one device session. Each
 * checks the session around its work, so a request that outlives a device
 * switch fails with a 409 instead of acting on the new device.
 */
export function createSessionServices(deps: {
  sessions: DeviceSessionManager<DeviceContext>;
  maxJsonBodyBytes: number;
  loadAccessibility: (context: DeviceContext) => Promise<AccessibilitySnapshot>;
  nativeSize?: (serial: string, signal: AbortSignal) => Promise<Screen | null>;
  setLocation: (
    serial: string,
    fix: GeoFix,
    signal: AbortSignal,
  ) => Promise<void>;
  listDevices: DeviceGridDependencies["listAllDevices"];
  listAvds: DeviceGridDependencies["listAvds"];
  listRunningAvds: DeviceGridDependencies["resolveRunningAvds"];
}) {
  const {
    sessions,
    maxJsonBodyBytes,
    loadAccessibility,
    nativeSize,
    setLocation,
    listDevices,
    listAvds,
    listRunningAvds,
  } = deps;

  const gridSources = {
    listAllDevices: () => listDevices(),
    listAvds: () => listAvds(),
    resolveRunningAvds: (devices) => listRunningAvds(devices),
  } satisfies DeviceGridDependencies;

  const deviceGrid = async (
    context: DeviceContext,
  ): Promise<DeviceGridResponse> => {
    // One `adb devices` snapshot per request: running-AVD names resolve from
    // that same list, so the rows cannot disagree with each other.
    const grid = await loadDeviceGrid(context.serial, context.status, gridSources);
    sessions.assertPublished(context);
    return grid;
  };

  const readJsonBody = async (
    req: Request,
    maxBytes = maxJsonBodyBytes,
    context?: DeviceContext,
    requireUsableContext = true,
  ): Promise<unknown> => {
    const value = await readJsonLimited(req, maxBytes);
    if (context) {
      if (requireUsableContext) sessions.assertCurrent(context);
      else sessions.assertPublished(context);
    }
    return value;
  };

  /**
   * Runs device work for one session. The operation gets a signal that aborts
   * when that session ends (a device switch) or the client goes away, so its
   * adb process is killed instead of running to its timeout. Either way the
   * caller sees a 409 for the old session, not the abort error.
   */
  const runForContext = async <T>(
    context: DeviceContext,
    operation: (captured: DeviceContext, signal: AbortSignal) => Promise<T>,
    requestSignal?: AbortSignal,
  ): Promise<T> => {
    sessions.assertCurrent(context);
    const signal = requestSignal
      ? AbortSignal.any([context.signal, requestSignal])
      : context.signal;
    try {
      return await operation(context, signal);
    } finally {
      sessions.assertCurrent(context);
    }
  };

  const runForPublishedContext = async <T>(
    context: DeviceContext,
    operation: (captured: DeviceContext) => Promise<T>,
  ): Promise<T> => {
    sessions.assertPublished(context);
    const result = await operation(context);
    sessions.assertPublished(context);
    return result;
  };

  const readAccessibilitySnapshot = async (
    context: DeviceContext,
    cacheMs = 5_000,
    afterPending = false,
    waiter?: AbortSignal,
  ) => {
    const snapshot = await context.readAccessibilitySnapshot(
      () => loadAccessibility(context),
      context.scrcpy.transport === "apksim" || context.treeReader?.enabled ? 0 : cacheMs,
      afterPending,
      waiter,
    );
    sessions.assertCurrent(context);
    return snapshot;
  };

  const enqueueGesture = (
    context: DeviceContext,
    gesture: Gesture,
    source: string,
    record = true,
  ) => {
    sessions.assertCurrent(context);
    if (context.status !== "streaming") {
      throw new Error(`session is ${context.status}`);
    }
    const accepted = context.inputQueue.enqueue(gesture, { ...context.screen });
    context.invalidateScreen();
    if (record) context.recorder.recordGesture(accepted.gesture, source);
    const input = accepted.gesture;
    if (
      context.scrcpy.transport !== "apksim" &&
      (input.type === "tap" || (input.type === "touch" && input.action === "up"))
    ) {
      return {
        gesture: input,
        completion: accepted.completion.then((result) => {
          if (result.status === "completed") {
            context.invalidateAccessibilitySnapshot();
            context.treeReader?.noteTap();
          }
          return result;
        }),
      };
    }
    return accepted;
  };

  const agents = new WeakMap<DeviceContext, AgentSession>();
  const agent = (context: DeviceContext) => {
    sessions.assertCurrent(context);
    let session = agents.get(context);
    if (!session) {
      session = new AgentSession(
        context,
        (afterPending, signal) => readAccessibilitySnapshot(context, 0, afterPending, signal),
        (gesture, record, source) => enqueueGesture(context, gesture, source, record),
        nativeSize && ((signal) => nativeSize(context.serial, signal)),
      );
      agents.set(context, session);
    }
    return session;
  };

  /** The one place a location is applied, for REST and for session replay. */
  const applyLocation = async (
    context: DeviceContext,
    fix: GeoFix,
    options: ApplyLocationOptions,
  ) => {
    const ensureCurrent =
      options.ensureCurrent ?? (() => sessions.assertCurrent(context));
    ensureCurrent();
    context.route.stop();
    await setLocation(context.serial, fix, options.signal ?? context.signal);
    ensureCurrent();
    context.lastLocation = { ...fix, appliedAt: new Date().toISOString() };
    if (options.record ?? true) {
      context.recorder.recordLocation(fix, options.source);
    }
    return context.lastLocation;
  };

  return {
    agent,
    deviceGrid,
    readJsonBody,
    runForContext,
    runForPublishedContext,
    readAccessibilitySnapshot,
    enqueueGesture,
    applyLocation,
  };
}
