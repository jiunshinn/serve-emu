import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute, ApiRouteHandler } from "../router.ts";
import { jsonHandler, readObject } from "./device-route-helpers.ts";

/**
 * Answers a multipart upload: its result as JSON, or the mapped error after
 * releasing whatever of the request body was not read.
 */
async function uploadResponse(
  deps: ApiDependencies,
  req: Request,
  upload: () => Promise<unknown>,
): Promise<Response> {
  try {
    return Response.json(await upload());
  } catch (error) {
    if (req.body && !req.body.locked) {
      await req.body.cancel(error).catch(() => {});
    }
    return deps.errorResponse(error);
  }
}

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** Runs an app action on the current session with the JSON object payload. */
function deviceAction(
  action: (
    device: ApiDependencies["device"],
    serial: string,
    payload: Record<string, unknown>,
    signal: AbortSignal,
  ) => unknown,
): ApiRouteHandler<ApiDependencies> {
  return jsonHandler(async (req, deps) => {
    const payload = await readObject(req, deps, "payload must be an object");
    return Response.json(
      await deps.runForContext(
        deps.requestContext,
        (context, signal) =>
          Promise.resolve(action(deps.device, context.serial, payload, signal)),
        req.signal,
      ),
    );
  });
}

const APP_ACTIONS = [
  [
    "/api/apps/launch",
    (device: ApiDependencies["device"], serial: string, body: Record<string, unknown>, signal: AbortSignal) =>
      device.launchApp(serial, String(body.packageName ?? ""), optionalText(body.activity), signal),
  ],
  [
    "/api/deep-link",
    (device: ApiDependencies["device"], serial: string, body: Record<string, unknown>, signal: AbortSignal) =>
      device.openDeepLink(serial, String(body.url ?? ""), optionalText(body.packageName), signal),
  ],
  [
    "/api/apps/clear",
    (device: ApiDependencies["device"], serial: string, body: Record<string, unknown>, signal: AbortSignal) =>
      device.clearAppData(serial, String(body.packageName ?? ""), signal),
  ],
  [
    "/api/apps/force-stop",
    (device: ApiDependencies["device"], serial: string, body: Record<string, unknown>, signal: AbortSignal) =>
      device.forceStopApp(serial, String(body.packageName ?? ""), signal),
  ],
  [
    "/api/apps/grant",
    (device: ApiDependencies["device"], serial: string, body: Record<string, unknown>, signal: AbortSignal) =>
      device.grantPermission(serial, String(body.packageName ?? ""), String(body.permission ?? ""), signal),
  ],
] as const;

export function applicationRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "POST",
      path: "/api/apps/install",
      handler: ({ request: req, deps }) =>
        uploadResponse(deps, req, () => deps.uploads.install(deps.requestContext, req)),
    },
    {
      method: "POST",
      path: "/api/files/import",
      handler: ({ request: req, deps }) =>
        uploadResponse(deps, req, () => deps.uploads.importFile(deps.requestContext, req)),
    },
    ...APP_ACTIONS.map(([path, action]) => ({
      method: "POST" as const,
      path,
      handler: deviceAction(action),
    })),
  ];
}
