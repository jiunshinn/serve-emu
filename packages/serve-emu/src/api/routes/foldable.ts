import { settingRoutes, type Route } from "./helpers.ts";
import { isFoldPosture } from "../../shared/foldable-contracts.ts";

export function foldableRoutes(): Route[] {
  return settingRoutes("/api/foldable", "foldable", ({ posture, record }, { device, sessions }) => {
    if (!isFoldPosture(posture)) {
      throw new Error("posture must be folded, half-open, or unfolded");
    }
    if (record !== undefined && typeof record !== "boolean") {
      throw new Error("record must be a boolean");
    }
    return async (context, signal) => {
      const result = await device.setFoldPosture(context.serial, posture, signal);
      sessions.assertCurrent(context);
      if (record !== false) context.recorder.recordPosture(posture, "rest:foldable");
      return result;
    };
  });
}
