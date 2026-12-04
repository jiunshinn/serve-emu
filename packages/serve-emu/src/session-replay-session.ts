import type { Gesture } from "./input.ts";
import type { GeoFix } from "./location.ts";
import type { FoldPosture } from "./shared/foldable-contracts.ts";
import {
  abortReason,
  SessionReplayConflictError,
  type ReplayHandlers,
} from "./session-recorder.ts";

type SessionReplayHandlersOpts = {
  generation: number;
  getGeneration: () => number;
  dispatchGesture: (
    gesture: Gesture,
    signal: AbortSignal,
  ) => Promise<void> | void;
  setLocation: (fix: GeoFix, signal: AbortSignal) => Promise<void> | void;
  setPosture?: (posture: FoldPosture, signal: AbortSignal) => Promise<void> | void;
};

export function createSessionReplayHandlers(
  opts: SessionReplayHandlersOpts,
): ReplayHandlers {
  const assertCurrent = (signal: AbortSignal) => {
    if (signal.aborted) throw abortReason(signal);
    if (opts.generation !== opts.getGeneration()) {
      throw new SessionReplayConflictError(
        "device session changed during session replay",
      );
    }
  };

  const guarded = <T>(
    handler: (value: T, signal: AbortSignal) => Promise<void> | void,
  ) => async (value: T, signal: AbortSignal) => {
    assertCurrent(signal);
    await handler(value, signal);
    assertCurrent(signal);
  };
  const setPosture = opts.setPosture;
  return {
    dispatchGesture: guarded(opts.dispatchGesture),
    setLocation: guarded(opts.setLocation),
    ...(setPosture && { setPosture: guarded(setPosture) }),
  };
}
