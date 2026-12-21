import { parseAccessibilitySelector } from "../../accessibility.ts";
import { shouldRecordPayload } from "../../session-api.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRouteHandler } from "../router.ts";
import { getJson, jsonHandler, readObject, type Route } from "./helpers.ts";

const MAX_LOGCAT_QUERY_BYTES = 200;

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
    return new Response(
      new Uint8Array(png.buffer as ArrayBuffer, png.byteOffset, png.byteLength),
      { headers: { "Content-Type": "image/png" } },
    );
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
    return Response.json(
      await deps.agent(context).tapSelector(selector, shouldRecordPayload(body), req.signal),
    );
  },
);

export function inspectionRoutes(): Route[] {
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
    getJson("/api/foreground", async ({ runForContext, requestContext, device }, request) => ({
      ok: true,
      app: await runForContext(
        requestContext,
        (context, signal) => device.foregroundApp(context.serial, signal),
        request.signal,
      ),
    })),
    {
      method: "GET",
      path: "/api/accessibility",
      handler: jsonHandler(async (_req, deps) => {
        const { ok, capturedAt, nodes } = await deps.readAccessibilitySnapshot(deps.requestContext);
        return Response.json({ ok, capturedAt, nodes });
      }),
    },
    {
      method: "POST",
      path: "/api/accessibility/tap",
      handler: accessibilityTap,
    },
  ];
}
