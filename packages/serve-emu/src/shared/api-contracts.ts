import type { AvdCatalog } from "./avd-contracts";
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

export type OrientationMode = "auto" | "portrait" | "landscape";
export type NightMode = "auto" | "dark" | "light";
export type FoldableResponse = ApiSuccess<{ foldable: FoldableState }>;
export type AvdCatalogResponse = ApiSuccess<AvdCatalog>;
export type AvdCreateResponse = ApiSuccess<{ avd: string }>;

export type NetworkRadioStatus = "enabled" | "disabled" | "unknown";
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
  checked?: boolean;
  focused?: boolean;
  selected?: boolean;
  index?: number;
};

/** Element numbers only have meaning within the snapshot that issued them. */
export type AgentAction =
  | { type: "tap"; ref: string }
  | Extract<Gesture, { type: "back" | "home" | "recents" | "swipe" | "text" }>;
export type AgentWait = {
  waitFor: Omit<AccessibilitySelector, "id" | "index">;
  timeoutMs?: number;
};
export type AgentActionRequest = Partial<AgentWait> & {
  snapshot: string;
  action: AgentAction;
  record?: boolean;
};
export type AppliedGeoFix = GeoFix & { appliedAt: string };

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

/** Shorthand for one endpoint's request and success response. */
type E<Request, Response> = EndpointContract<Request, Response>;

/**
 * Compile-time source of truth for JSON API request and response bodies.
 * Errors are added by ApiResponse so endpoint success shapes stay readable.
 */
export type ApiContractMap = {
  "/api": { GET: E<undefined, ApiInfoResponse> };
  "/api/devices": { GET: E<undefined, DeviceListResponse> };
  "/api/device-grid": { GET: E<undefined, DeviceGridResponse> };
  "/api/devices/select": { POST: E<{ serial: string }, DeviceSelectionResponse> };
  "/api/avds/start": {
    POST: E<{ avd: string; select?: boolean; cameraBack?: string; cameraFront?: string }, AvdStartResponse>;
  };
  "/api/stream-quality": {
    GET: E<undefined, StreamQualityResponse>;
    POST: E<Partial<StreamQuality>, StreamQualityResponse>;
  };
  "/api/avds/stop": { POST: E<{ serial?: string; avd?: string }, AvdStopResponse> };
  "/api/webcams": { GET: E<undefined, WebcamsResponse> };
  "/api/camera": { GET: E<undefined, CameraResponse> };
  "/api/camera/image": { PUT: E<Blob, CameraImageResponse> };
  "/api/avds/catalog": { GET: E<undefined, AvdCatalogResponse> };
  "/api/avds/create": { POST: E<{ name: string; profile: string; image: string }, AvdCreateResponse> };
  "/api/foldable": {
    GET: E<undefined, FoldableResponse>;
    POST: E<{ posture: FoldPosture; record?: boolean }, FoldableResponse>;
  };
  "/api/orientation": {
    GET: E<undefined, OrientationResponse>;
    POST: E<{ orientation: OrientationMode }, OrientationResponse>;
  };
  "/api/night-mode": {
    GET: E<undefined, NightModeResponse>;
    POST: E<{ mode: NightMode }, NightModeResponse>;
  };
  "/api/font-scale": {
    GET: E<undefined, FontScaleResponse>;
    POST: E<{ scale: number }, FontScaleResponse>;
  };
  "/api/network": {
    GET: E<undefined, NetworkResponse>;
    POST: E<{ enabled: boolean }, NetworkResponse>;
  };
  "/api/logcat": { GET: E<undefined, never> };
  "/api/screenshot": {
    GET: E<undefined, ScreenshotBase64Response | BinaryPngResponse>;
    POST: E<undefined, ScreenshotBase64Response | BinaryPngResponse>;
  };
  "/api/foreground": { GET: E<undefined, ForegroundResponse> };
  "/api/agent/observe": { GET: E<undefined, AgentObservation> };
  "/api/agent/act": { POST: E<AgentActionRequest, AgentActionResult> };
  "/api/agent/wait": { POST: E<AgentWait, AgentWaitResult> };
  "/api/accessibility": { GET: E<undefined, AccessibilitySnapshot> };
  "/api/accessibility/tap": {
    POST: E<{ selector: AccessibilitySelector; record?: boolean }, AccessibilityTapResponse>;
  };
  "/api/tap": { POST: E<TapRequest, EmptyResponse> };
  "/api/swipe": { POST: E<SwipeRequest, EmptyResponse> };
  "/api/text": { POST: E<TextRequest, EmptyResponse> };
  "/api/key": { POST: E<KeyRequest, EmptyResponse> };
  "/api/session": {
    GET: E<undefined, SessionPage>;
    DELETE: E<undefined, SessionClearResponse>;
  };
  "/api/session/export": { GET: E<undefined, SessionExport> };
  "/api/session/replay": { POST: E<{ multiplier?: number }, SessionMutationResponse> };
  "/api/session/replay/stop": { POST: E<undefined, SessionMutationResponse> };
  "/api/apps/install": { POST: E<FormData, AppActionResponse> };
  "/api/files/import": { POST: E<FormData, FileImportResponse> };
  "/api/apps/launch": { POST: E<{ packageName: string; activity?: string }, AppActionResponse> };
  "/api/deep-link": { POST: E<{ url: string; packageName?: string }, AppActionResponse> };
  "/api/apps/clear": { POST: E<{ packageName: string }, AppActionResponse> };
  "/api/apps/force-stop": { POST: E<{ packageName: string }, AppActionResponse> };
  "/api/apps/grant": { POST: E<{ packageName: string; permission: string }, AppActionResponse> };
  "/api/location": {
    GET: E<undefined, LocationResponse>;
    POST: E<LocationRequest, LocationUpdateResponse>;
  };
  "/api/route": {
    GET: E<undefined, RoutePlaybackSnapshot>;
    POST: E<RoutePlaybackRequest, RouteMutationResponse>;
    DELETE: E<undefined, RouteMutationResponse>;
  };
  "/api/route/control": {
    POST: E<{ action: "pause" | "resume" | "stop" }, RouteMutationResponse>;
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

declare const optionalField: unique symbol;
type OptionalField<T> = { readonly [optionalField]: T };
type FieldValue<Field> = Field extends Parser<infer Value>
  ? Value extends OptionalField<infer Inner>
    ? Inner
    : Value
  : never;
type IsOptional<Field> = Field extends Parser<infer Value>
  ? [Extract<Value, OptionalField<unknown>>] extends [never]
    ? false
    : true
  : false;
type OptionalKeys<Spec> = {
  [Key in keyof Spec]-?: IsOptional<Spec[Key]> extends true ? Key : never;
}[keyof Spec];
type InferSchema<Spec> = {
  [Key in Exclude<keyof Spec, OptionalKeys<Spec>>]: FieldValue<Spec[Key]>;
} & {
  [Key in OptionalKeys<Spec>]?: FieldValue<Exclude<Spec[Key], undefined>>;
};
type Schema = Record<string, Parser<unknown>>;

/** Parses an optional field; the key is omitted from the result when absent. */
function opt<T>(parse: Parser<T>): Parser<OptionalField<T> | undefined> {
  return (value, name) =>
    value === undefined
      ? undefined
      : (parse(value, name) as unknown as OptionalField<T>);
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

/** Parses a value under a fixed name; the hand-written baseline parsers each had their own root. */
function named<T>(parse: Parser<T>, name: string): (value: unknown) => T {
  return (value) => parse(value, name);
}

/** Parses an array whose entries are named `entry[i]`; `message` overrides the array error. */
function entries<T>(entry: string, parse: Parser<T>, message?: string): Parser<T[]> {
  return (value, name) => {
    if (!Array.isArray(value)) fail(message ?? `${name} must be an array`);
    return value.map((item, index) => parse(item, `${entry}[${index}]`));
  };
}

function enumOf<const Values extends readonly string[]>(
  values: Values,
): Parser<Values[number]> {
  return (value, name) => oneOf(value, values, name);
}

/** Builds an object field by field, omitting fields whose parser returned undefined. */
function obj<const Spec extends Schema>(
  spec: Spec,
  pre?: (item: Record<string, unknown>, name: string) => void,
): Parser<InferSchema<Spec>> {
  return (value, name) => {
    const item = record(value, name);
    pre?.(item, name);
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(spec)) {
      const parsed = spec[key]!(item[key], `${name}.${key}`);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result as unknown as InferSchema<Spec>;
  };
}

/** Parses a `{ ok: true, ... }` success envelope plus its fields. */
function okObj<const Spec extends Schema>(
  name: string,
  spec: Spec,
  pre?: (root: Record<string, unknown>) => void,
): (value: unknown) => ApiSuccess<InferSchema<Spec>> {
  return (value) => {
    const root = record(value, name);
    if (root.ok !== true) fail(`${name}.ok must be true`);
    pre?.(root);
    const result: Record<string, unknown> = { ok: true };
    for (const key of Object.keys(spec)) {
      const parsed = spec[key]!(root[key], `${name}.${key}`);
      if (parsed !== undefined) result[key] = parsed;
    }
    return result as unknown as ApiSuccess<InferSchema<Spec>>;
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

const apiInfoSchema = obj({
  serial: string,
  device: string,
  codec: string,
  size: parseDeviceSize,
  status: sessionStatus,
  clients: number,
});
export type ApiInfoResponse = ReturnType<typeof apiInfoSchema>;

const gridDeviceSchema = obj({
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
});
export type GridDevice = ReturnType<typeof gridDeviceSchema>;

const deviceGridSchema = okObj("device grid response", {
  devices: entries("devices", gridDeviceSchema),
  currentSerial: string,
  sessionStatus,
});
export type DeviceGridResponse = ReturnType<typeof deviceGridSchema>;

const deviceListSchema = okObj("device list response", {
  devices: entries("devices", obj({ serial: string, state: string, current: boolean })),
  currentSerial: string,
});
export type DeviceListResponse = ReturnType<typeof deviceListSchema>;

const deviceSelectionSchema = okObj("selection response", {
  serial: string,
  generation,
  device: string,
});
export type DeviceSelectionResponse = ReturnType<typeof deviceSelectionSchema>;

const qualitySchema = obj({ maxSize: number, maxFps: number, bitRate: number });
export type StreamQuality = ReturnType<typeof qualitySchema>;

const streamQualitySchema = okObj("stream quality response", {
  serial: string,
  generation,
  quality: qualitySchema,
});
export type StreamQualityResponse = ReturnType<typeof streamQualitySchema>;

const avdStartSchema = okObj("avd-start response", {
  serial: string,
  avd: string,
  generation: opt(generation),
  device: opt(string),
});
export type AvdStartResponse = ReturnType<typeof avdStartSchema>;

const avdStopSchema = okObj("AVD stop response", { serial: string });
export type AvdStopResponse = ReturnType<typeof avdStopSchema>;

const webcamSchema = obj({ name: string, device: string });

const webcamsSchema = okObj("webcams response", {
  webcams: (value) => {
    if (!Array.isArray(value)) fail("webcams must be an array");
    return value.map((webcam) => webcamSchema(webcam, "webcam"));
  },
});
export type WebcamsResponse = ReturnType<typeof webcamsSchema>;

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

const cameraSchema = okObj("camera response", {
  back: named(cameraMode, "camera.back"),
  front: named(cameraMode, "camera.front"),
});
export type CameraResponse = ReturnType<typeof cameraSchema>;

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

const cameraImageSchema = okObj("camera image response", {
  camera: backOrFront,
  width: named(positive(4096), "width"),
  height: named(positive(4096), "height"),
  bytes: named(positive(8 * 1024 * 1024), "bytes"),
  restartedApp: opt(string),
});
export type CameraImageResponse = ReturnType<typeof cameraImageSchema>;

const orientationStatusSchema = obj(
  {
    mode: enumOf(["free", "lock", "unknown"]),
    rotation: nullableNumber,
    orientation: enumOf(["auto", "portrait", "landscape", "unknown"]),
    raw: string,
  },
  (item, name) => {
    nullableNumber(item.rotation, `${name}.rotation`);
  },
);
export type OrientationStatus = ReturnType<typeof orientationStatusSchema>;

const orientationSchema = okObj("orientation response", {
  orientation: named(orientationStatusSchema, "orientation"),
});
export type OrientationResponse = ReturnType<typeof orientationSchema>;

const nightModeStatusSchema = obj({
  mode: enumOf(["auto", "dark", "light", "unknown"]),
  raw: string,
});
export type NightModeStatus = ReturnType<typeof nightModeStatusSchema>;

const nightModeSchema = okObj("night mode response", {
  nightMode: named(nightModeStatusSchema, "nightMode"),
});
export type NightModeResponse = ReturnType<typeof nightModeSchema>;

const fontScaleStatusSchema = obj({ scale: number, raw: string });
export type FontScaleStatus = ReturnType<typeof fontScaleStatusSchema>;

const fontScaleSchema = okObj("font scale response", {
  fontScale: named(fontScaleStatusSchema, "fontScale"),
});
export type FontScaleResponse = ReturnType<typeof fontScaleSchema>;

const networkStatusSchema = obj(
  {
    enabled: nullableBoolean,
    wifi: enumOf(["enabled", "disabled", "unknown"]),
    mobileData: enumOf(["enabled", "disabled", "unknown"]),
    raw: obj({ wifi: string, mobileData: string }),
  },
  (item, name) => {
    record(item.raw, `${name}.raw`);
  },
);
export type NetworkStatus = ReturnType<typeof networkStatusSchema>;

const networkSchema = okObj("network response", {
  network: named(networkStatusSchema, "network"),
});
export type NetworkResponse = ReturnType<typeof networkSchema>;

const foregroundAppSchema = obj({
  packageName: nullableString,
  activity: nullableString,
  pid: nullableNumber,
  label: nullableString,
  versionName: nullableString,
  versionCode: nullableString,
  debuggable: nullableBoolean,
});
export type ForegroundApp = ReturnType<typeof foregroundAppSchema>;

const foregroundSchema = okObj("foreground response", {
  app: named(foregroundAppSchema, "foreground app"),
});
export type ForegroundResponse = ReturnType<typeof foregroundSchema>;

const accessibilityNodeSchema = obj(
  {
    id: string,
    text: string,
    contentDescription: string,
    resourceId: string,
    className: string,
    packageName: string,
    clickable: boolean,
    enabled: boolean,
    checked: opt(boolean),
    focused: opt(boolean),
    selected: opt(boolean),
    bounds: obj({ left: number, top: number, right: number, bottom: number }),
  },
  (item, name) => {
    record(item.bounds, `${name}.bounds`);
  },
);
export type AccessibilityNode = ReturnType<typeof accessibilityNodeSchema>;
export type AccessibilityBounds = AccessibilityNode["bounds"];

const accessibilitySnapshotSchema = okObj("accessibility snapshot", {
  nodes: entries("nodes", accessibilityNodeSchema),
  capturedAt: string,
});
export type AccessibilitySnapshot = ReturnType<typeof accessibilitySnapshotSchema>;

const agentObservationSchema = okObj("agent observation", {
  serial: string,
  generation,
  snapshot: string,
  capturedAt: string,
  source: enumOf(["observer", "uiautomator"]),
  packageName: string,
  truncated: boolean,
  elements: array(obj({
    ref: string,
    role: string,
    name: string,
    shortened: opt(boolean),
    resourceId: opt(string),
    disabled: opt(boolean),
    clickable: opt(boolean),
    checked: opt(boolean),
    focused: opt(boolean),
    selected: opt(boolean),
  })),
});
export type AgentObservation = ReturnType<typeof agentObservationSchema>;

const agentActionSchema = okObj("agent action", {
  dispatched: (value: unknown, name: string) => value === true
    ? true as const
    : fail(`${name} must be true`),
  verification: enumOf(["matched", "changed", "timeout", "interrupted", "unavailable"]),
  elapsedMs: number,
  observation: nullable(agentObservationSchema),
});
export type AgentActionResult = ReturnType<typeof agentActionSchema>;

const agentWaitSchema = okObj("agent wait", {
  verification: enumOf(["matched", "timeout"]),
  elapsedMs: number,
  observation: nullable(agentObservationSchema),
});
export type AgentWaitResult = ReturnType<typeof agentWaitSchema>;

const accessibilityTapSchema = okObj("accessibility tap response", {
  node: named(accessibilityNodeSchema, "accessibility node"),
  capturedAt: string,
});
export type AccessibilityTapResponse = ReturnType<typeof accessibilityTapSchema>;

const geoFixSchema = obj({
  latitude: number,
  longitude: number,
  altitude: opt(number),
  satellites: opt(number),
  velocity: opt(number),
});
export type GeoFix = ReturnType<typeof geoFixSchema>;

function parseGeoFix(value: unknown, name = "location"): GeoFix {
  return geoFixSchema(value, name);
}

function parseAppliedGeoFix(value: unknown, name = "location"): AppliedGeoFix {
  const item = record(value, name);
  return { ...parseGeoFix(item, name), appliedAt: string(item.appliedAt, `${name}.appliedAt`) };
}

const locationSchema = obj({
  serial: string,
  emulator: boolean,
  location: nullable(named(parseAppliedGeoFix, "location")),
});
export type LocationResponse = ReturnType<typeof locationSchema>;

const locationUpdateSchema = okObj("location update response", {
  location: named(parseAppliedGeoFix, "location"),
});
export type LocationUpdateResponse = ReturnType<typeof locationUpdateSchema>;

const routeSnapshotSchema = obj({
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
});
export type RoutePlaybackSnapshot = ReturnType<typeof routeSnapshotSchema>;

const routeMutationSchema = okObj("route mutation response", {
  route: named(routeSnapshotSchema, "route snapshot"),
});
export type RouteMutationResponse = ReturnType<typeof routeMutationSchema>;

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

const sessionSnapshotSchema = obj({
  events: entries("session.events", parseSessionEvent),
  recording: boolean,
  replaying: boolean,
  replayStatus: enumOf(["idle", "running", "completed", "cancelled", "error"]),
  replayStartedAt: nullableString,
  replayCompletedAt: nullableString,
  replayCancelledAt: nullableString,
  lastError: nullableString,
});
export type SessionSnapshot = ReturnType<typeof sessionSnapshotSchema>;

const sessionSummarySchema = obj(
  {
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
  },
  (item, name) => {
    record(item.limits, `${name}.limits`);
  },
);
export type SessionSummary = ReturnType<typeof sessionSummarySchema>;

const sessionPageSchema = obj({
  session: named(sessionSummarySchema, "session page.session"),
  events: entries("session.events", parseSessionEvent),
  nextBefore: nullableNumber,
  hasMore: boolean,
});
export type SessionPage = ReturnType<typeof sessionPageSchema>;

const sessionExportSchema = obj({
  session: named(sessionSummarySchema, "session export.session"),
  events: entries("session.events", parseSessionEvent),
});
export type SessionExport = ReturnType<typeof sessionExportSchema>;

const sessionMutationSchema = okObj("session mutation response", {
  session: named(sessionSnapshotSchema, "session snapshot"),
});
export type SessionMutationResponse = ReturnType<typeof sessionMutationSchema>;

const sessionClearSchema = okObj("session clear response", {
  session: named(sessionSummarySchema, "session clear response.session"),
});
export type SessionClearResponse = ReturnType<typeof sessionClearSchema>;

const appActionSchema = okObj("app action response", { output: string });
export type AppActionResponse = ReturnType<typeof appActionSchema>;

const fileImportSchema = okObj("file import response", {
  output: string,
  path: string,
  kind: enumOf(["image", "video", "file"]),
});
export type FileImportResponse = ReturnType<typeof fileImportSchema>;

const pngMimeType: Parser<"image/png"> = (value, name) => {
  if (value !== "image/png") fail(`${name} must be image/png`);
  return "image/png";
};

const screenshotSchema = okObj("screenshot response", {
  mimeType: pngMimeType,
  data: string,
});
export type ScreenshotBase64Response = ReturnType<typeof screenshotSchema>;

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
      lines: array(obj({ line: string, at: string }))(item.lines, "logcat logs event.lines"),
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
  return value instanceof Uint8Array ? value : screenshotSchema(value);
}

const frameIntervalSchema = obj({ p50: number, p95: number, max: number });

const frameStatsBodySchema = obj(
  {
    windowFrames: number,
    intervalMs: nullable(frameIntervalSchema),
    avgKeyFrameBytes: nullableNumber,
    avgDeltaFrameBytes: nullableNumber,
    keyFramesInWindow: number,
  },
  (item, name) => {
    if (item.intervalMs !== null) record(item.intervalMs, `${name}.intervalMs`);
  },
);
export type FrameStatsSummary = ReturnType<typeof frameStatsBodySchema>;

function parseFrameStatsSummary(
  value: unknown,
  name = "health response.frameStats",
): FrameStatsSummary | null {
  return value === null ? null : frameStatsBodySchema(value, name);
}

const healthClientSchema = obj({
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

const healthSchema = obj({
  backend: opt(enumOf(["scrcpy", "apksim"])),
  stream: obj({ capture: enumOf(["host", "scrcpy", "apksim"]) }),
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
  contention: nullable(obj({ otherScrcpySessions: number, checkedAt: string })),
  location: nullable(parseAppliedGeoFix),
  route: named(routeSnapshotSchema, "route snapshot"),
  session: named(sessionSummarySchema, "health response.session"),
  clientsDetail: array(healthClientSchema),
  startedAt: string,
  stoppedAt: nullableString,
  lastFrameAt: nullableString,
  lastError: nullableString,
  lastErrorCode: nullableString,
  lastErrorMeta: parseErrorMeta,
  generation,
});
export type HealthResponse = ReturnType<typeof healthSchema>;

export const parseApiInfoResponse = named(apiInfoSchema, "API info response");
export const parseDeviceGridResponse = deviceGridSchema;
export const parseDeviceListResponse = deviceListSchema;
export const parseDeviceSelectionResponse = deviceSelectionSchema;
export const parseAvdStartResponse = avdStartSchema;
export const parseAvdStopResponse = avdStopSchema;
export const parseOrientationResponse = orientationSchema;
export const parseNightModeResponse = nightModeSchema;

const foldableSchema = okObj("foldable response", {
  foldable: named(
    obj({
      supported: boolean,
      posture: enumOf([...FOLD_POSTURES, "unknown"]),
      reason: opt(string),
      displayChanged: opt(boolean),
    }),
    "foldable",
  ),
});

const avdProfileSchema = obj({ id: string, name: string, manufacturer: string, foldable: boolean });
const avdImageSchema = obj({ id: string, name: string, abi: string });

const avdCatalogSchema = okObj(
  "avd catalog response",
  {
    profiles: entries("profiles", avdProfileSchema, "profiles must be an array"),
    images: entries("images", avdImageSchema, "images must be an array"),
  },
  (root) => {
    if (!Array.isArray(root.profiles)) fail("profiles must be an array");
    if (!Array.isArray(root.images)) fail("images must be an array");
  },
);

const avdCreateSchema = okObj("avd create response", { avd: named(string, "avd") });

export const parseFontScaleResponse = fontScaleSchema;
export const parseNetworkResponse = networkSchema;
export const parseForegroundResponse = foregroundSchema;
export const parseAccessibilitySnapshot = accessibilitySnapshotSchema;
export const parseAccessibilityTapResponse = accessibilityTapSchema;
export const parseLocationResponse = named(locationSchema, "location response");
export const parseLocationUpdateResponse = locationUpdateSchema;
export const parseRoutePlaybackSnapshot = named(routeSnapshotSchema, "route snapshot");
export const parseRouteMutationResponse = routeMutationSchema;
export const parseSessionSnapshot = named(sessionSnapshotSchema, "session snapshot");

export function parseSessionSummary(value: unknown, name = "session summary") {
  return sessionSummarySchema(value, name);
}

export const parseSessionPage = named(sessionPageSchema, "session page");
export const parseSessionExport = named(sessionExportSchema, "session export");
export const parseSessionMutationResponse = sessionMutationSchema;
export const parseSessionClearResponse = sessionClearSchema;

export const parseEmptyResponse = okObj("empty response", {});

export const parseAppActionResponse = appActionSchema;
export const parseFileImportResponse = fileImportSchema;
export const parseScreenshotBase64Response = screenshotSchema;
export const parseHealthResponse = named(healthSchema, "health response");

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
  "/api/webcams": { GET: webcamsSchema },
  "/api/camera": { GET: cameraSchema },
  "/api/camera/image": { PUT: cameraImageSchema },
  "/api/stream-quality": { GET: streamQualitySchema, POST: streamQualitySchema },
  "/api/avds/stop": { POST: parseAvdStopResponse },
  "/api/avds/catalog": { GET: avdCatalogSchema },
  "/api/avds/create": { POST: avdCreateSchema },
  "/api/foldable": { GET: foldableSchema, POST: foldableSchema },
  "/api/orientation": { GET: parseOrientationResponse, POST: parseOrientationResponse },
  "/api/night-mode": { GET: parseNightModeResponse, POST: parseNightModeResponse },
  "/api/font-scale": { GET: parseFontScaleResponse, POST: parseFontScaleResponse },
  "/api/network": { GET: parseNetworkResponse, POST: parseNetworkResponse },
  "/api/logcat": { GET: unsupportedStreamingResponse },
  "/api/screenshot": { GET: parseScreenshotResponse, POST: parseScreenshotResponse },
  "/api/foreground": { GET: parseForegroundResponse },
  "/api/agent/observe": { GET: agentObservationSchema },
  "/api/agent/act": { POST: agentActionSchema },
  "/api/agent/wait": { POST: agentWaitSchema },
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
