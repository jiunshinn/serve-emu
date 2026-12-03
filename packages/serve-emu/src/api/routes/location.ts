import { parseGeoFix } from "../../location.ts";
import { startRoutePlaybackResponse } from "../../route-playback-api.ts";
import { parseRoutePlaybackRequest } from "../../route-playback.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";
import { jsonHandler, readObject } from "./device-route-helpers.ts";

const ROUTE_ACTIONS = ["pause", "resume", "stop"] as const;

export function locationRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "GET",
      path: "/api/location",
      handler: async ({ deps }) => {
        const context = deps.requestContext;
        return Response.json({
          generation: context.generation,
          serial: context.serial,
          emulator: /^emulator-\d+$/.test(context.serial),
          location: context.lastLocation,
        });
      },
    },
    {
      method: "POST",
      path: "/api/location",
      handler: jsonHandler(async (req, deps) => {
        const context = deps.requestContext;
        const payload = await deps.readJsonBody(
          req,
          deps.MAX_JSON_BODY_BYTES,
          context,
        );
        const location = await deps.applyLocation(context, parseGeoFix(payload), {
          source: "rest:location",
          record: shouldRecordPayload(payload),
        });
        return Response.json({ ok: true, location });
      }),
    },
    {
      method: "GET",
      path: "/api/route",
      handler: async ({ deps }) =>
        Response.json(deps.requestContext.route.snapshot()),
    },
    {
      method: "POST",
      path: "/api/route",
      handler: jsonHandler(async (req, deps) => {
        const context = deps.requestContext;
        const route = parseRoutePlaybackRequest(
          await deps.readJsonBody(req, deps.MAX_ROUTE_BODY_BYTES, context),
        );
        return startRoutePlaybackResponse(context.route, route, {
          assertCurrent: () => deps.sessions.assertCurrent(context),
          track: (start) => context.trackDrain(start),
          req,
        });
      }),
    },
    {
      method: "DELETE",
      path: "/api/route",
      handler: jsonHandler(async (_req, deps) => {
        const context = deps.requestContext;
        // A stale session is a 409 like the other route mutations, not a 500.
        deps.sessions.assertCurrent(context);
        return Response.json({ ok: true, route: context.route.stop() });
      }),
    },
    {
      method: "POST",
      path: "/api/route/control",
      handler: jsonHandler(async (req, deps) => {
        const body = await readObject(req, deps, "control payload must be an object");
        const action = body.action;
        if (
          typeof action !== "string" ||
          !(ROUTE_ACTIONS as readonly string[]).includes(action)
        ) {
          throw new Error("action must be pause, resume, or stop");
        }
        return Response.json({
          ok: true,
          route: deps.requestContext.route[
            action as (typeof ROUTE_ACTIONS)[number]
          ](),
        });
      }),
    },
  ];
}
