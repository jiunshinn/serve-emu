import { parseGesture, type Gesture } from "../../input.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute, ApiRouteHandler } from "../router.ts";
import { jsonHandler, readObject } from "./device-route-helpers.ts";

/** Enqueues `gesture` and answers with its accepted status. */
async function acceptGesture(
  deps: ApiDependencies,
  gesture: Gesture,
  source: string,
  record: boolean,
): Promise<Response> {
  const result = await deps.enqueueGesture(
    deps.requestContext,
    gesture,
    source,
    record,
  ).completion;
  return Response.json({ ok: true, status: result.status });
}

/** One gesture of the given type from the JSON payload, recorded as `source`. */
function gestureHandler(
  type: Gesture["type"],
  source: string,
): ApiRouteHandler<ApiDependencies> {
  return jsonHandler(async (req, deps) => {
    const payload = await deps.readJsonBody(
      req,
      deps.MAX_JSON_BODY_BYTES,
      deps.requestContext,
    );
    const gesture = parseGesture(
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? { ...payload, type }
        : payload,
    );
    return acceptGesture(deps, gesture, source, shouldRecordPayload(payload));
  });
}

const keyHandler: ApiRouteHandler<ApiDependencies> = jsonHandler(
  async (req, deps) => {
    const body = await readObject(req, deps, "key payload must be an object");
    const { key } = body;
    const gesture =
      key === "back" || key === "home" || key === "recents" || key === "power"
        ? parseGesture({ type: key })
        : parseGesture({ ...body, type: "key" });
    return acceptGesture(deps, gesture, "rest:key", shouldRecordPayload(body));
  },
);

export function inputRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    { method: "POST", path: "/api/tap", handler: gestureHandler("tap", "rest:tap") },
    { method: "POST", path: "/api/swipe", handler: gestureHandler("swipe", "rest:swipe") },
    { method: "POST", path: "/api/text", handler: gestureHandler("text", "rest:text") },
    { method: "POST", path: "/api/key", handler: keyHandler },
  ];
}
