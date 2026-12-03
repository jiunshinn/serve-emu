import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";
import { jsonHandler } from "./device-route-helpers.ts";

/** AVDs belong to the host, independent of the selected device session. */
export function avdRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "GET",
      path: "/api/avds/catalog",
      handler: jsonHandler(
        async (_req, deps) =>
          Response.json({ ok: true, ...(await deps.avds.catalog()) }),
        "internal_error",
      ),
    },
    {
      method: "POST",
      path: "/api/avds/create",
      handler: jsonHandler(async (req, deps) => {
        const payload = await deps.readJsonBody(req, deps.MAX_JSON_BODY_BYTES);
        const { name } = await deps.avds.create(payload);
        return Response.json({ ok: true, avd: name }, { status: 201 });
      }),
    },
  ];
}
