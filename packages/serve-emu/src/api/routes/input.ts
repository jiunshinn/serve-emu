import { parseGesture, type Gesture } from "../../input.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import { isRecord } from "../../shared/validation.ts";
import { objectPayload, postJson, type Route } from "./helpers.ts";

function requestGesture(type: Gesture["type"], payload: unknown): Gesture {
  if (type === "key") {
    const { key } = objectPayload(payload, "key");
    if (key === "back" || key === "home" || key === "recents" || key === "power") {
      return parseGesture({ type: key });
    }
  }
  return parseGesture(isRecord(payload) ? { ...payload, type } : payload);
}

export function inputRoutes(): Route[] {
  return (["tap", "swipe", "text", "key"] as const).map((type) =>
    postJson(`/api/${type}`, async (payload, { requestContext, enqueueGesture }) => {
      const accepted = enqueueGesture(
        requestContext,
        requestGesture(type, payload),
        `rest:${type}`,
        shouldRecordPayload(payload),
      );
      const { status } = await accepted.completion;
      return Response.json({ ok: true, status });
    }),
  );
}
