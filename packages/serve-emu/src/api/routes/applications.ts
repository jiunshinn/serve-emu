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

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

function appAction(
  path: RoutePath<"POST">,
  action: (
    device: ApiDependencies["device"],
    serial: string,
    signal: AbortSignal,
    body: Record<string, unknown>,
  ) => Promise<unknown>,
): Route {
  return postJson(path, async (payload, { requestContext, device, runForContext }, request) => {
    const body = objectPayload(payload);
    const result = await runForContext(
      requestContext,
      (context, signal) => action(device, context.serial, signal, body),
      request.signal,
    );
    return Response.json(result);
  });
}

export function applicationRoutes(): Route[] {
  return [
    uploadRoute("/api/apps/install", "install"),
    uploadRoute("/api/files/import", "importFile"),
    appAction("/api/apps/launch", (device, serial, signal, { packageName, activity }) =>
      device.launchApp(serial, String(packageName ?? ""), optionalText(activity), signal),
    ),
    appAction("/api/deep-link", (device, serial, signal, { url, packageName }) =>
      device.openDeepLink(serial, String(url ?? ""), optionalText(packageName), signal),
    ),
    appAction("/api/apps/clear", (device, serial, signal, { packageName }) =>
      device.clearAppData(serial, String(packageName ?? ""), signal),
    ),
    appAction("/api/apps/force-stop", (device, serial, signal, { packageName }) =>
      device.forceStopApp(serial, String(packageName ?? ""), signal),
    ),
    appAction("/api/apps/grant", (device, serial, signal, { packageName, permission }) =>
      device.grantPermission(serial, String(packageName ?? ""), String(permission ?? ""), signal),
    ),
  ];
}
