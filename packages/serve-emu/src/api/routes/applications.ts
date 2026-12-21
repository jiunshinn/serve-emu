import { cancelUnlockedBody } from "../../request-body.ts";
import type { ApiDependencies } from "../dependencies.ts";
import { objectPayload, postJson, type Route, type RoutePath } from "./helpers.ts";

function uploadRoute(path: RoutePath<"POST">, action: "install" | "importFile"): Route {
  return {
    method: "POST",
    path,
    handler: async ({ request, deps }) => {
      try {
        return Response.json(await deps.uploads[action](deps.requestContext, request));
      } catch (err) {
        await cancelUnlockedBody(request.body, err);
        return deps.errorResponse(err);
      }
    },
  };
}

function appAction(
  path: RoutePath<"POST">,
  action: (
    device: ApiDependencies["device"],
    serial: string,
    packageName: string,
    signal: AbortSignal,
    body: Record<string, unknown>,
  ) => Promise<unknown>,
): Route {
  return postJson(path, async (payload, { requestContext, device, runForContext }, request) => {
    const body = objectPayload(payload);
    const result = await runForContext(
      requestContext,
      (_context, signal) =>
        Promise.resolve(action(device, requestContext.serial, String(body.packageName ?? ""), signal, body)),
      request.signal,
    );
    return Response.json(result);
  });
}

export function applicationRoutes(): Route[] {
  return [
    uploadRoute("/api/apps/install", "install"),
    uploadRoute("/api/files/import", "importFile"),
    appAction("/api/apps/launch", (device, serial, pkg, signal, { activity }) =>
      device.launchApp(serial, pkg, typeof activity === "string" && activity.trim() ? activity : undefined, signal),
    ),
    appAction("/api/apps/clear", (device, serial, pkg, signal) =>
      device.clearAppData(serial, pkg, signal),
    ),
    appAction("/api/apps/force-stop", (device, serial, pkg, signal) =>
      device.forceStopApp(serial, pkg, signal),
    ),
    appAction("/api/apps/grant", (device, serial, pkg, signal, body) =>
      device.grantPermission(serial, pkg, String(body.permission ?? ""), signal),
    ),
  ];
}
