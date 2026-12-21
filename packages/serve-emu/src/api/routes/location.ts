import { deleteCurrent, postJson, objectPayload, snapshot, type Route } from "./helpers.ts";
import { parseGeoFix } from "../../location.ts";
import { startRoutePlaybackResponse } from "../../route-playback-api.ts";
import { parseRoutePlaybackRequest } from "../../route-playback.ts";
import { shouldRecordPayload } from "../../session-api.ts";

export function locationRoutes(): Route[] {
  return [
    snapshot("/api/location", ({ generation, serial, lastLocation }) => ({
      generation,
      serial,
      emulator: /^emulator-\d+$/.test(serial),
      location: lastLocation,
    })),
    postJson("/api/location", async (payload, { applyLocation, requestContext }) => {
      const location = await applyLocation(requestContext, parseGeoFix(payload), {
        source: "rest:location",
        record: shouldRecordPayload(payload),
      });
      return Response.json({ ok: true, location });
    }),
    snapshot("/api/route", ({ route }) => route.snapshot()),
    postJson("/api/route", (payload, { requestContext, sessions }, req) => {
      const route = parseRoutePlaybackRequest(payload);
      return startRoutePlaybackResponse(requestContext.route, route, {
        assertCurrent: () => sessions.assertCurrent(requestContext),
        track: (start) => requestContext.trackDrain(start),
        req,
      });
    }, { limit: "MAX_ROUTE_BODY_BYTES" }),
    deleteCurrent("/api/route", ({ route }) => Response.json({ ok: true, route: route.stop() })),
    postJson("/api/route/control", (payload, { requestContext }) => {
      const { action } = objectPayload(payload, "control");
      if (action !== "pause" && action !== "resume" && action !== "stop") {
        throw new Error("action must be pause, resume, or stop");
      }
      return Response.json({ ok: true, route: requestContext.route[action]() });
    }),
  ];
}
