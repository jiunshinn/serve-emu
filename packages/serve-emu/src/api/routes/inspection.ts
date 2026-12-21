import { getJson, postJson, objectPayload, type Route } from "./helpers.ts";
import {
  findAccessibilityNode,
  parseAccessibilitySelector,
} from "../../accessibility.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import type { ApiDependencies } from "../dependencies.ts";

const MAX_LOGCAT_QUERY_BYTES = 200;

/** GET and POST /api/screenshot: PNG bytes, or base64 JSON with ?format=base64. */
const screenshot: Route["handler"] = async ({
  request: req,
  url,
  deps,
}) => {
  const { runForContext, requestContext, errorResponse, device } = deps;
  try {
    const png = await runForContext(
      requestContext,
      (context, signal) => device.screenshot(context.serial, signal),
      req.signal,
    );
    if (url.searchParams.get("format") === "base64") {
      return Response.json({
        ok: true,
        mimeType: "image/png",
        data: png.toString("base64"),
      });
    }
    return new Response(new Uint8Array(png), {
      headers: { "Content-Type": "image/png" },
    });
  } catch (err) {
    return errorResponse(err);
  }
};

/** POST /api/accessibility/tap: taps the center of the node a selector matches. */
async function accessibilityTap(payload: unknown, deps: ApiDependencies) {
  const { requestContext: context, readAccessibilitySnapshot, enqueueGesture } = deps;
  const body = objectPayload(payload, "accessibility tap");
  const selector = parseAccessibilitySelector(body.selector ?? body);
  const snapshot = await readAccessibilitySnapshot(context, 1_000);
  const node = findAccessibilityNode(snapshot.nodes, selector);
  const centerX = (node.bounds.left + node.bounds.right) / 2;
  const centerY = (node.bounds.top + node.bounds.bottom) / 2;
  let { width, height } = context.screen;
  for (const { bounds } of snapshot.nodes) {
    width = Math.max(width, bounds.right);
    height = Math.max(height, bounds.bottom);
  }
  const x = centerX / width;
  const y = centerY / height;
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
    throw new Error("matched accessibility node is outside the current stream bounds");
  }
  const accepted = enqueueGesture(
    context,
    { type: "tap", x, y },
    "accessibility:tap",
    shouldRecordPayload(payload),
  );
  const { status } = await accepted.completion;
  return Response.json({ ok: true, status, node, capturedAt: snapshot.capturedAt });
}

export function inspectionRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: "/api/logcat",
      handler: async ({ request: req, url, deps }) => {
        const { sessions, requestContext, srv, errorResponse } = deps;
        try {
          sessions.assertCurrent(requestContext);
          srv.timeout(req, 0);
          const packageName = (url.searchParams.get("package") ?? "")
            .trim()
            .slice(0, MAX_LOGCAT_QUERY_BYTES);
          const search = (url.searchParams.get("search") ?? "")
            .trim()
            .slice(0, MAX_LOGCAT_QUERY_BYTES)
            .toLowerCase();
          return requestContext.logcat.subscribe(
            { packageName, search },
            req.signal,
          );
        } catch (err) {
          return errorResponse(err);
        }
      },
    },
    { method: "GET", path: "/api/screenshot", handler: screenshot },
    { method: "POST", path: "/api/screenshot", handler: screenshot },
    getJson("/api/foreground", async ({ runForContext, requestContext, device }, request) => ({
      ok: true,
      app: await runForContext(
        requestContext,
        (context, signal) => device.foregroundApp(context.serial, signal),
        request.signal,
      ),
    })),
    getJson("/api/accessibility", ({ readAccessibilitySnapshot, requestContext }) =>
      readAccessibilitySnapshot(requestContext),
    ),
    postJson("/api/accessibility/tap", accessibilityTap),
  ];
}
