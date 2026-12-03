import type { AvdCatalog, AvdProfile, AvdSystemImage } from "./avd-contracts";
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

export type SessionStatus = "streaming" | "stopped" | "error";
export type DeviceSize = { width: number; height: number };
export type Device = { serial: string; state: string };

export type GridDeviceKind = "physical" | "emulator" | "avd";
export type GridDevice = {
  id: string;
  kind: GridDeviceKind;
  serial: string | null;
  avd: string | null;
  name: string;
  state: string;
  current: boolean;
  canSelect: boolean;
  canStart: boolean;
  canStop: boolean;
};

export type DeviceGridResponse = ApiSuccess<{
  currentSerial: string;
  sessionStatus: SessionStatus;
  devices: GridDevice[];
}>;

export type DeviceListResponse = ApiSuccess<{
  currentSerial: string;
  devices: Array<Device & { current: boolean }>;
}>;

export type DeviceSelectionResponse = ApiSuccess<{
  serial: string;
  generation: number;
  device: string;
}>;

/** scrcpy encoder settings for one device's stream. */
export type StreamQuality = {
  /** Longest screen edge in pixels; 0 keeps the native size. */
  maxSize: number;
  maxFps: number;
  bitRate: number;
};

export type StreamQualityResponse = ApiSuccess<{
  serial: string;
  generation: number;
  quality: StreamQuality;
}>;

export type AvdStartResponse = ApiSuccess<{
  serial: string;
  avd: string;
  /** Present when the started AVD was also selected. */
  generation?: number;
  device?: string;
}>;

export type AvdStopResponse = ApiSuccess<{ serial: string }>;
export type WebcamsResponse = ApiSuccess<{ webcams: { name: string; device: string }[] }>;
export type CameraResponse = ApiSuccess<{ back: string | null; front: string | null }>;
export type CameraImageResponse = ApiSuccess<{ camera: "back" | "front"; width: number; height: number; bytes: number; restartedApp?: string }>;

export type OrientationMode = "auto" | "portrait" | "landscape";
export type OrientationStatus = {
  mode: "free" | "lock" | "unknown";
  rotation: number | null;
  orientation: OrientationMode | "unknown";
  raw: string;
};
export type OrientationResponse = ApiSuccess<{ orientation: OrientationStatus }>;

export type NightMode = "auto" | "dark" | "light";
export type NightModeStatus = { mode: NightMode | "unknown"; raw: string };
export type NightModeResponse = ApiSuccess<{ nightMode: NightModeStatus }>;

export type FoldableResponse = ApiSuccess<{ foldable: FoldableState }>;
export type AvdCatalogResponse = ApiSuccess<AvdCatalog>;
export type AvdCreateResponse = ApiSuccess<{ avd: string }>;

export type FontScaleStatus = { scale: number; raw: string };
export type FontScaleResponse = ApiSuccess<{ fontScale: FontScaleStatus }>;

export type NetworkRadioStatus = "enabled" | "disabled" | "unknown";
export type NetworkStatus = {
  enabled: boolean | null;
  wifi: NetworkRadioStatus;
  mobileData: NetworkRadioStatus;
  raw: { wifi: string; mobileData: string };
};
export type NetworkResponse = ApiSuccess<{ network: NetworkStatus }>;

export type ForegroundApp = {
  packageName: string | null;
  activity: string | null;
  pid: number | null;
  label: string | null;
  versionName: string | null;
  versionCode: string | null;
  debuggable: boolean | null;
};
export type ForegroundResponse = ApiSuccess<{ app: ForegroundApp }>;

export type AccessibilityBounds = { left: number; top: number; right: number; bottom: number };
export type AccessibilityNode = {
  id: string;
  text: string;
  contentDescription: string;
  resourceId: string;
  className: string;
  packageName: string;
  clickable: boolean;
  enabled: boolean;
  bounds: AccessibilityBounds;
};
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
export type AccessibilitySnapshot = ApiSuccess<{
  capturedAt: string;
  nodes: AccessibilityNode[];
}>;
export type AccessibilityTapResponse = ApiSuccess<{
  node: AccessibilityNode;
  capturedAt: string;
}>;

export type GeoFix = {
  latitude: number;
  longitude: number;
  altitude?: number;
  satellites?: number;
  velocity?: number;
};
export type AppliedGeoFix = GeoFix & { appliedAt: string };
export type LocationResponse = {
  serial: string;
  emulator: boolean;
  location: AppliedGeoFix | null;
};
export type LocationUpdateResponse = ApiSuccess<{ location: AppliedGeoFix }>;

export type RouteWaypoint = GeoFix;
export type RoutePlaybackRequest = {
  waypoints: RouteWaypoint[];
  speedKph?: number;
  multiplier?: number;
  intervalMs?: number;
  loop?: boolean;
};
export type RoutePlaybackStatus =
  | "idle"
  | "running"
  | "paused"
  | "completed"
  | "error"
  | "closed";
export type RoutePlaybackSnapshot = {
  status: RoutePlaybackStatus;
  waypointCount: number;
  totalMeters: number;
  progressMeters: number;
  speedKph: number;
  multiplier: number;
  intervalMs: number;
  loop: boolean;
  startedAt: string | null;
  updatedAt: string | null;
  pausedAt: string | null;
  completedAt: string | null;
  lastError: string | null;
  currentLocation: AppliedGeoFix | null;
};
export type RouteMutationResponse = ApiSuccess<{ route: RoutePlaybackSnapshot }>;

export type GestureSessionEvent = {
  id: number;
  at: string;
  delayMs: number;
  source: string;
  kind: "gesture";
  gesture: Gesture;
};
export type LocationSessionEvent = {
  id: number;
  at: string;
  delayMs: number;
  source: string;
  kind: "location";
  location: GeoFix;
};
export type PostureSessionEvent = {
  id: number;
  at: string;
  delayMs: number;
  source: string;
  kind: "posture";
  posture: FoldPosture;
};
export type SessionEvent =
  | GestureSessionEvent
  | LocationSessionEvent
  | PostureSessionEvent;
export type SessionReplayStatus =
  | "idle"
  | "running"
  | "completed"
  | "cancelled"
  | "error";
/** Full recorder state, returned when replay starts or stops. */
export type SessionSnapshot = {
  events: SessionEvent[];
  recording: boolean;
  replaying: boolean;
  replayStatus: SessionReplayStatus;
  replayStartedAt: string | null;
  replayCompletedAt: string | null;
  replayCancelledAt: string | null;
  lastError: string | null;
};
/** Bounded recorder state without events, used by /health and clear. */
export type SessionSummary = {
  eventCount: number;
  retainedBytes: number;
  limits: { maxEvents: number; maxBytes: number };
  droppedEvents: number;
  oldestEventId: number | null;
  newestEventId: number | null;
  oldestEventAt: string | null;
  newestEventAt: string | null;
  recording: boolean;
  replaying: boolean;
  replayStartedAt: string | null;
  replayCompletedAt: string | null;
  lastError: string | null;
};
/** `GET /api/session`: newest-first pages of retained events. */
export type SessionPage = {
  session: SessionSummary;
  events: SessionEvent[];
  nextBefore: number | null;
  hasMore: boolean;
};
/** `GET /api/session/export`: every retained event, oldest first. */
export type SessionExport = {
  session: SessionSummary;
  events: SessionEvent[];
};
export type SessionMutationResponse = ApiSuccess<{ session: SessionSnapshot }>;
export type SessionClearResponse = ApiSuccess<{ session: SessionSummary }>;

export type AppActionResponse = ApiSuccess<{ output: string }>;
export type FileImportResponse = ApiSuccess<{
  output: string;
  path: string;
  kind: "image" | "video" | "file";
}>;

export type ScreenshotBase64Response = ApiSuccess<{
  mimeType: "image/png";
  data: string;
}>;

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

export type HealthResponse = {
  stream: { capture: "host" | "scrcpy" };
  hostCaptureFallbackReason?: string;
  ok: boolean;
  status: SessionStatus;
  /** The selected device's scrcpy transport is being reopened. */
  recovering?: boolean;
  serial: string;
  device: string;
  codec: string;
  size: DeviceSize;
  clients: number;
  frames: number;
  sourceFps: number;
  frameStats: FrameStatsSummary | null;
  configPackets: number;
  droppedFrames: number;
  backpressureEvents: number;
  videoResetRequests: number;
  lastVideoResetAt: string | null;
  lastVideoResetReason: string | null;
  /** Accepted video resets by reason, since the session started. */
  videoResetsByReason: Record<string, number>;
  videoResetsLastMinute: number;
  /** Other scrcpy sessions on the device; null until the first probe answers. */
  contention: DeviceContention | null;
  location: AppliedGeoFix | null;
  route: RoutePlaybackSnapshot;
  session: SessionSummary;
  clientsDetail: HealthClient[];
  startedAt: string;
  stoppedAt: string | null;
  lastFrameAt: string | null;
  lastError: string | null;
  lastErrorCode: string | null;
  lastErrorMeta: Record<string, string | number> | null;
  /** Changes whenever the active scrcpy device session changes. */
  generation: number;
};

export type ApiInfoResponse = {
  serial: string;
  device: string;
  codec: string;
  size: DeviceSize;
  status: SessionStatus;
  clients: number;
};

export type EmptyResponse = ApiSuccess;
export type BinaryPngResponse = Uint8Array;

export type TapRequest = { x: number; y: number; record?: boolean };
export type SwipeRequest = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  durationMs?: number;
  record?: boolean;
};
export type TextRequest = { text: string; record?: boolean };
export type LocationRequest = GeoFix & { record?: boolean };
export type KeyRequest =
  | { key: "back" | "home" | "recents" | "power"; record?: boolean }
  | { keycode: number; action?: "down" | "up"; metaState?: number; record?: boolean };

export type EndpointContract<Request, Response> = {
  request: Request;
  response: Response;
};

/**
 * Compile-time source of truth for JSON API request and response bodies.
 * Errors are added by ApiResponse so endpoint success shapes stay readable.
 */
export type ApiContractMap = {
  "/api": { GET: EndpointContract<undefined, ApiInfoResponse> };
  "/api/devices": { GET: EndpointContract<undefined, DeviceListResponse> };
  "/api/device-grid": { GET: EndpointContract<undefined, DeviceGridResponse> };
  "/api/devices/select": {
    POST: EndpointContract<{ serial: string }, DeviceSelectionResponse>;
  };
  "/api/avds/start": {
    POST: EndpointContract<{ avd: string; select?: boolean; cameraBack?: string; cameraFront?: string }, AvdStartResponse>;
  };
  "/api/stream-quality": {
    GET: EndpointContract<undefined, StreamQualityResponse>;
    POST: EndpointContract<Partial<StreamQuality>, StreamQualityResponse>;
  };
  "/api/avds/stop": {
    POST: EndpointContract<{ serial?: string; avd?: string }, AvdStopResponse>;
  };
  "/api/webcams": { GET: EndpointContract<undefined, WebcamsResponse> };
  "/api/camera": { GET: EndpointContract<undefined, CameraResponse> };
  "/api/camera/image": { PUT: EndpointContract<Blob, CameraImageResponse> };
  "/api/avds/catalog": { GET: EndpointContract<undefined, AvdCatalogResponse> };
  "/api/avds/create": {
    POST: EndpointContract<
      { name: string; profile: string; image: string },
      AvdCreateResponse
    >;
  };
  "/api/foldable": {
    GET: EndpointContract<undefined, FoldableResponse>;
    POST: EndpointContract<{ posture: FoldPosture; record?: boolean }, FoldableResponse>;
  };
  "/api/orientation": {
    GET: EndpointContract<undefined, OrientationResponse>;
    POST: EndpointContract<{ orientation: OrientationMode }, OrientationResponse>;
  };
  "/api/night-mode": {
    GET: EndpointContract<undefined, NightModeResponse>;
    POST: EndpointContract<{ mode: NightMode }, NightModeResponse>;
  };
  "/api/font-scale": {
    GET: EndpointContract<undefined, FontScaleResponse>;
    POST: EndpointContract<{ scale: number }, FontScaleResponse>;
  };
  "/api/network": {
    GET: EndpointContract<undefined, NetworkResponse>;
    POST: EndpointContract<{ enabled: boolean }, NetworkResponse>;
  };
  "/api/logcat": { GET: EndpointContract<undefined, never> };
  "/api/screenshot": {
    GET: EndpointContract<undefined, ScreenshotBase64Response | BinaryPngResponse>;
    POST: EndpointContract<undefined, ScreenshotBase64Response | BinaryPngResponse>;
  };
  "/api/foreground": { GET: EndpointContract<undefined, ForegroundResponse> };
  "/api/accessibility": { GET: EndpointContract<undefined, AccessibilitySnapshot> };
  "/api/accessibility/tap": {
    POST: EndpointContract<
      { selector: AccessibilitySelector; record?: boolean },
      AccessibilityTapResponse
    >;
  };
  "/api/tap": { POST: EndpointContract<TapRequest, EmptyResponse> };
  "/api/swipe": { POST: EndpointContract<SwipeRequest, EmptyResponse> };
  "/api/text": { POST: EndpointContract<TextRequest, EmptyResponse> };
  "/api/key": { POST: EndpointContract<KeyRequest, EmptyResponse> };
  "/api/session": {
    GET: EndpointContract<undefined, SessionPage>;
    DELETE: EndpointContract<undefined, SessionClearResponse>;
  };
  "/api/session/export": { GET: EndpointContract<undefined, SessionExport> };
  "/api/session/replay": {
    POST: EndpointContract<{ multiplier?: number }, SessionMutationResponse>;
  };
  "/api/session/replay/stop": {
    POST: EndpointContract<undefined, SessionMutationResponse>;
  };
  "/api/apps/install": { POST: EndpointContract<FormData, AppActionResponse> };
  "/api/files/import": { POST: EndpointContract<FormData, FileImportResponse> };
  "/api/apps/launch": {
    POST: EndpointContract<{ packageName: string; activity?: string }, AppActionResponse>;
  };
  "/api/deep-link": {
    POST: EndpointContract<{ url: string; packageName?: string }, AppActionResponse>;
  };
  "/api/apps/clear": {
    POST: EndpointContract<{ packageName: string }, AppActionResponse>;
  };
  "/api/apps/force-stop": {
    POST: EndpointContract<{ packageName: string }, AppActionResponse>;
  };
  "/api/apps/grant": {
    POST: EndpointContract<{ packageName: string; permission: string }, AppActionResponse>;
  };
  "/api/location": {
    GET: EndpointContract<undefined, LocationResponse>;
    POST: EndpointContract<LocationRequest, LocationUpdateResponse>;
  };
  "/api/route": {
    GET: EndpointContract<undefined, RoutePlaybackSnapshot>;
    POST: EndpointContract<RoutePlaybackRequest, RouteMutationResponse>;
    DELETE: EndpointContract<undefined, RouteMutationResponse>;
  };
  "/api/route/control": {
    POST: EndpointContract<{ action: "pause" | "resume" | "stop" }, RouteMutationResponse>;
  };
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new TypeError(message);
}

function record(value: unknown, name: string): Record<string, unknown> {
  return isRecord(value) ? value : fail(`${name} must be an object`);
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

function nullableNumber(value: unknown, name: string): number | null {
  return value === null ? null : number(value, name);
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

function generation(value: unknown, name: string): number {
  const parsed = number(value, name);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    fail(`${name} must be a non-negative safe integer`);
  }
  return parsed;
}

/** A field parser: parses `value`, blaming `name` in its rejection. */
type Parser<T> = (value: unknown, name: string) => T;

/** Parses an optional field; the key is omitted from the result when absent. */
function opt<T>(parse: Parser<T>): Parser<T | undefined> {
  return (value, name) => (value === undefined ? undefined : parse(value, name));
}

/** Parses `null` as `null`, otherwise delegates; the key is always present. */
function nullable<T>(parse: Parser<T>): Parser<T | null> {
  return (value, name) => (value === null ? null : parse(value, name));
}

function array<T>(parse: Parser<T>): Parser<T[]> {
  return (value, name) => {
    if (!Array.isArray(value)) fail(`${name} must be an array`);
    return value.map((entry, index) => parse(entry, `${name}[${index}]`));
  };
}

function enumOf<const Values extends readonly string[]>(
  values: Values,
): Parser<Values[number]> {
  return (value, name) => oneOf(value, values, name);
}

/** Builds an object field by field, omitting fields whose parser returned undefined. */
function obj<T extends object>(spec: { [K in keyof T]-?: Parser<T[K]> }): Parser<T> {
  return (value, name) => {
    const item = record(value, name);
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(spec)) {
      const parsed = spec[key as keyof T](item[key], `${name}.${key}`);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result as unknown as T;
  };
}

/** Parses a `{ ok: true, ... }` success envelope plus its fields. */
function okObj<T extends object>(
  name: string,
  spec: { [K in keyof T]-?: Parser<T[K]> },
): (value: unknown) => ApiSuccess<T> {
  return (value) => {
    const root = record(value, name);
    if (root.ok !== true) fail(`${name}.ok must be true`);
    const result: Record<string, unknown> = { ok: true };
    for (const key of Object.keys(spec)) {
      const parsed = spec[key as keyof T](root[key], `${name}.${key}`);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result as unknown as ApiSuccess<T>;
  };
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

const sessionStatus = enumOf(["streaming", "stopped", "error"]);

function parseDeviceSize(value: unknown, name = "size"): DeviceSize {
  const item = record(value, name);
  const width = number(item.width, `${name}.width`);
  const height = number(item.height, `${name}.height`);
  if (width <= 0 || height <= 0) fail(`${name} dimensions must be positive`);
  return { width, height };
}

export function parseApiInfoResponse(value: unknown): ApiInfoResponse {
  return obj<ApiInfoResponse>({
    serial: string,
    device: string,
    codec: string,
    size: parseDeviceSize,
    status: sessionStatus,
    clients: number,
  })(value, "API info response");
}

export function parseDeviceListResponse(value: unknown): DeviceListResponse {
  return okObj<Omit<DeviceListResponse, "ok">>("device list response", {
    devices: array(obj({ serial: string, state: string, current: boolean })),
    currentSerial: string,
  })(value);
}

export function parseDeviceSelectionResponse(value: unknown): DeviceSelectionResponse {
  return okObj<Omit<DeviceSelectionResponse, "ok">>("selection response", {
    serial: string,
    generation,
    device: string,
  })(value);
}

function parseStreamQualityResponse(value: unknown): StreamQualityResponse {
  return okObj<Omit<StreamQualityResponse, "ok">>("stream quality response", {
    serial: string,
    generation,
    quality: obj({ maxSize: number, maxFps: number, bitRate: number }),
  })(value);
}

export function parseAvdStartResponse(value: unknown): AvdStartResponse {
  return okObj<Omit<AvdStartResponse, "ok">>("avd-start response", {
    serial: string,
    avd: string,
    generation: opt(generation),
    device: opt(string),
  })(value);
}

function parseWebcamsResponse(value: unknown): WebcamsResponse {
  return okObj<Omit<WebcamsResponse, "ok">>("webcams response", {
    webcams: array(obj({ name: string, device: string })),
  })(value);
}

/** A camera mode, or `null`; a path- or GPU-bearing value is rejected. */
const cameraMode: Parser<string | null> = (value, name) => {
  const result = nullableString(value, name);
  if (
    result !== null &&
    !/^(uploaded|emulated|none|environment|virtualscene|webcam\d+|imagefile|videofile|image360)$/.test(result)
  ) {
    fail(`${name} must be a camera mode without a file path`);
  }
  return result;
};

function parseCameraResponse(value: unknown): CameraResponse {
  return okObj<Omit<CameraResponse, "ok">>("camera response", {
    back: cameraMode,
    front: cameraMode,
  })(value);
}

function positive(max: number): Parser<number> {
  return (value, name) => {
    const result = number(value, name);
    if (!Number.isInteger(result) || result < 1 || result > max) {
      fail(`${name} is out of range`);
    }
    return result;
  };
}

const backOrFront: Parser<"back" | "front"> = (value) => {
  if (value !== "back" && value !== "front") fail("camera must be back or front");
  return value;
};

function parseCameraImageResponse(value: unknown): CameraImageResponse {
  return okObj<Omit<CameraImageResponse, "ok">>("camera image response", {
    camera: backOrFront,
    width: positive(4096),
    height: positive(4096),
    bytes: positive(8 * 1024 * 1024),
    restartedApp: opt(string),
  })(value);
}

export function parseAvdStopResponse(value: unknown): AvdStopResponse {
  return okObj<Omit<AvdStopResponse, "ok">>("AVD stop response", {
    serial: string,
  })(value);
}

export function parseDeviceGridResponse(value: unknown): DeviceGridResponse {
  return okObj<Omit<DeviceGridResponse, "ok">>("device grid response", {
    devices: array(
      obj<GridDevice>({
        id: string,
        kind: enumOf(["physical", "emulator", "avd"]),
        serial: nullableString,
        avd: nullableString,
        name: string,
        state: string,
        current: boolean,
        canSelect: boolean,
        canStart: boolean,
        canStop: boolean,
      }),
    ),
    currentSerial: string,
    sessionStatus,
  })(value);
}

const parseOrientationStatus: Parser<OrientationStatus> = obj({
  mode: enumOf(["free", "lock", "unknown"]),
  rotation: nullableNumber,
  orientation: enumOf(["auto", "portrait", "landscape", "unknown"]),
  raw: string,
});

export function parseOrientationResponse(value: unknown): OrientationResponse {
  return okObj<Omit<OrientationResponse, "ok">>("orientation response", {
    orientation: parseOrientationStatus,
  })(value);
}

export function parseNightModeResponse(value: unknown): NightModeResponse {
  return okObj<Omit<NightModeResponse, "ok">>("night mode response", {
    nightMode: obj({ mode: enumOf(["auto", "dark", "light", "unknown"]), raw: string }),
  })(value);
}

function parseFoldableResponse(value: unknown): FoldableResponse {
  return okObj<Omit<FoldableResponse, "ok">>("foldable response", {
    foldable: obj<FoldableState>({
      supported: boolean,
      posture: enumOf([...FOLD_POSTURES, "unknown"]),
      reason: opt(string),
      displayChanged: opt(boolean),
    }),
  })(value);
}

function parseAvdCatalogResponse(value: unknown): AvdCatalogResponse {
  return okObj<Omit<AvdCatalogResponse, "ok">>("avd catalog response", {
    profiles: array(obj<AvdProfile>({ id: string, name: string, manufacturer: string, foldable: boolean })),
    images: array(obj<AvdSystemImage>({ id: string, name: string, abi: string })),
  })(value);
}

function parseAvdCreateResponse(value: unknown): AvdCreateResponse {
  return okObj<Omit<AvdCreateResponse, "ok">>("avd create response", { avd: string })(value);
}

export function parseFontScaleResponse(value: unknown): FontScaleResponse {
  return okObj<Omit<FontScaleResponse, "ok">>("font scale response", {
    fontScale: obj({ scale: number, raw: string }),
  })(value);
}

export function parseNetworkResponse(value: unknown): NetworkResponse {
  return okObj<Omit<NetworkResponse, "ok">>("network response", {
    network: obj({
      enabled: nullableBoolean,
      wifi: enumOf(["enabled", "disabled", "unknown"]),
      mobileData: enumOf(["enabled", "disabled", "unknown"]),
      raw: obj({ wifi: string, mobileData: string }),
    }),
  })(value);
}

const parseForegroundApp: Parser<ForegroundApp> = obj({
  packageName: nullableString,
  activity: nullableString,
  pid: nullableNumber,
  label: nullableString,
  versionName: nullableString,
  versionCode: nullableString,
  debuggable: nullableBoolean,
});

export function parseForegroundResponse(value: unknown): ForegroundResponse {
  return okObj<Omit<ForegroundResponse, "ok">>("foreground response", {
    app: parseForegroundApp,
  })(value);
}

const parseAccessibilityNode: Parser<AccessibilityNode> = obj({
  id: string,
  text: string,
  contentDescription: string,
  resourceId: string,
  className: string,
  packageName: string,
  clickable: boolean,
  enabled: boolean,
  bounds: obj<AccessibilityBounds>({ left: number, top: number, right: number, bottom: number }),
});

export function parseAccessibilitySnapshot(value: unknown): AccessibilitySnapshot {
  return okObj<Omit<AccessibilitySnapshot, "ok">>("accessibility snapshot", {
    nodes: array(parseAccessibilityNode),
    capturedAt: string,
  })(value);
}

export function parseAccessibilityTapResponse(value: unknown): AccessibilityTapResponse {
  return okObj<Omit<AccessibilityTapResponse, "ok">>("accessibility tap response", {
    node: parseAccessibilityNode,
    capturedAt: string,
  })(value);
}

function parseGeoFix(value: unknown, name = "location"): GeoFix {
  return obj<GeoFix>({
    latitude: number,
    longitude: number,
    altitude: opt(number),
    satellites: opt(number),
    velocity: opt(number),
  })(value, name);
}

function parseAppliedGeoFix(value: unknown, name = "location"): AppliedGeoFix {
  const item = record(value, name);
  return { ...parseGeoFix(item, name), appliedAt: string(item.appliedAt, `${name}.appliedAt`) };
}

export function parseLocationResponse(value: unknown): LocationResponse {
  return obj<LocationResponse>({
    serial: string,
    emulator: boolean,
    location: nullable(parseAppliedGeoFix),
  })(value, "location response");
}

export function parseLocationUpdateResponse(value: unknown): LocationUpdateResponse {
  return okObj<Omit<LocationUpdateResponse, "ok">>("location update response", {
    location: parseAppliedGeoFix,
  })(value);
}

export function parseRoutePlaybackSnapshot(value: unknown): RoutePlaybackSnapshot {
  return obj<RoutePlaybackSnapshot>({
    status: enumOf(["idle", "running", "paused", "completed", "error", "closed"]),
    waypointCount: number,
    totalMeters: number,
    progressMeters: number,
    speedKph: number,
    multiplier: number,
    intervalMs: number,
    loop: boolean,
    startedAt: nullableString,
    updatedAt: nullableString,
    pausedAt: nullableString,
    completedAt: nullableString,
    lastError: nullableString,
    currentLocation: nullable(parseAppliedGeoFix),
  })(value, "route snapshot");
}

export function parseRouteMutationResponse(value: unknown): RouteMutationResponse {
  return okObj<Omit<RouteMutationResponse, "ok">>("route mutation response", {
    route: parseRoutePlaybackSnapshot,
  })(value);
}

function parseSessionEvent(value: unknown, name: string): SessionEvent {
  const item = record(value, name);
  const base = {
    id: number(item.id, `${name}.id`),
    at: string(item.at, `${name}.at`),
    delayMs: number(item.delayMs, `${name}.delayMs`),
    source: string(item.source, `${name}.source`),
  };
  if (item.kind === "gesture") {
    return { ...base, kind: "gesture", gesture: parseGesture(item.gesture) };
  }
  if (item.kind === "location") {
    return { ...base, kind: "location", location: parseGeoFix(item.location, `${name}.location`) };
  }
  if (item.kind === "posture") {
    return { ...base, kind: "posture", posture: oneOf(item.posture, FOLD_POSTURES, `${name}.posture`) };
  }
  return fail(`${name}.kind is invalid`);
}

const parseSessionEvents: Parser<SessionEvent[]> = array(parseSessionEvent);

export function parseSessionSnapshot(value: unknown): SessionSnapshot {
  return obj<SessionSnapshot>({
    events: parseSessionEvents,
    recording: boolean,
    replaying: boolean,
    replayStatus: enumOf(["idle", "running", "completed", "cancelled", "error"]),
    replayStartedAt: nullableString,
    replayCompletedAt: nullableString,
    replayCancelledAt: nullableString,
    lastError: nullableString,
  })(value, "session snapshot");
}

export function parseSessionSummary(value: unknown, name = "session summary"): SessionSummary {
  return obj<SessionSummary>({
    eventCount: number,
    retainedBytes: number,
    limits: obj({ maxEvents: number, maxBytes: number }),
    droppedEvents: number,
    oldestEventId: nullableNumber,
    newestEventId: nullableNumber,
    oldestEventAt: nullableString,
    newestEventAt: nullableString,
    recording: boolean,
    replaying: boolean,
    replayStartedAt: nullableString,
    replayCompletedAt: nullableString,
    lastError: nullableString,
  })(value, name);
}

export function parseSessionPage(value: unknown): SessionPage {
  return obj<SessionPage>({
    session: parseSessionSummary,
    events: parseSessionEvents,
    nextBefore: nullableNumber,
    hasMore: boolean,
  })(value, "session page");
}

export function parseSessionExport(value: unknown): SessionExport {
  return obj<SessionExport>({
    session: parseSessionSummary,
    events: parseSessionEvents,
  })(value, "session export");
}

export function parseSessionMutationResponse(value: unknown): SessionMutationResponse {
  return okObj<Omit<SessionMutationResponse, "ok">>("session mutation response", {
    session: parseSessionSnapshot,
  })(value);
}

export function parseSessionClearResponse(value: unknown): SessionClearResponse {
  return okObj<Omit<SessionClearResponse, "ok">>("session clear response", {
    session: parseSessionSummary,
  })(value);
}

export function parseEmptyResponse(value: unknown): EmptyResponse {
  const root = record(value, "empty response");
  if (root.ok !== true) fail("empty response.ok must be true");
  return { ok: true };
}

export function parseAppActionResponse(value: unknown): AppActionResponse {
  return okObj<Omit<AppActionResponse, "ok">>("app action response", { output: string })(value);
}

export function parseFileImportResponse(value: unknown): FileImportResponse {
  return okObj<Omit<FileImportResponse, "ok">>("file import response", {
    output: string,
    path: string,
    kind: enumOf(["image", "video", "file"]),
  })(value);
}

const pngMimeType: Parser<"image/png"> = (value, name) => {
  if (value !== "image/png") fail(`${name} must be image/png`);
  return "image/png";
};

export function parseScreenshotBase64Response(value: unknown): ScreenshotBase64Response {
  return okObj<Omit<ScreenshotBase64Response, "ok">>("screenshot response", {
    mimeType: pngMimeType,
    data: string,
  })(value);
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
    return {
      lines: array(obj<LogcatLine>({ line: string, at: string }))(item.lines, "logcat logs event.lines"),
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
    return { reason: string(item.reason, "logcat close event.reason") } as LogcatEventMap[Event];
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

function parseFrameStatsSummary(
  value: unknown,
  name = "health response.frameStats",
): FrameStatsSummary | null {
  if (value === null) return null;
  const item = record(value, name);
  const interval = item.intervalMs === null ? null : record(item.intervalMs, `${name}.intervalMs`);
  return {
    windowFrames: number(item.windowFrames, `${name}.windowFrames`),
    intervalMs:
      interval === null
        ? null
        : obj<NonNullable<FrameStatsSummary["intervalMs"]>>({ p50: number, p95: number, max: number })(
            interval,
            `${name}.intervalMs`,
          ),
    avgKeyFrameBytes: nullableNumber(item.avgKeyFrameBytes, `${name}.avgKeyFrameBytes`),
    avgDeltaFrameBytes: nullableNumber(item.avgDeltaFrameBytes, `${name}.avgDeltaFrameBytes`),
    keyFramesInWindow: number(item.keyFramesInWindow, `${name}.keyFramesInWindow`),
  };
}

const parseHealthClient: Parser<HealthClient> = obj({
  id: number,
  frameMeta: boolean,
  sentFrames: number,
  droppedFrames: number,
  backpressureEvents: number,
  bufferedBytes: number,
  awaitingKeyFrame: boolean,
});

function parseErrorMeta(value: unknown): Record<string, string | number> | null {
  if (value === null) return null;
  const item = record(value, "health response.lastErrorMeta");
  const result: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(item)) {
    result[key] = typeof entry === "string" ? entry : number(entry, `health response.lastErrorMeta.${key}`);
  }
  return result;
}

function parseCounts(value: unknown, name: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [key, count] of Object.entries(record(value, name))) {
    counts[key] = number(count, `${name}.${key}`);
  }
  return counts;
}

export function parseHealthResponse(value: unknown): HealthResponse {
  return obj<HealthResponse>({
    stream: obj({ capture: enumOf(["host", "scrcpy"]) }),
    hostCaptureFallbackReason: opt(string),
    ok: boolean,
    status: sessionStatus,
    recovering: opt(boolean),
    serial: string,
    device: string,
    codec: string,
    size: parseDeviceSize,
    clients: number,
    frames: number,
    sourceFps: number,
    frameStats: parseFrameStatsSummary,
    configPackets: number,
    droppedFrames: number,
    backpressureEvents: number,
    videoResetRequests: number,
    lastVideoResetAt: nullableString,
    lastVideoResetReason: nullableString,
    videoResetsByReason: parseCounts,
    videoResetsLastMinute: number,
    contention: nullable(
      obj<DeviceContention>({ otherScrcpySessions: number, checkedAt: string }),
    ),
    location: nullable(parseAppliedGeoFix),
    route: parseRoutePlaybackSnapshot,
    session: parseSessionSummary,
    clientsDetail: array(parseHealthClient),
    startedAt: string,
    stoppedAt: nullableString,
    lastFrameAt: nullableString,
    lastError: nullableString,
    lastErrorCode: nullableString,
    lastErrorMeta: parseErrorMeta,
    generation,
  })(value, "health response");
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
  "/api/webcams": { GET: parseWebcamsResponse },
  "/api/camera": { GET: parseCameraResponse },
  "/api/camera/image": { PUT: parseCameraImageResponse },
  "/api/stream-quality": { GET: parseStreamQualityResponse, POST: parseStreamQualityResponse },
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
  "/api/deep-link": { POST: parseAppActionResponse },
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
