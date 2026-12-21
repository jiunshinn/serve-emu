import type { AvdManager } from "../avd-manager.ts";
import type { CameraImages } from "../camera-images.ts";
import type { DeviceService } from "../device-service.ts";
import type { ApiErrorFallback } from "./error-mapping.ts";
import type { DeviceSessionManager } from "../device-session-context.ts";
import type {
  EmulatorLaunch,
  RunningAvd,
  StartEmulatorOpts,
  HostWebcam,
} from "../emulator.ts";
import type { JsonResponseTracker } from "../json-response.ts";
import type { createSessionServices } from "../server/session-services.ts";
import type { DeviceContext, WsData } from "../server/types.ts";
import type { UploadEndpoints } from "../server/uploads.ts";
import type {
  Device,
  DeviceSelectionResponse,
  StreamQuality,
  StreamQualityResponse,
} from "../shared/api-contracts.ts";

/** Session-bound services consumed by the production HTTP routes. */
export type ApiDependencies = ReturnType<typeof createSessionServices> & {
  requestContext: DeviceContext;
  sessions: DeviceSessionManager<DeviceContext>;
  srv: Bun.Server<WsData>;
  /** Bound to the request, so failures are logged with its method and path. */
  errorResponse: (err: unknown, fallback?: ApiErrorFallback) => Response;
  MAX_JSON_BODY_BYTES: number;
  MAX_ROUTE_BODY_BYTES: number;
  /** Device commands; pass the signal runForContext provides. */
  device: DeviceService;
  listDevices: () => Promise<Device[]>;
  /** Host AVD catalog and creation, independent of the device session. */
  avds: AvdManager;
  switchSession: (serial: string) => Promise<DeviceSelectionResponse>;
  /** Throws when this request's stream is pinned to one device. */
  assertCanSwitch: () => void;
  streamQuality: (context: DeviceContext) => StreamQualityResponse;
  /** Restarts this device's scrcpy with `patch` applied to its quality. */
  setStreamQuality: (
    context: DeviceContext,
    patch: Partial<StreamQuality>,
  ) => Promise<StreamQualityResponse>;
  launchEmulator: (opts: StartEmulatorOpts) => Promise<EmulatorLaunch>;
  validateCameras: (opts: Pick<StartEmulatorOpts, "cameraBack" | "cameraFront">) => void;
  webcams: (signal: AbortSignal) => Promise<HostWebcam[]>;
  cameraImages: (serial: string) => CameraImages | undefined;
  listActiveAvds: () => Promise<RunningAvd[]>;
  killEmulator: (serial: string) => Promise<void>;
  uploads: UploadEndpoints;
  responseMetrics: JsonResponseTracker<
    "health" | "sessionPage" | "sessionExport"
  >;
};
