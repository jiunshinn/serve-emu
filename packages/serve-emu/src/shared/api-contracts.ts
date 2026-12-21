import { isRecord, record } from "./validation";
import type { AvdCatalog, AvdProfile, AvdSystemImage, CreateAvdOptions } from "./avd-contracts";
import { FOLD_POSTURES, type FoldPosture, type FoldableState } from "./foldable-contracts";
import { parseGesture, type Gesture } from "./control-contracts";

/** Stable error codes sent by every JSON API failure. */
export const API_ERROR_CODES = [
  "invalid_request",
  "invalid_json",
  "unauthorized",
  "forbidden",
  "not_found",
  "method_not_allowed",
  "conflict",
  "payload_too_large",
  "rate_limited",
  "downstream_failure",
  "service_unavailable",
  "downstream_timeout",
  "internal_error",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export type ApiErrorDetail = {
  code: ApiErrorCode;
  message: string;
  /** Finer-grained, stable reason within `code`, such as `upload-queue-full`. */
  reason?: string;
};

export type ApiFailure = {
  ok: false;
  error: ApiErrorDetail;
};

export type ApiSuccess<T extends object = Record<never, never>> = { ok: true } & T;
export type ApiResult<T extends object = Record<never, never>> = ApiSuccess<T> | ApiFailure;

// Infer response fields directly from the validators. Keep request-only fields
// and optional output fields that are assigned after validation explicit.
export type ApiInfoResponse = ReturnType<typeof parseApiInfoResponse>;
export type SessionStatus = ApiInfoResponse["status"];
export type DeviceSize = ReturnType<typeof parseDeviceSize>;
export type Device = { serial: string; state: string };
export type DeviceGridResponse = ReturnType<typeof parseDeviceGridResponse>;
export type GridDevice = DeviceGridResponse["devices"][number];
export type GridDeviceKind = "physical" | "emulator" | "avd";
export type DeviceListResponse = ReturnType<typeof parseDeviceListResponse>;
export type DeviceSelectionResponse = ReturnType<typeof parseDeviceSelectionResponse>;

export type AvdStartResponse = ApiSuccess<{
  serial: string;
  avd: string;
  /** Present when the started AVD was also selected. */
  generation?: number;
  device?: string;
}>;

export type AvdStopResponse = ApiSuccess<{ serial: string }>;

export type OrientationStatus = ReturnType<typeof parseOrientationStatus>;
export type OrientationMode = Exclude<OrientationStatus["orientation"], "unknown">;
export type OrientationResponse = ApiSuccess<{ orientation: OrientationStatus }>;
export type NightModeResponse = ReturnType<typeof parseNightModeResponse>;
export type NightModeStatus = NightModeResponse["nightMode"];
export type NightMode = Exclude<NightModeStatus["mode"], "unknown">;
export type FoldableResponse = ApiSuccess<{ foldable: FoldableState }>;
export type AvdCatalogResponse = ApiSuccess<AvdCatalog>;
export type AvdCreateResponse = ApiSuccess<{ avd: string }>;
export type FontScaleResponse = ReturnType<typeof parseFontScaleResponse>;
export type FontScaleStatus = FontScaleResponse["fontScale"];
export type NetworkResponse = ReturnType<typeof parseNetworkResponse>;
export type NetworkStatus = NetworkResponse["network"];
export type NetworkRadioStatus = NetworkStatus["wifi"];
export type ForegroundApp = ReturnType<typeof parseForegroundApp>;
export type ForegroundResponse = ApiSuccess<{ app: ForegroundApp }>;

export type AccessibilityNode = ReturnType<typeof parseAccessibilityNode>;
export type AccessibilityBounds = AccessibilityNode["bounds"];
export type AccessibilitySelector = {
  id?: string;
  text?: string;
  textContains?: string;
  contentDescription?: string;
  contentDescriptionContains?: string;
  resourceId?: string;
  resourceIdContains?: string;
  className?: string;
  packageName?: string;
  clickable?: boolean;
  enabled?: boolean;
  index?: number;
};
export type AccessibilitySnapshot = ReturnType<typeof parseAccessibilitySnapshot>;
export type AccessibilityTapResponse = ReturnType<typeof parseAccessibilityTapResponse>;

export type GeoFix = {
  latitude: number;
  longitude: number;
  altitude?: number;
  satellites?: number;
  velocity?: number;
};
export type AppliedGeoFix = GeoFix & { appliedAt: string };
export type LocationResponse = ReturnType<typeof parseLocationResponse>;
export type LocationUpdateResponse = ApiSuccess<{ location: AppliedGeoFix }>;

export type RouteWaypoint = GeoFix;
export type RoutePlaybackRequest = {
  waypoints: RouteWaypoint[];
  speedKph?: number;
  multiplier?: number;
  intervalMs?: number;
  loop?: boolean;
};
export type RoutePlaybackSnapshot = ReturnType<typeof parseRoutePlaybackSnapshot>;
export type RoutePlaybackStatus = RoutePlaybackSnapshot["status"];
export type RouteMutationResponse = ApiSuccess<{ route: RoutePlaybackSnapshot }>;

type SessionEventBase = { id: number; at: string; delayMs: number; source: string };
export type GestureSessionEvent = SessionEventBase & { kind: "gesture"; gesture: Gesture };
export type LocationSessionEvent = SessionEventBase & { kind: "location"; location: GeoFix };
export type PostureSessionEvent = SessionEventBase & { kind: "posture"; posture: FoldPosture };
export type SessionEvent = GestureSessionEvent | LocationSessionEvent | PostureSessionEvent;
/** Full recorder state, returned when replay starts or stops. */
export type SessionSnapshot = ReturnType<typeof parseSessionSnapshot>;
export type SessionReplayStatus = "idle" | "running" | "completed" | "cancelled" | "error";
/** Bounded recorder state without events, used by /health and clear. */
export type SessionSummary = ReturnType<typeof parseSessionSummary>;
/** Pages start with the latest batch. Each batch lists events in chronological order. */
export type SessionPage = ReturnType<typeof parseSessionPage>;
/** Every retained event, oldest first. */
export type SessionExport = ReturnType<typeof parseSessionExport>;
export type SessionMutationResponse = ApiSuccess<{ session: SessionSnapshot }>;
export type SessionClearResponse = ApiSuccess<{ session: SessionSummary }>;

export type AppActionResponse = ApiSuccess<{ output: string }>;
export type FileImportResponse = ReturnType<typeof parseFileImportResponse>;
export type ScreenshotBase64Response = ReturnType<typeof parseScreenshotBase64Response>;

export type LogcatLine = { line: string; at: string };
export type LogcatEventMap = {
  ready: {
    serial: string;
    package: string | null;
    search: string | null;
    batchIntervalMs: number;
  };
  logs: {
    lines: LogcatLine[];
    dropped: number;
    totalDropped: number;
    sourceDropped: number;
  };
  error: { error: string; at: string };
  /** `code`/`signal` when logcat exits; `reason` when the server ends the stream. */
  close: { code: number | null; signal: string | null } | { reason: string };
};

export type FrameStatsSummary = {
  windowFrames: number;
  intervalMs: { p50: number; p95: number; max: number } | null;
  avgKeyFrameBytes: number | null;
  avgDeltaFrameBytes: number | null;
  keyFramesInWindow: number;
};

export type HealthClient = {
  id: number;
  frameMeta: boolean;
  sentFrames: number;
  droppedFrames: number;
  backpressureEvents: number;
  bufferedBytes: number;
  awaitingKeyFrame: boolean;
};

export type DeviceContention = {
  otherScrcpySessions: number;
  checkedAt: string;
};

export type HealthResponse = ReturnType<typeof parseHealthResponse>;

export type EmptyResponse = ApiSuccess;
export type BinaryPngResponse = Uint8Array;

type GestureRequest<T extends Gesture["type"]> =
  Omit<Extract<Gesture, { type: T }>, "type"> & { record?: boolean };

export type TapRequest = GestureRequest<"tap">;
export type SwipeRequest = GestureRequest<"swipe">;
export type TextRequest = GestureRequest<"text">;
export type LocationRequest = GeoFix & { record?: boolean };
export type KeyRequest =
  | { key: "back" | "home" | "recents" | "power"; record?: boolean }
  | GestureRequest<"key">;

export type EndpointContract<Request, Response> = {
  request: Request;
  response: Response;
};

type Get<Response> = { GET: EndpointContract<undefined, Response> };
type Post<Request, Response> = { POST: EndpointContract<Request, Response> };
type GetPost<Request, Response> = Get<Response> & Post<Request, Response>;

/**
 * Compile-time source of truth for JSON API request and response bodies.
 * Errors are added by ApiResponse so endpoint success shapes stay readable.
 */
export type ApiContractMap = {
  "/api": Get<ApiInfoResponse>;
  "/api/devices": Get<DeviceListResponse>;
  "/api/device-grid": Get<DeviceGridResponse>;
  "/api/devices/select": Post<{ serial: string }, DeviceSelectionResponse>;
  "/api/avds/start": Post<{ avd: string; select?: boolean }, AvdStartResponse>;
  "/api/avds/stop": Post<{ serial?: string; avd?: string }, AvdStopResponse>;
  "/api/avds/catalog": Get<AvdCatalogResponse>;
  "/api/avds/create": Post<CreateAvdOptions, AvdCreateResponse>;
  "/api/foldable": GetPost<{ posture: FoldPosture; record?: boolean }, FoldableResponse>;
  "/api/orientation": GetPost<{ orientation: OrientationMode }, OrientationResponse>;
  "/api/night-mode": GetPost<{ mode: NightMode }, NightModeResponse>;
  "/api/font-scale": GetPost<{ scale: number }, FontScaleResponse>;
  "/api/network": GetPost<{ enabled: boolean }, NetworkResponse>;
  "/api/logcat": Get<never>;
  "/api/screenshot": GetPost<undefined, ScreenshotBase64Response | BinaryPngResponse>;
  "/api/foreground": Get<ForegroundResponse>;
  "/api/accessibility": Get<AccessibilitySnapshot>;
  "/api/accessibility/tap": Post<
    { selector: AccessibilitySelector; record?: boolean },
    AccessibilityTapResponse
  >;
  "/api/tap": Post<TapRequest, EmptyResponse>;
  "/api/swipe": Post<SwipeRequest, EmptyResponse>;
  "/api/text": Post<TextRequest, EmptyResponse>;
  "/api/key": Post<KeyRequest, EmptyResponse>;
  "/api/session": Get<SessionPage> & {
    DELETE: EndpointContract<undefined, SessionClearResponse>;
  };
  "/api/session/export": Get<SessionExport>;
  "/api/session/replay": Post<{ multiplier?: number }, SessionMutationResponse>;
  "/api/session/replay/stop": Post<undefined, SessionMutationResponse>;
  "/api/apps/install": Post<FormData, AppActionResponse>;
  "/api/files/import": Post<FormData, FileImportResponse>;
  "/api/apps/launch": Post<{ packageName: string; activity?: string }, AppActionResponse>;
  "/api/apps/clear": Post<{ packageName: string }, AppActionResponse>;
  "/api/apps/force-stop": Post<{ packageName: string }, AppActionResponse>;
  "/api/apps/grant": Post<{ packageName: string; permission: string }, AppActionResponse>;
  "/api/location": Get<LocationResponse> & Post<LocationRequest, LocationUpdateResponse>;
  "/api/route": Get<RoutePlaybackSnapshot> & Post<RoutePlaybackRequest, RouteMutationResponse> & {
    DELETE: EndpointContract<undefined, RouteMutationResponse>;
  };
  "/api/route/control": Post<{ action: "pause" | "resume" | "stop" }, RouteMutationResponse>;
};

export type ApiPath = keyof ApiContractMap;
export type ApiMethod<Path extends ApiPath> = Extract<keyof ApiContractMap[Path], string>;
type ContractAt<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
> = ApiContractMap[Path][Method] extends EndpointContract<infer Request, infer Response>
  ? EndpointContract<Request, Response>
  : never;
export type ApiRequest<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
> = ContractAt<Path, Method>["request"];
export type ApiResponse<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
> = ContractAt<Path, Method>["response"] | ApiFailure;
export type ApiSuccessResponse<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
> = Exclude<ApiResponse<Path, Method>, ApiFailure>;

function fail(message: string): never {
  throw new TypeError(message);
}

function successRecord(value: unknown, name: string): Record<string, unknown> {
  const root = record(value, name);
  if (root.ok !== true) fail(`${name}.ok must be true`);
  return root;
}

function string(value: unknown, name: string): string {
  return typeof value === "string" ? value : fail(`${name} must be a string`);
}

function nullableString(value: unknown, name: string): string | null {
  return value === null ? null : string(value, name);
}

function number(value: unknown, name: string): number {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : fail(`${name} must be a finite number`);
}

function boolean(value: unknown, name: string): boolean {
  return typeof value === "boolean" ? value : fail(`${name} must be a boolean`);
}

function nullableBoolean(value: unknown, name: string): boolean | null {
  return value === null ? null : boolean(value, name);
}

function oneOf<const Values extends readonly string[]>(
  value: unknown,
  values: Values,
  name: string,
): Values[number] {
  return typeof value === "string" && values.includes(value)
    ? (value as Values[number])
    : fail(`${name} is invalid`);
}

/** Parse the stable failure envelope; throws when a server violates the contract. */
export function parseApiFailure(value: unknown): ApiFailure {
  try {
    const root = record(value, "API failure");
    if (root.ok !== false) fail("invalid API failure");
    const error = record(root.error, "API failure error");
    const code = oneOf(error.code, API_ERROR_CODES, "API failure code");
    const message = string(error.message, "API failure message");
    if (!message) fail("API failure message must not be empty");
    const reason = error.reason === undefined ? undefined : string(error.reason, "API failure reason");
    return { ok: false, error: { code, message, ...(reason ? { reason } : {}) } };
  } catch {
    throw new TypeError("invalid API failure");
  }
}

export function isApiFailure(value: unknown): value is ApiFailure {
  try {
    parseApiFailure(value);
    return true;
  } catch {
    return false;
  }
}

export function parseApiResult<T extends object>(
  value: unknown,
  parseSuccess: (value: unknown) => ApiSuccess<T>,
): ApiResult<T> {
  return isRecord(value) && value.ok === false
    ? parseApiFailure(value)
    : parseSuccess(value);
}

function parseDeviceSize(value: unknown, name = "size") {
  const item = record(value, name);
  const width = number(item.width, `${name}.width`);
  const height = number(item.height, `${name}.height`);
  if (width <= 0 || height <= 0) fail(`${name} dimensions must be positive`);
  return { width, height };
}

export function parseApiInfoResponse(value: unknown) {
  const root = record(value, "API info response");
  return {
    serial: string(root.serial, "API info response.serial"),
    device: string(root.device, "API info response.device"),
    codec: string(root.codec, "API info response.codec"),
    size: parseDeviceSize(root.size, "API info response.size"),
    status: oneOf(
      root.status,
      ["streaming", "stopped", "error"] as const,
      "API info response.status",
    ),
    clients: number(root.clients, "API info response.clients"),
  };
}

export function parseDeviceListResponse(value: unknown) {
  const root = successRecord(value, "device list response");
  if (!Array.isArray(root.devices)) fail("device list response.devices must be an array");
  return {
    ok: true as const,
    currentSerial: string(root.currentSerial, "device list response.currentSerial"),
    devices: root.devices.map((value, index) => {
      const item = record(value, `devices[${index}]`);
      return {
        serial: string(item.serial, `devices[${index}].serial`),
        state: string(item.state, `devices[${index}].state`),
        current: boolean(item.current, `devices[${index}].current`),
      };
    }),
  };
}

function generation(value: unknown, name: string): number {
  const parsed = number(value, name);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    fail(`${name} must be a non-negative safe integer`);
  }
  return parsed;
}

export function parseDeviceSelectionResponse(value: unknown) {
  const root = successRecord(value, "selection response");
  return {
    ok: true as const,
    serial: string(root.serial, "selection response.serial"),
    generation: generation(root.generation, "selection response.generation"),
    device: string(root.device, "selection response.device"),
  };
}

export function parseAvdStartResponse(value: unknown): AvdStartResponse {
  const root = successRecord(value, "avd-start response");
  const result: AvdStartResponse = {
    ok: true,
    serial: string(root.serial, "avd-start response.serial"),
    avd: string(root.avd, "avd-start response.avd"),
  };
  if (root.generation !== undefined) {
    result.generation = generation(root.generation, "avd-start response.generation");
  }
  if (root.device !== undefined) result.device = string(root.device, "avd-start response.device");
  return result;
}

export function parseAvdStopResponse(value: unknown): AvdStopResponse {
  const root = successRecord(value, "AVD stop response");
  return { ok: true, serial: string(root.serial, "AVD stop response.serial") };
}

export function parseDeviceGridResponse(value: unknown) {
  const root = successRecord(value, "device grid response");
  const devices = Array.isArray(root.devices)
    ? root.devices.map((value, index) => {
        const item = record(value, `devices[${index}]`);
        return {
          id: string(item.id, `devices[${index}].id`),
          kind: oneOf(
            item.kind,
            ["physical", "emulator", "avd"] as const satisfies readonly GridDeviceKind[],
            `devices[${index}].kind`,
          ),
          serial: nullableString(item.serial, `devices[${index}].serial`),
          avd: nullableString(item.avd, `devices[${index}].avd`),
          name: string(item.name, `devices[${index}].name`),
          state: string(item.state, `devices[${index}].state`),
          current: boolean(item.current, `devices[${index}].current`),
          canSelect: boolean(item.canSelect, `devices[${index}].canSelect`),
          canStart: boolean(item.canStart, `devices[${index}].canStart`),
          canStop: boolean(item.canStop, `devices[${index}].canStop`),
        };
      })
    : fail("device grid response.devices must be an array");
  return {
    ok: true as const,
    currentSerial: string(root.currentSerial, "device grid response.currentSerial"),
    sessionStatus: oneOf(
      root.sessionStatus,
      ["streaming", "stopped", "error"] as const,
      "device grid response.sessionStatus",
    ),
    devices,
  };
}

function parseOrientationStatus(value: unknown) {
  const item = record(value, "orientation");
  const rotation = item.rotation === null ? null : number(item.rotation, "orientation.rotation");
  return {
    mode: oneOf(item.mode, ["free", "lock", "unknown"] as const, "orientation.mode"),
    rotation,
    orientation: oneOf(
      item.orientation,
      ["auto", "portrait", "landscape", "unknown"] as const,
      "orientation.orientation",
    ),
    raw: string(item.raw, "orientation.raw"),
  };
}

export function parseOrientationResponse(value: unknown): OrientationResponse {
  const root = successRecord(value, "orientation response");
  return { ok: true, orientation: parseOrientationStatus(root.orientation) };
}

export function parseNightModeResponse(value: unknown) {
  const root = successRecord(value, "night mode response");
  const status = record(root.nightMode, "nightMode");
  return {
    ok: true as const,
    nightMode: {
      mode: oneOf(status.mode, ["auto", "dark", "light", "unknown"] as const, "nightMode.mode"),
      raw: string(status.raw, "nightMode.raw"),
    },
  };
}

function parseFoldableResponse(value: unknown): FoldableResponse {
  const root = successRecord(value, "foldable response");
  const item = record(root.foldable, "foldable");
  return {
    ok: true,
    foldable: {
      supported: boolean(item.supported, "foldable.supported"),
      posture: oneOf(item.posture, [...FOLD_POSTURES, "unknown"] as const, "foldable.posture"),
      ...(item.reason === undefined ? {} : { reason: string(item.reason, "foldable.reason") }),
    },
  };
}

function parseAvdProfile(value: unknown, index: number): AvdProfile {
  const item = record(value, `profiles[${index}]`);
  return {
    id: string(item.id, `profiles[${index}].id`),
    name: string(item.name, `profiles[${index}].name`),
    manufacturer: string(item.manufacturer, `profiles[${index}].manufacturer`),
    foldable: boolean(item.foldable, `profiles[${index}].foldable`),
  };
}

function parseAvdSystemImage(value: unknown, index: number): AvdSystemImage {
  const item = record(value, `images[${index}]`);
  return {
    id: string(item.id, `images[${index}].id`),
    name: string(item.name, `images[${index}].name`),
    abi: string(item.abi, `images[${index}].abi`),
  };
}

function parseAvdCatalogResponse(value: unknown): AvdCatalogResponse {
  const root = successRecord(value, "avd catalog response");
  if (!Array.isArray(root.profiles)) fail("profiles must be an array");
  if (!Array.isArray(root.images)) fail("images must be an array");
  return {
    ok: true,
    profiles: root.profiles.map(parseAvdProfile),
    images: root.images.map(parseAvdSystemImage),
  };
}

function parseAvdCreateResponse(value: unknown): AvdCreateResponse {
  const root = successRecord(value, "avd create response");
  return { ok: true, avd: string(root.avd, "avd") };
}

export function parseFontScaleResponse(value: unknown) {
  const root = successRecord(value, "font scale response");
  const status = record(root.fontScale, "fontScale");
  return {
    ok: true as const,
    fontScale: {
      scale: number(status.scale, "fontScale.scale"),
      raw: string(status.raw, "fontScale.raw"),
    },
  };
}

export function parseNetworkResponse(value: unknown) {
  const root = successRecord(value, "network response");
  const status = record(root.network, "network");
  const raw = record(status.raw, "network.raw");
  return {
    ok: true as const,
    network: {
      enabled: nullableBoolean(status.enabled, "network.enabled"),
      wifi: oneOf(status.wifi, ["enabled", "disabled", "unknown"] as const, "network.wifi"),
      mobileData: oneOf(
        status.mobileData,
        ["enabled", "disabled", "unknown"] as const,
        "network.mobileData",
      ),
      raw: {
        wifi: string(raw.wifi, "network.raw.wifi"),
        mobileData: string(raw.mobileData, "network.raw.mobileData"),
      },
    },
  };
}

function parseForegroundApp(value: unknown) {
  const item = record(value, "foreground app");
  return {
    packageName: nullableString(item.packageName, "foreground app.packageName"),
    activity: nullableString(item.activity, "foreground app.activity"),
    pid: item.pid === null ? null : number(item.pid, "foreground app.pid"),
    label: nullableString(item.label, "foreground app.label"),
    versionName: nullableString(item.versionName, "foreground app.versionName"),
    versionCode: nullableString(item.versionCode, "foreground app.versionCode"),
    debuggable: nullableBoolean(item.debuggable, "foreground app.debuggable"),
  };
}

export function parseForegroundResponse(value: unknown): ForegroundResponse {
  const root = successRecord(value, "foreground response");
  return { ok: true, app: parseForegroundApp(root.app) };
}

function parseAccessibilityNode(value: unknown, name = "accessibility node") {
  const item = record(value, name);
  const bounds = record(item.bounds, `${name}.bounds`);
  return {
    id: string(item.id, `${name}.id`),
    text: string(item.text, `${name}.text`),
    contentDescription: string(item.contentDescription, `${name}.contentDescription`),
    resourceId: string(item.resourceId, `${name}.resourceId`),
    className: string(item.className, `${name}.className`),
    packageName: string(item.packageName, `${name}.packageName`),
    clickable: boolean(item.clickable, `${name}.clickable`),
    enabled: boolean(item.enabled, `${name}.enabled`),
    bounds: {
      left: number(bounds.left, `${name}.bounds.left`),
      top: number(bounds.top, `${name}.bounds.top`),
      right: number(bounds.right, `${name}.bounds.right`),
      bottom: number(bounds.bottom, `${name}.bounds.bottom`),
    },
  };
}

export function parseAccessibilitySnapshot(value: unknown) {
  const root = successRecord(value, "accessibility snapshot");
  if (!Array.isArray(root.nodes)) fail("accessibility snapshot.nodes must be an array");
  return {
    ok: true as const,
    capturedAt: string(root.capturedAt, "accessibility snapshot.capturedAt"),
    nodes: root.nodes.map((node, index) => parseAccessibilityNode(node, `nodes[${index}]`)),
  };
}

export function parseAccessibilityTapResponse(value: unknown) {
  const root = successRecord(value, "accessibility tap response");
  return {
    ok: true as const,
    node: parseAccessibilityNode(root.node),
    capturedAt: string(root.capturedAt, "accessibility tap response.capturedAt"),
  };
}

function parseGeoFix(value: unknown, name = "location"): GeoFix {
  const item = record(value, name);
  const result: GeoFix = {
    latitude: number(item.latitude, `${name}.latitude`),
    longitude: number(item.longitude, `${name}.longitude`),
  };
  if (item.altitude !== undefined) result.altitude = number(item.altitude, `${name}.altitude`);
  if (item.satellites !== undefined) result.satellites = number(item.satellites, `${name}.satellites`);
  if (item.velocity !== undefined) result.velocity = number(item.velocity, `${name}.velocity`);
  return result;
}

function parseAppliedGeoFix(value: unknown, name = "location"): AppliedGeoFix {
  const item = record(value, name);
  return { ...parseGeoFix(item, name), appliedAt: string(item.appliedAt, `${name}.appliedAt`) };
}

export function parseLocationResponse(value: unknown) {
  const root = record(value, "location response");
  return {
    serial: string(root.serial, "location response.serial"),
    emulator: boolean(root.emulator, "location response.emulator"),
    location: root.location === null ? null : parseAppliedGeoFix(root.location),
  };
}

export function parseLocationUpdateResponse(value: unknown): LocationUpdateResponse {
  const root = successRecord(value, "location update response");
  return { ok: true, location: parseAppliedGeoFix(root.location) };
}

export function parseRoutePlaybackSnapshot(value: unknown) {
  const root = record(value, "route snapshot");
  return {
    status: oneOf(
      root.status,
      ["idle", "running", "paused", "completed", "error", "closed"] as const,
      "route snapshot.status",
    ),
    waypointCount: number(root.waypointCount, "route snapshot.waypointCount"),
    totalMeters: number(root.totalMeters, "route snapshot.totalMeters"),
    progressMeters: number(root.progressMeters, "route snapshot.progressMeters"),
    speedKph: number(root.speedKph, "route snapshot.speedKph"),
    multiplier: number(root.multiplier, "route snapshot.multiplier"),
    intervalMs: number(root.intervalMs, "route snapshot.intervalMs"),
    loop: boolean(root.loop, "route snapshot.loop"),
    startedAt: nullableString(root.startedAt, "route snapshot.startedAt"),
    updatedAt: nullableString(root.updatedAt, "route snapshot.updatedAt"),
    pausedAt: nullableString(root.pausedAt, "route snapshot.pausedAt"),
    completedAt: nullableString(root.completedAt, "route snapshot.completedAt"),
    lastError: nullableString(root.lastError, "route snapshot.lastError"),
    currentLocation:
      root.currentLocation === null
        ? null
        : parseAppliedGeoFix(root.currentLocation, "route snapshot.currentLocation"),
  };
}

export function parseRouteMutationResponse(value: unknown): RouteMutationResponse {
  const root = successRecord(value, "route mutation response");
  return { ok: true, route: parseRoutePlaybackSnapshot(root.route) };
}

function parseSessionEvent(value: unknown, index: number): SessionEvent {
  const item = record(value, `session.events[${index}]`);
  const base = {
    id: number(item.id, `session.events[${index}].id`),
    at: string(item.at, `session.events[${index}].at`),
    delayMs: number(item.delayMs, `session.events[${index}].delayMs`),
    source: string(item.source, `session.events[${index}].source`),
  };
  if (item.kind === "gesture") {
    const gesture = parseGesture(item.gesture);
    return { ...base, kind: "gesture", gesture };
  }
  if (item.kind === "location") {
    return {
      ...base,
      kind: "location",
      location: parseGeoFix(item.location, `session.events[${index}].location`),
    };
  }
  if (item.kind === "posture") {
    return {
      ...base,
      kind: "posture",
      posture: oneOf(item.posture, FOLD_POSTURES, `session.events[${index}].posture`),
    };
  }
  return fail(`session.events[${index}].kind is invalid`);
}

function parseSessionEvents(value: unknown, name: string): SessionEvent[] {
  if (!Array.isArray(value)) fail(`${name} must be an array`);
  return value.map(parseSessionEvent);
}

function nullableNumber(value: unknown, name: string): number | null {
  return value === null ? null : number(value, name);
}

export function parseSessionSnapshot(value: unknown) {
  const root = record(value, "session snapshot");
  return {
    events: parseSessionEvents(root.events, "session snapshot.events"),
    recording: boolean(root.recording, "session snapshot.recording"),
    replaying: boolean(root.replaying, "session snapshot.replaying"),
    replayStatus: oneOf(
      root.replayStatus,
      ["idle", "running", "completed", "cancelled", "error"] as const satisfies readonly SessionReplayStatus[],
      "session snapshot.replayStatus",
    ),
    replayStartedAt: nullableString(root.replayStartedAt, "session snapshot.replayStartedAt"),
    replayCompletedAt: nullableString(root.replayCompletedAt, "session snapshot.replayCompletedAt"),
    replayCancelledAt: nullableString(root.replayCancelledAt, "session snapshot.replayCancelledAt"),
    lastError: nullableString(root.lastError, "session snapshot.lastError"),
  };
}

export function parseSessionSummary(value: unknown, name = "session summary") {
  const root = record(value, name);
  const limits = record(root.limits, `${name}.limits`);
  return {
    eventCount: number(root.eventCount, `${name}.eventCount`),
    retainedBytes: number(root.retainedBytes, `${name}.retainedBytes`),
    limits: {
      maxEvents: number(limits.maxEvents, `${name}.limits.maxEvents`),
      maxBytes: number(limits.maxBytes, `${name}.limits.maxBytes`),
    },
    droppedEvents: number(root.droppedEvents, `${name}.droppedEvents`),
    oldestEventId: nullableNumber(root.oldestEventId, `${name}.oldestEventId`),
    newestEventId: nullableNumber(root.newestEventId, `${name}.newestEventId`),
    oldestEventAt: nullableString(root.oldestEventAt, `${name}.oldestEventAt`),
    newestEventAt: nullableString(root.newestEventAt, `${name}.newestEventAt`),
    recording: boolean(root.recording, `${name}.recording`),
    replaying: boolean(root.replaying, `${name}.replaying`),
    replayStartedAt: nullableString(root.replayStartedAt, `${name}.replayStartedAt`),
    replayCompletedAt: nullableString(root.replayCompletedAt, `${name}.replayCompletedAt`),
    lastError: nullableString(root.lastError, `${name}.lastError`),
  };
}

export function parseSessionPage(value: unknown) {
  const root = record(value, "session page");
  return {
    session: parseSessionSummary(root.session, "session page.session"),
    events: parseSessionEvents(root.events, "session page.events"),
    nextBefore: nullableNumber(root.nextBefore, "session page.nextBefore"),
    hasMore: boolean(root.hasMore, "session page.hasMore"),
  };
}

export function parseSessionExport(value: unknown) {
  const root = record(value, "session export");
  return {
    session: parseSessionSummary(root.session, "session export.session"),
    events: parseSessionEvents(root.events, "session export.events"),
  };
}

export function parseSessionMutationResponse(value: unknown): SessionMutationResponse {
  const root = successRecord(value, "session mutation response");
  return { ok: true, session: parseSessionSnapshot(root.session) };
}

export function parseSessionClearResponse(value: unknown): SessionClearResponse {
  const root = successRecord(value, "session clear response");
  return {
    ok: true,
    session: parseSessionSummary(root.session, "session clear response.session"),
  };
}

export function parseEmptyResponse(value: unknown): EmptyResponse {
  const root = successRecord(value, "empty response");
  return { ok: true };
}

export function parseAppActionResponse(value: unknown): AppActionResponse {
  const root = successRecord(value, "app action response");
  return { ok: true, output: string(root.output, "app action response.output") };
}

export function parseFileImportResponse(value: unknown) {
  const root = successRecord(value, "file import response");
  return {
    ok: true as const,
    output: string(root.output, "file import response.output"),
    path: string(root.path, "file import response.path"),
    kind: oneOf(root.kind, ["image", "video", "file"] as const, "file import response.kind"),
  };
}

export function parseScreenshotBase64Response(value: unknown) {
  const root = successRecord(value, "screenshot response");
  if (root.mimeType !== "image/png") fail("screenshot response.mimeType must be image/png");
  return {
    ok: true as const,
    mimeType: "image/png" as const,
    data: string(root.data, "screenshot response.data"),
  };
}

export function parseLogcatEvent<Event extends keyof LogcatEventMap>(
  event: Event,
  value: unknown,
): LogcatEventMap[Event] {
  const item = record(value, `logcat ${event} event`);
  if (event === "ready") {
    return {
      serial: string(item.serial, "logcat ready event.serial"),
      package: nullableString(item.package, "logcat ready event.package"),
      search: nullableString(item.search, "logcat ready event.search"),
      batchIntervalMs: number(item.batchIntervalMs, "logcat ready event.batchIntervalMs"),
    } as LogcatEventMap[Event];
  }
  if (event === "logs") {
    if (!Array.isArray(item.lines)) fail("logcat logs event.lines must be an array");
    return {
      lines: item.lines.map((entry, index) => {
        const line = record(entry, `logcat logs event.lines[${index}]`);
        return {
          line: string(line.line, `logcat logs event.lines[${index}].line`),
          at: string(line.at, `logcat logs event.lines[${index}].at`),
        };
      }),
      dropped: number(item.dropped, "logcat logs event.dropped"),
      totalDropped: number(item.totalDropped, "logcat logs event.totalDropped"),
      sourceDropped: number(item.sourceDropped, "logcat logs event.sourceDropped"),
    } as LogcatEventMap[Event];
  }
  if (event === "error") {
    return {
      error: string(item.error, "logcat error event.error"),
      at: string(item.at, "logcat error event.at"),
    } as LogcatEventMap[Event];
  }
  if (item.reason !== undefined) {
    return {
      reason: string(item.reason, "logcat close event.reason"),
    } as LogcatEventMap[Event];
  }
  return {
    code: nullableNumber(item.code, "logcat close event.code"),
    signal: nullableString(item.signal, "logcat close event.signal"),
  } as LogcatEventMap[Event];
}

export function parseLogcatEventJson<Event extends keyof LogcatEventMap>(
  event: Event,
  raw: string,
): LogcatEventMap[Event] {
  try {
    return parseLogcatEvent(event, JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new TypeError(`logcat ${event} event must be valid JSON`);
    }
    throw error;
  }
}

function parseScreenshotResponse(value: unknown): ScreenshotBase64Response | BinaryPngResponse {
  return value instanceof Uint8Array ? value : parseScreenshotBase64Response(value);
}

function parseFrameStatsSummary(value: unknown): FrameStatsSummary | null {
  if (value === null) return null;
  const item = record(value, "health response.frameStats");
  const interval = item.intervalMs === null
    ? null
    : record(item.intervalMs, "health response.frameStats.intervalMs");
  return {
    windowFrames: number(item.windowFrames, "health response.frameStats.windowFrames"),
    intervalMs: interval === null
      ? null
      : {
          p50: number(interval.p50, "health response.frameStats.intervalMs.p50"),
          p95: number(interval.p95, "health response.frameStats.intervalMs.p95"),
          max: number(interval.max, "health response.frameStats.intervalMs.max"),
        },
    avgKeyFrameBytes: nullableNumber(item.avgKeyFrameBytes, "health response.frameStats.avgKeyFrameBytes"),
    avgDeltaFrameBytes: nullableNumber(item.avgDeltaFrameBytes, "health response.frameStats.avgDeltaFrameBytes"),
    keyFramesInWindow: number(
      item.keyFramesInWindow,
      "health response.frameStats.keyFramesInWindow",
    ),
  };
}

function parseHealthClient(value: unknown, index: number): HealthClient {
  const name = `health response.clientsDetail[${index}]`;
  const item = record(value, name);
  return {
    id: number(item.id, `${name}.id`),
    frameMeta: boolean(item.frameMeta, `${name}.frameMeta`),
    sentFrames: number(item.sentFrames, `${name}.sentFrames`),
    droppedFrames: number(item.droppedFrames, `${name}.droppedFrames`),
    backpressureEvents: number(item.backpressureEvents, `${name}.backpressureEvents`),
    bufferedBytes: number(item.bufferedBytes, `${name}.bufferedBytes`),
    awaitingKeyFrame: boolean(item.awaitingKeyFrame, `${name}.awaitingKeyFrame`),
  };
}

function parseErrorMeta(value: unknown): Record<string, string | number> | null {
  if (value === null) return null;
  const item = record(value, "health response.lastErrorMeta");
  const result: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(item)) {
    if (typeof entry === "string") result[key] = entry;
    else result[key] = number(entry, `health response.lastErrorMeta.${key}`);
  }
  return result;
}

export function parseHealthResponse(value: unknown) {
  const root = record(value, "health response");
  // Validate the fields consumed by clients plus the nested state contracts.
  const health = {
    ok: boolean(root.ok, "health response.ok"),
    status: oneOf(root.status, ["streaming", "stopped", "error"] as const, "health response.status"),
    serial: string(root.serial, "health response.serial"),
    device: string(root.device, "health response.device"),
    codec: string(root.codec, "health response.codec"),
    size: parseDeviceSize(root.size, "health response.size"),
    clients: number(root.clients, "health response.clients"),
    frames: number(root.frames, "health response.frames"),
    sourceFps: number(root.sourceFps, "health response.sourceFps"),
    frameStats: parseFrameStatsSummary(root.frameStats),
    configPackets: number(root.configPackets, "health response.configPackets"),
    droppedFrames: number(root.droppedFrames, "health response.droppedFrames"),
    backpressureEvents: number(root.backpressureEvents, "health response.backpressureEvents"),
    videoResetRequests: number(root.videoResetRequests, "health response.videoResetRequests"),
    lastVideoResetAt: nullableString(root.lastVideoResetAt, "health response.lastVideoResetAt"),
    lastVideoResetReason: nullableString(root.lastVideoResetReason, "health response.lastVideoResetReason"),
    /** Accepted video resets by reason since the session started. */
    videoResetsByReason: parseCounts(root.videoResetsByReason, "health response.videoResetsByReason"),
    videoResetsLastMinute: number(root.videoResetsLastMinute, "health response.videoResetsLastMinute"),
    /** Other scrcpy sessions on this device. Null until the first probe answers. */
    contention: root.contention === null ? null : parseContention(root.contention),
    location: root.location === null ? null : parseAppliedGeoFix(root.location, "health response.location"),
    route: parseRoutePlaybackSnapshot(root.route),
    session: parseSessionSummary(root.session, "health response.session"),
    clientsDetail: Array.isArray(root.clientsDetail)
      ? root.clientsDetail.map(parseHealthClient)
      : fail("health response.clientsDetail must be an array"),
    startedAt: string(root.startedAt, "health response.startedAt"),
    stoppedAt: nullableString(root.stoppedAt, "health response.stoppedAt"),
    lastFrameAt: nullableString(root.lastFrameAt, "health response.lastFrameAt"),
    lastError: nullableString(root.lastError, "health response.lastError"),
    lastErrorCode: nullableString(root.lastErrorCode, "health response.lastErrorCode"),
    lastErrorMeta: parseErrorMeta(root.lastErrorMeta),
    /** Changes whenever the active scrcpy device session changes. */
    generation: generation(root.generation, "health response.generation"),
  };
  return health;
}

function parseCounts(value: unknown, name: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(record(value, name))) {
    counts[key] = number(count, `${name}.${key}`);
  }
  return counts;
}

function parseContention(value: unknown): DeviceContention {
  const root = record(value, "health response.contention");
  return {
    otherScrcpySessions: number(root.otherScrcpySessions, "health response.contention.otherScrcpySessions"),
    checkedAt: string(root.checkedAt, "health response.contention.checkedAt"),
  };
}

type AnySuccessParser = (value: unknown) => unknown;
type ApiSuccessParserMap = {
  [Path in ApiPath]: {
    [Method in ApiMethod<Path>]: (
      value: unknown,
    ) => ApiSuccessResponse<Path, Method>;
  };
};

const unsupportedStreamingResponse = (): never => fail("streaming responses are not JSON API payloads");

/** Runtime parser table used by both server tests and the typed UI client. */
export const API_SUCCESS_PARSERS = {
  "/api": { GET: parseApiInfoResponse },
  "/api/devices": { GET: parseDeviceListResponse },
  "/api/device-grid": { GET: parseDeviceGridResponse },
  "/api/devices/select": { POST: parseDeviceSelectionResponse },
  "/api/avds/start": { POST: parseAvdStartResponse },
  "/api/avds/stop": { POST: parseAvdStopResponse },
  "/api/avds/catalog": { GET: parseAvdCatalogResponse },
  "/api/avds/create": { POST: parseAvdCreateResponse },
  "/api/foldable": { GET: parseFoldableResponse, POST: parseFoldableResponse },
  "/api/orientation": { GET: parseOrientationResponse, POST: parseOrientationResponse },
  "/api/night-mode": { GET: parseNightModeResponse, POST: parseNightModeResponse },
  "/api/font-scale": { GET: parseFontScaleResponse, POST: parseFontScaleResponse },
  "/api/network": { GET: parseNetworkResponse, POST: parseNetworkResponse },
  "/api/logcat": { GET: unsupportedStreamingResponse },
  "/api/screenshot": { GET: parseScreenshotResponse, POST: parseScreenshotResponse },
  "/api/foreground": { GET: parseForegroundResponse },
  "/api/accessibility": { GET: parseAccessibilitySnapshot },
  "/api/accessibility/tap": { POST: parseAccessibilityTapResponse },
  "/api/tap": { POST: parseEmptyResponse },
  "/api/swipe": { POST: parseEmptyResponse },
  "/api/text": { POST: parseEmptyResponse },
  "/api/key": { POST: parseEmptyResponse },
  "/api/session": { GET: parseSessionPage, DELETE: parseSessionClearResponse },
  "/api/session/export": { GET: parseSessionExport },
  "/api/session/replay": { POST: parseSessionMutationResponse },
  "/api/session/replay/stop": { POST: parseSessionMutationResponse },
  "/api/apps/install": { POST: parseAppActionResponse },
  "/api/files/import": { POST: parseFileImportResponse },
  "/api/apps/launch": { POST: parseAppActionResponse },
  "/api/apps/clear": { POST: parseAppActionResponse },
  "/api/apps/force-stop": { POST: parseAppActionResponse },
  "/api/apps/grant": { POST: parseAppActionResponse },
  "/api/location": { GET: parseLocationResponse, POST: parseLocationUpdateResponse },
  "/api/route": {
    GET: parseRoutePlaybackSnapshot,
    POST: parseRouteMutationResponse,
    DELETE: parseRouteMutationResponse,
  },
  "/api/route/control": { POST: parseRouteMutationResponse },
} satisfies ApiSuccessParserMap;

export function parseApiSuccess<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
>(path: Path, method: Method, value: unknown): ApiSuccessResponse<Path, Method> {
  const methods = API_SUCCESS_PARSERS[path] as Partial<Record<ApiMethod<Path>, AnySuccessParser>>;
  const parser = methods[method];
  if (!parser) fail(`no API parser registered for ${method} ${path}`);
  return parser(value) as ApiSuccessResponse<Path, Method>;
}

export function parseApiResponse<
  Path extends ApiPath,
  Method extends ApiMethod<Path>,
>(path: Path, method: Method, value: unknown): ApiResponse<Path, Method> {
  return isRecord(value) && value.ok === false
    ? parseApiFailure(value)
    : parseApiSuccess(path, method, value);
}
