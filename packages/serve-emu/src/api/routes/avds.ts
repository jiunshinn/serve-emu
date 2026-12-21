import { postJson, type Route } from "./helpers.ts";

/** AVDs belong to the host, independent of the selected device session. */
export function avdRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: "/api/avds/catalog",
      handler: async ({ deps }) => {
        try {
          return Response.json({ ok: true, ...(await deps.avds.catalog()) });
        } catch (err) {
          return deps.errorResponse(err, "internal_error");
        }
      },
    },
    postJson("/api/avds/create", async (payload, { avds }) => {
      const { name } = await avds.create(payload);
      return Response.json({ ok: true, avd: name }, { status: 201 });
    }, { session: "host" }),
  ];
}
