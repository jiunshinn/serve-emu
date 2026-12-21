import type { ApiContractMap, ApiPath } from "../../shared/api-contracts.ts";
import { isRecord } from "../../shared/validation.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";

/** Use the shared contract to check production paths. The router also supports custom routes. */
export type Route = ApiRoute<ApiDependencies> & { readonly path: ApiPath };
export type RoutePath<Method extends Route["method"]> = {
  [Path in ApiPath]: [Method] extends [keyof ApiContractMap[Path]] ? Path : never;
}[ApiPath];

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
    handler: async ({ request, deps }) => {
      const { requestContext, runForContext, device } = deps;
      try {
        let operation: Operation;
        if (method === "POST") {
          const body = await deps.readJsonBody(request, deps.MAX_JSON_BODY_BYTES, requestContext);
          operation = update(objectPayload(body, name), deps);
        } else {
          operation = (context, signal) => device[field](context.serial, signal);
        }
        const status = await runForContext(requestContext, operation, request.signal);
        return Response.json({ ok: true, [field]: status });
      } catch (err) {
        return deps.errorResponse(err);
      }
    },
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
    handler: async ({ request, deps }) => {
      const { readJsonBody, requestContext } = deps;
      try {
        const payload = session === "host"
          ? await deps.readJsonBody(request, deps[limit])
          : await readJsonBody(request, deps[limit], requestContext, session === "usable");
        return await action(payload, deps, request);
      } catch (err) {
        return deps.errorResponse(err);
      }
    },
  };
}

export function getJson(
  path: RoutePath<"GET">,
  load: (deps: ApiDependencies, request: Request) => Promise<unknown>,
): Route {
  return {
    method: "GET",
    path,
    handler: async ({ request, deps }) => {
      try {
        return Response.json(await load(deps, request));
      } catch (err) {
        return deps.errorResponse(err);
      }
    },
  };
}

export function deleteCurrent(
  path: RoutePath<"DELETE">,
  clear: (context: ApiDependencies["requestContext"]) => Response,
): Route {
  return {
    method: "DELETE",
    path,
    handler: async ({ deps: { sessions, requestContext, errorResponse } }) => {
      try {
        sessions.assertCurrent(requestContext);
        return clear(requestContext);
      } catch (err) {
        return errorResponse(err);
      }
    },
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
