import type { ApiDependencies } from "../dependencies.ts";
import type { ApiRoute } from "../router.ts";
import { agentRoutes } from "./agent.ts";
import { applicationRoutes } from "./applications.ts";
import { cameraRoutes } from "./camera.ts";
import { avdRoutes } from "./avds.ts";
import { foldableRoutes } from "./foldable.ts";
import { deviceRoutes } from "./devices.ts";
import { inputRoutes } from "./input.ts";
import { inspectionRoutes } from "./inspection.ts";
import { locationRoutes } from "./location.ts";
import { sessionRoutes } from "./session.ts";

export function createApiRoutes(): ApiRoute<ApiDependencies>[] {
  return [
    ...agentRoutes(),
    ...avdRoutes(),
    ...cameraRoutes(),
    ...foldableRoutes(),
    ...deviceRoutes(),
    ...inspectionRoutes(),
    ...inputRoutes(),
    ...applicationRoutes(),
    ...locationRoutes(),
    ...sessionRoutes(),
  ];
}
