import { useEffect, useRef, useState } from "react";
import { useDeviceSessionSnapshot } from "./device-session-store";
import {
  bindPollVisibility,
  createPollController,
  shouldApplyPollResult,
  type PollControllerOptions,
} from "./polling";

type DevicePollOptions<Result> = Pick<PollControllerOptions<Result, number>, "task" | "onResult" | "onError"> & {
  intervalMs?: number | null;
  enabled?: boolean;
};

/** Pause during device switches and restart on each new device revision. */
export function useDevicePoll<Result>(options: DevicePollOptions<Result>) {
  const session = useDeviceSessionSnapshot();
  const { revision } = session;
  const enabled = !session.transitioning && (options.enabled ?? true);
  const intervalMs = options.intervalMs ?? null;

  // A response can arrive between render and the restart effect. Check the
  // latest revision before calling a panel's current callbacks.
  const current = { options, enabled, revision };
  const latest = useRef(current);
  latest.current = current;
  const [controller] = useState(() => {
    function currentOptions(key: number) {
      const { options, enabled, revision } = latest.current;
      return shouldApplyPollResult(enabled, revision, key) ? options : null;
    }
    return createPollController<Result, number>({
      intervalMs,
      task: (context) => latest.current.options.task(context),
      onResult: (result, context) => currentOptions(context.key)?.onResult(result, context),
      onError: (error, context) => currentOptions(context.key)?.onError?.(error, context),
    });
  });

  useEffect(() => {
    const unbind = typeof document !== "undefined" && bindPollVisibility(controller, document);
    return () => {
      controller.stop();
      if (unbind) unbind();
    };
  }, [controller]);

  useEffect(() => controller.setIntervalMs(intervalMs), [controller, intervalMs]);
  useEffect(() => {
    if (enabled) controller.restart(revision);
    else controller.stop();
  }, [controller, enabled, revision]);

  return { refresh: controller.refresh, session };
}
