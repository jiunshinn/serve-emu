import { replayAbortReason, SessionReplayConflictError, type ReplayHandlers } from "./session-recorder.ts";

type SessionReplayHandlersOpts = ReplayHandlers & {
  generation: number;
  getGeneration: () => number;
};

export function createSessionReplayHandlers(
  opts: SessionReplayHandlersOpts,
): ReplayHandlers {
  const assertCurrent = (signal: AbortSignal) => {
    if (signal.aborted) throw replayAbortReason(signal);
    if (opts.generation !== opts.getGeneration()) {
      throw new SessionReplayConflictError(
        "device session changed during session replay",
      );
    }
  };

  const guard = <T>(apply: (value: T, signal: AbortSignal) => void | Promise<void>) =>
    async (value: T, signal: AbortSignal) => {
      assertCurrent(signal);
      await apply(value, signal);
      assertCurrent(signal);
    };

  return {
    dispatchGesture: guard((gesture, signal) => opts.dispatchGesture(gesture, signal)),
    setLocation: guard((fix, signal) => opts.setLocation(fix, signal)),
    ...(opts.setPosture && { setPosture: guard(opts.setPosture) }),
  };
}
