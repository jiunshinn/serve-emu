import { EventEmitter } from "node:events";
import { type ScrcpySession, type VideoPacket } from "../../src/scrcpy.ts";
import {
  startServer,
  type ServerDependencies,
  type ServerOpts,
} from "../../src/server.ts";
import type { RecoveryWatchdogClock } from "../../src/session-recovery-watchdog.ts";
import { deferred, type Deferred } from "./deferred.ts";

type FrameFeedEntry =
  | { type: "value"; value: VideoPacket | null }
  | { type: "error"; error: unknown };

class FrameFeed {
  #entries: FrameFeedEntry[] = [];
  #waiting: Deferred<VideoPacket | null> | null = null;

  read(): Promise<VideoPacket | null> {
    const entry = this.#entries.shift();
    if (entry) {
      return entry.type === "value"
        ? Promise.resolve(entry.value)
        : Promise.reject(entry.error);
    }
    this.#waiting = deferred<VideoPacket | null>();
    return this.#waiting.promise;
  }

  push(value: VideoPacket | null): void {
    const waiting = this.#waiting;
    if (waiting) {
      this.#waiting = null;
      waiting.resolve(value);
      return;
    }
    this.#entries.push({ type: "value", value });
  }

  fail(error: unknown): void {
    const waiting = this.#waiting;
    if (waiting) {
      this.#waiting = null;
      waiting.reject(error);
      return;
    }
    this.#entries.push({ type: "error", error });
  }
}

class FakeControlSocket extends EventEmitter {
  readonly destroyed = false;
  readonly writable = true;
  readonly writes: Buffer[] = [];
  /** Records each write, then throws this error instead of completing it. */
  throwOnWrite: Error | null = null;

  write(packet: Buffer, callback?: (error?: Error | null) => void): boolean {
    this.writes.push(Buffer.from(packet));
    if (this.throwOnWrite) throw this.throwOnWrite;
    callback?.();
    return true;
  }
}

type FakeScrcpy = ScrcpySession & {
  readonly fakeControlSocket: FakeControlSocket;
  readonly closeCalls: number;
  pushFrame(frame: VideoPacket): void;
  endFrames(): void;
  failFrames(error: unknown): void;
};

function fakeScrcpy(
  serial = "emulator-5554",
  options: { meta?: Partial<ScrcpySession["meta"]> } = {},
): FakeScrcpy {
  const frames = new FrameFeed();
  const controlSocket = new FakeControlSocket();
  let settled = false;
  let closeCalls = 0;
  const session = {
    transport: "scrcpy",
    serial,
    protocol: 4,
    meta: {
      deviceName: "request-gates-device",
      codecId: "h264",
      width: 720,
      height: 1280,
      ...options.meta,
    },
    proc: new EventEmitter(),
    controlSocket,
    fakeControlSocket: controlSocket,
    readFrame: () => frames.read(),
    close() {
      closeCalls += 1;
      if (settled) return;
      settled = true;
      frames.push(null);
    },
    get closeCalls() {
      return closeCalls;
    },
    pushFrame(packet: VideoPacket) {
      if (settled) throw new Error("frame feed is already terminal");
      frames.push(packet);
    },
    endFrames() {
      if (settled) return;
      settled = true;
      frames.push(null);
    },
    failFrames(error: unknown) {
      if (settled) return;
      settled = true;
      frames.fail(error);
    },
  };
  return session as unknown as FakeScrcpy;
}

const INERT_RECOVERY_CLOCK: RecoveryWatchdogClock = {
  now: () => 1_000,
  setInterval: () => Symbol("recovery-timer"),
  clearInterval: () => {},
};

type UpgradeData = {
  id: number;
  frameMeta: boolean;
  context: unknown;
  handle?: unknown;
};

type CapturedHandlers = {
  /** The HTTP body ceiling startServer derived from its upload limits. */
  maxRequestBodySize?: number;
  fetch(
    request: Request,
    server: CapturedServer,
  ): Promise<Response | undefined>;
  websocket: {
    maxPayloadLength: number;
    open(socket: FakeWebSocket): void;
    message(socket: FakeWebSocket, message: string | Buffer): void;
    close(socket: FakeWebSocket): void;
  };
};

type CapturedServer = {
  port: number;
  hostname: string;
  upgradeResult: boolean;
  upgrades: UpgradeData[];
  stopArguments: boolean[];
  upgrade(request: Request, options: { data: UpgradeData }): boolean;
  stop(closeActiveConnections?: boolean): void;
};

type FakeWebSocket = {
  data: UpgradeData;
  sent: unknown[];
  closes: Array<{ code?: number; reason?: string }>;
  bufferedAmount: number;
  sendResult: number;
  throwOnSend: boolean;
  send(value: string | Buffer): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
};

function fakeWebSocket(
  data: UpgradeData,
  options: {
    bufferedAmount?: number;
    sendResult?: number;
    throwOnSend?: boolean;
  } = {},
): FakeWebSocket {
  const sent: unknown[] = [];
  const closes: Array<{ code?: number; reason?: string }> = [];
  return {
    data,
    sent,
    closes,
    bufferedAmount: options.bufferedAmount ?? 0,
    sendResult: options.sendResult ?? 1,
    throwOnSend: options.throwOnSend ?? false,
    send(value) {
      if (this.throwOnSend) throw new Error("injected websocket send failure");
      sent.push(typeof value === "string" ? JSON.parse(value) : value);
      return this.sendResult;
    },
    close(code, reason) {
      closes.push({ code, reason });
    },
    getBufferedAmount() {
      return this.bufferedAmount;
    },
  };
}

type Harness = {
  started: Awaited<ReturnType<typeof startServer>>;
  /** The first device's session; the one the server starts on. */
  session: FakeScrcpy;
  /** One fake scrcpy session per serial in `options.serials`. */
  sessions: Map<string, FakeScrcpy>;
  /** Each serial the harness's openScrcpy was asked for, in order. */
  openCalls: string[];
  server: CapturedServer;
  handlers: CapturedHandlers;
  request(path: string, init?: RequestInit): Promise<Response | undefined>;
  /** Upgrades `/ws` (plus `query`) and opens the socket on the server. */
  openWebSocket(
    options?: Parameters<typeof fakeWebSocket>[1] & { query?: string },
  ): Promise<FakeWebSocket>;
};

type HarnessOptions = Partial<ServerOpts> & {
  /**
   * The devices fake adb lists, each with its own fake scrcpy session. The
   * server starts on the first. Defaults to `[options.serial]`.
   */
  serials?: string[];
  /**
   * Prebuilt sessions instead of `serials`, for a test that also overrides
   * openScrcpy (to gate or fail an open) and needs the same sessions.
   */
  sessions?: FakeScrcpy[];
};

const activeServers: Array<Awaited<ReturnType<typeof startServer>>> = [];

/**
 * Stops every server the harness started. `tests/helpers/preload.ts` runs it
 * after each test: Bun attaches an `afterEach` registered in a shared module
 * only to the first test file that imports it.
 */
async function stopHarnesses(): Promise<void> {
  const servers = activeServers.splice(0);
  await Promise.allSettled(servers.map((server) => server.stop()));
}

async function createHarness(
  options: HarnessOptions = {},
  dependencyOverrides: ServerDependencies = {},
): Promise<Harness> {
  const {
    serials: requestedSerials,
    sessions: givenSessions,
    ...serverOptions
  } = options;
  const sessions = new Map(
    (
      givenSessions ??
      (requestedSerials ?? [options.serial ?? "emulator-5554"]).map((serial) =>
        fakeScrcpy(serial),
      )
    ).map((fake) => [fake.serial, fake]),
  );
  const serials = [...sessions.keys()];
  const session = sessions.get(serials[0]!)!;
  const openCalls: string[] = [];
  let handlers: CapturedHandlers | null = null;
  const server: CapturedServer = {
    port: options.port ?? 33_040,
    hostname: options.host ?? "127.0.0.1",
    upgradeResult: true,
    upgrades: [],
    stopArguments: [],
    upgrade(_request, upgradeOptions) {
      this.upgrades.push(upgradeOptions.data);
      return this.upgradeResult;
    },
    stop(closeActiveConnections = false) {
      this.stopArguments.push(closeActiveConnections);
    },
  };
  const serve = ((serveOptions: CapturedHandlers) => {
    handlers = serveOptions;
    return server;
  }) as unknown as typeof Bun.serve;
  const started = await startServer(
    {
      ...serverOptions,
      serial: options.serial ?? session.serial,
      port: options.port ?? server.port,
    },
    {
      log: () => {},
      openScrcpy: async (serial) => {
        openCalls.push(serial);
        const opened = sessions.get(serial);
        if (!opened) throw new Error(`no fake scrcpy session for ${serial}`);
        return opened;
      },
      // With explicit serials, fake adb lists exactly those devices. Without,
      // the real listing runs (tests stub `adb` on PATH for it).
      ...(requestedSerials || givenSessions
        ? {
            listDevices: async () =>
              serials.map((serial) => ({ serial, state: "device" })),
          }
        : {}),
      recoveryClock: INERT_RECOVERY_CLOCK,
      serve,
      ...dependencyOverrides,
    },
  );
  activeServers.push(started);
  if (!handlers) throw new Error("Bun.serve options were not captured");
  const capturedHandlers = handlers as CapturedHandlers;

  const request: Harness["request"] = async (path, init = {}) => {
    const headers = new Headers(init.headers);
    if (!headers.has("host")) {
      headers.set("host", `${server.hostname}:${server.port}`);
    }
    return capturedHandlers.fetch(
      new Request(`http://${server.hostname}:${server.port}${path}`, {
        ...init,
        headers,
      }),
      server,
    );
  };

  return {
    started,
    session,
    sessions,
    openCalls,
    server,
    handlers: capturedHandlers,
    request,
    async openWebSocket({ query = "", ...socketOptions } = {}) {
      const upgraded = await request(`/ws${query}`);
      if (upgraded !== undefined) {
        throw new Error(`websocket upgrade was refused with ${upgraded.status}`);
      }
      const data = server.upgrades.at(-1);
      if (!data) throw new Error("websocket upgrade data was not captured");
      const socket = fakeWebSocket(data, socketOptions);
      capturedHandlers.websocket.open(socket);
      return socket;
    },
  };
}

async function response(
  value: Promise<Response | undefined>,
): Promise<Response> {
  const result = await value;
  if (!result) throw new Error("expected an HTTP response");
  return result;
}

/** An HTTP call that must not be a WebSocket upgrade. */
function call(
  harness: Harness,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return response(harness.request(path, init));
}

type JsonResult = { status: number; headers: Headers; body: any };
type TextResult = { status: number; headers: Headers; body: string };

/** An HTTP call with its status and parsed JSON body. */
async function json(
  harness: Harness,
  path: string,
  init: RequestInit = {},
): Promise<JsonResult> {
  const res = await call(harness, path, init);
  return { status: res.status, headers: res.headers, body: await res.json() };
}

/** An HTTP call with its status and text body. */
async function text(
  harness: Harness,
  path: string,
  init: RequestInit = {},
): Promise<TextResult> {
  const res = await call(harness, path, init);
  return { status: res.status, headers: res.headers, body: await res.text() };
}

const JSON_HEADERS = { "content-type": "application/json" };

/** `RequestInit` that sends `body` as JSON; string bodies pass through raw. */
function jsonInit(body: unknown, init: RequestInit = {}): RequestInit {
  return {
    method: "POST",
    ...init,
    headers: {
      ...JSON_HEADERS,
      ...(init.headers as Record<string, string> | undefined),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

/** An unread JSON POST response, for callers that parse it themselves. */
function postJson(harness: Harness, path: string, body: unknown): Promise<Response> {
  return call(harness, path, {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
}

/** `/health` with its status and parsed body. */
function health(harness: Harness): Promise<JsonResult> {
  return json(harness, "/health");
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  message = "condition was not met before timeout",
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(message);
}

export {
  call,
  createHarness,
  fakeScrcpy,
  fakeWebSocket,
  health,
  INERT_RECOVERY_CLOCK,
  json,
  jsonInit,
  postJson,
  response,
  stopHarnesses,
  text,
  waitFor,
};
export type { JsonResult, TextResult };
export type { FakeScrcpy, FakeWebSocket, Harness, HarnessOptions };
