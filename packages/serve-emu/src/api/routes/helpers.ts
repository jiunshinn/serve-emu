import type { ApiErrorFallback } from "../error-mapping.ts";
import type { ApiContractMap, ApiPath } from "../../shared/api-contracts.ts";
import { isRecord } from "../../shared/validate.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute, ApiRouteHandler } from "../router.ts";

/** Use the shared contract to check production paths. The router also supports custom routes. */
export type Route = ApiRoute<ApiDependencies> & { readonly path: ApiPath };
export type RoutePath<Method extends Route["method"]> = {
  [Path in ApiPath]: [Method] extends [keyof ApiContractMap[Path]] ? Path : never;
}[ApiPath];

/** Runs a request handler and maps any thrown error through `errorResponse`. */
export function jsonHandler(
  run: (req: Request, deps: ApiDependencies) => Response | Promise<Response>,
  fallback?: ApiErrorFallback,
): ApiRouteHandler<ApiDependencies> {
  return async ({ request, deps }) => {
    try {
      return await run(request, deps);
    } catch (err) {
      return deps.errorResponse(err, fallback);
    }
  };
}

/** Reads a JSON body and requires it to be an object, else throws `message`. */
export async function readObject(
  req: Request,
  deps: ApiDependencies,
  message: string,
): Promise<Record<string, unknown>> {
  const payload = await deps.readJsonBody(
    req,
    deps.MAX_JSON_BODY_BYTES,
    deps.requestContext,
  );
  if (!isRecord(payload)) throw new Error(message);
  return payload;
}

type Payload = Record<string, unknown>;
type Operation = Parameters<ApiDependencies["runForContext"]>[1];

export function objectPayload(value: unknown, name = ""): Payload {
  if (!isRecord(value)) {
    throw new Error(name ? `${name} payload must be an object` : "payload must be an object");
  }
  return value;
}

/** Validate updates before entering the session. Both methods use its cancellation signal. */
export function settingRoutes(
  path: RoutePath<"GET" | "POST">,
  field: "orientation" | "nightMode" | "fontScale" | "network" | "foldable",
  update: (payload: Payload, deps: ApiDependencies) => Operation,
): Route[] {
  const name = path.slice("/api/".length).replaceAll("-", " ");
  return (["GET", "POST"] as const).map((method) => ({
    method,
    path,
    handler: jsonHandler(async (request, deps) => {
      const { requestContext, runForContext, device } = deps;
      const operation: Operation = method === "POST"
        ? update(await readObject(request, deps, `${name} payload must be an object`), deps)
        : (context, signal) => device[field](context.serial, signal);
      const status = await runForContext(requestContext, operation, request.signal);
      return Response.json({ ok: true, [field]: status });
    }),
  }));
}

/** Selection accepts a stopped session. Host commands do not use a device session. */
export function postJson(
  path: RoutePath<"POST">,
  action: (payload: unknown, deps: ApiDependencies, request: Request) => Response | Promise<Response>,
  { session = "usable", limit = "MAX_JSON_BODY_BYTES" }: {
    session?: "usable" | "published" | "host";
    limit?: "MAX_JSON_BODY_BYTES" | "MAX_ROUTE_BODY_BYTES";
  } = {},
): Route {
  return {
    method: "POST",
    path,
    handler: jsonHandler(async (request, deps) => {
      const payload = session === "host"
        ? await deps.readJsonBody(request, deps[limit])
        : await deps.readJsonBody(request, deps[limit], deps.requestContext, session === "usable");
      return action(payload, deps, request);
    }),
  };
}

export function getJson(
  path: RoutePath<"GET">,
  load: (deps: ApiDependencies, request: Request) => Promise<unknown>,
): Route {
  return {
    method: "GET",
    path,
    handler: jsonHandler(async (request, deps) => Response.json(await load(deps, request))),
  };
}

export function deleteCurrent(
  path: RoutePath<"DELETE">,
  clear: (context: ApiDependencies["requestContext"]) => Response,
): Route {
  return {
    method: "DELETE",
    path,
    handler: jsonHandler((_request, { sessions, requestContext }) => {
      sessions.assertCurrent(requestContext);
      return clear(requestContext);
    }),
  };
}

/** Synchronous reads use the captured session and the router's internal-error fallback. */
export function snapshot(
  path: RoutePath<"GET">,
  read: (context: ApiDependencies["requestContext"]) => unknown,
): Route {
  return {
    method: "GET",
    path,
    handler: async ({ deps }) => Response.json(read(deps.requestContext)),
  };
}
