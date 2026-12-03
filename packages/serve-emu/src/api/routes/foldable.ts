import { isFoldPosture } from "../../shared/foldable-contracts.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";
import { deviceGet, jsonHandler, readObject } from "./device-route-helpers.ts";

export function foldableRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "GET",
      path: "/api/foldable",
      handler: deviceGet("foldable", (device, serial, signal) =>
        device.foldable(serial, signal),
      ),
    },
    {
      method: "POST",
      path: "/api/foldable",
      handler: jsonHandler(async (req, deps) => {
        const body = await readObject(req, deps, "foldable payload must be an object");
        const { posture, record } = body;
        if (!isFoldPosture(posture)) {
          throw new Error("posture must be folded, half-open, or unfolded");
        }
        if (record !== undefined && typeof record !== "boolean") {
          throw new Error("record must be a boolean");
        }
        return Response.json({
          ok: true,
          foldable: await deps.runForContext(
            deps.requestContext,
            async (context, signal) => {
              const result = await deps.device.setFoldPosture(
                context.serial,
                posture,
                signal,
              );
              deps.sessions.assertCurrent(context);
              if (record !== false) {
                context.recorder.recordPosture(posture, "rest:foldable");
              }
              return result;
            },
            req.signal,
          ),
        });
      }),
    },
  ];
}
