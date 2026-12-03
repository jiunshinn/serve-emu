import {
  findAccessibilityNode,
  parseAccessibilitySelector,
} from "../../accessibility.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute, ApiRouteHandler } from "../router.ts";
import { deviceGet, jsonHandler, readObject } from "./device-route-helpers.ts";

const MAX_LOGCAT_QUERY_BYTES = 200;

/** GET and POST /api/screenshot: PNG bytes, or base64 JSON with ?format=base64. */
const screenshot: ApiRouteHandler<ApiDependencies> = jsonHandler(
  async (req, deps) => {
    const png = await deps.runForContext(
      deps.requestContext,
      (context, signal) => deps.device.screenshot(context.serial, signal),
      req.signal,
    );
    if (new URL(req.url).searchParams.get("format") === "base64") {
      return Response.json({
        ok: true,
        mimeType: "image/png",
        data: png.toString("base64"),
      });
    }
    return new Response(new Uint8Array(png), {
      headers: { "Content-Type": "image/png" },
    });
  },
);

/** POST /api/accessibility/tap: taps the center of the node a selector matches. */
const accessibilityTap: ApiRouteHandler<ApiDependencies> = jsonHandler(
  async (req, deps) => {
    const context = deps.requestContext;
    const body = await readObject(
      req,
      deps,
      "accessibility tap payload must be an object",
    );
    const selector = parseAccessibilitySelector(body.selector ?? body);
    const snapshot = await deps.readAccessibilitySnapshot(context, 1_000);
    const node = findAccessibilityNode(snapshot.nodes, selector);
    const centerX = (node.bounds.left + node.bounds.right) / 2;
    const centerY = (node.bounds.top + node.bounds.bottom) / 2;
    const width = Math.max(
      ...snapshot.nodes.map((entry) => entry.bounds.right),
      context.screen.width,
    );
    const height = Math.max(
      ...snapshot.nodes.map((entry) => entry.bounds.bottom),
      context.screen.height,
    );
    const x = centerX / width;
    const y = centerY / height;
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      x < 0 ||
      x > 1 ||
      y < 0 ||
      y > 1
    ) {
      throw new Error(
        "matched accessibility node is outside the current stream bounds",
      );
    }
    const accepted = deps.enqueueGesture(
      context,
      { type: "tap", x, y },
      "accessibility:tap",
      shouldRecordPayload(body),
    );
    const result = await accepted.completion;
    return Response.json({
      ok: true,
      status: result.status,
      node,
      capturedAt: snapshot.capturedAt,
    });
  },
);

export function inspectionRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "GET",
      path: "/api/logcat",
      handler: jsonHandler(async (req, deps) => {
        const context = deps.requestContext;
        deps.sessions.assertCurrent(context);
        deps.srv.timeout(req, 0);
        const query = new URL(req.url).searchParams;
        const trim = (value: string) =>
          value.trim().slice(0, MAX_LOGCAT_QUERY_BYTES);
        return context.logcat.subscribe(
          {
            packageName: trim(query.get("package") ?? ""),
            search: trim(query.get("search") ?? "").toLowerCase(),
          },
          req.signal,
        );
      }),
    },
    { method: "GET", path: "/api/screenshot", handler: screenshot },
    { method: "POST", path: "/api/screenshot", handler: screenshot },
    {
      method: "GET",
      path: "/api/foreground",
      handler: deviceGet("app", (device, serial, signal) =>
        device.foregroundApp(serial, signal),
      ),
    },
    {
      method: "GET",
      path: "/api/accessibility",
      handler: jsonHandler(async (_req, deps) =>
        Response.json(
          await deps.readAccessibilitySnapshot(deps.requestContext),
        ),
      ),
    },
    {
      method: "POST",
      path: "/api/accessibility/tap",
      handler: accessibilityTap,
    },
  ];
}
