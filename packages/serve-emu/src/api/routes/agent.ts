import { actionRequest, parseWait } from "../../agent-input.ts";
import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";
import { jsonHandler, readObject } from "./device-route-helpers.ts";

function json(result: unknown): Response {
  return Response.json(result, { headers: { "Cache-Control": "no-store" } });
}

export function agentRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    {
      method: "GET", path: "/api/agent/observe",
      handler: jsonHandler(async (req, deps) =>
        json(await deps.agent(deps.requestContext).observe(req.signal)), "internal_error"),
    },
    {
      method: "POST", path: "/api/agent/act",
      handler: jsonHandler(async (req, deps) => {
        const body = await readObject(req, deps, "Agent action must be an object");
        const request = actionRequest(body);
        return json(await deps.agent(deps.requestContext).act(request, req.signal));
      }),
    },
    {
      method: "POST", path: "/api/agent/wait",
      handler: jsonHandler(async (req, deps) => {
        const body = await readObject(req, deps, "Agent wait must be an object");
        return json(await deps.agent(deps.requestContext).wait(parseWait(body), req.signal));
      }),
    },
  ];
}
