import type { DeviceService } from "../../device-service.ts";
import type { ApiErrorFallback } from "../error-mapping.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRouteHandler } from "../router.ts";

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
  requireUsableContext = true,
): Promise<Record<string, unknown>> {
  const payload = await deps.readJsonBody(
    req,
    deps.MAX_JSON_BODY_BYTES,
    deps.requestContext,
    requireUsableContext,
  );
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new Error(message);
  }
  return payload as Record<string, unknown>;
}

/** GET a device status/query field on the current session. */
export function deviceGet<const Key extends string>(
  key: Key,
  call: (
    device: DeviceService,
    serial: string,
    signal: AbortSignal,
  ) => Promise<unknown>,
): ApiRouteHandler<ApiDependencies> {
  return jsonHandler(async (req, deps) =>
    Response.json({
      ok: true,
      [key]: await deps.runForContext(
        deps.requestContext,
        (context, signal) => call(deps.device, context.serial, signal),
        req.signal,
      ),
    }),
  );
}

/** POST a device setter with a validated field from the JSON body. */
export function deviceSet<const Key extends string, Value>(
  key: Key,
  label: string,
  validate: (payload: Record<string, unknown>) => Value,
  call: (
    device: DeviceService,
    serial: string,
    value: Value,
    signal: AbortSignal,
  ) => Promise<unknown>,
): ApiRouteHandler<ApiDependencies> {
  return jsonHandler(async (req, deps) => {
    const value = validate(
      await readObject(req, deps, `${label} payload must be an object`),
    );
    return Response.json({
      ok: true,
      [key]: await deps.runForContext(
        deps.requestContext,
        (context, signal) => call(deps.device, context.serial, value, signal),
        req.signal,
      ),
    });
  });
}

/** Reads one of the string `values` from `field`, else throws `message`. */
export function choice<const Value extends string>(
  field: string,
  values: readonly Value[],
  message: string,
): (payload: Record<string, unknown>) => Value {
  return (payload) => {
    const value = payload[field];
    if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
      throw new Error(message);
    }
    return value as Value;
  };
}
