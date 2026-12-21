import { type Route, jsonHandler, postJson } from "./helpers.ts";

/** AVDs belong to the host, independent of the selected device session. */
export function avdRoutes(): Route[] {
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
    postJson("/api/avds/create", async (payload, { avds }) => {
      const { name } = await avds.create(payload);
      return Response.json({ ok: true, avd: name }, { status: 201 });
    }, { session: "host" }),
  ];
}
