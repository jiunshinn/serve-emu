import { readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  adbCommandFailure,
  adbSucceeded,
  runAdb,
  throwIfAdbAborted,
  type AdbDeps,
} from "./adb-command.ts";
import { CommandFailureError } from "./command-failure.ts";

export type { GeoFix } from "./shared/api-contracts.ts";
import type { GeoFix } from "./shared/api-contracts.ts";

function finiteNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

function optionalNumber(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return finiteNumber(value, name);
}

function optionalInteger(value: unknown, name: string): number | undefined {
  const n = optionalNumber(value, name);
  if (n === undefined) return undefined;
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

function decimal(value: number): string {
  return String(Number(value.toFixed(7)));
}

function geoFixArgs(serial: string, fix: GeoFix): string[] {
  if (!/^emulator-\d+$/.test(serial)) {
    throw new Error("location control is currently supported for Android Emulator serials only");
  }

  const args = [
    "emu",
    "geo",
    "fix",
    decimal(fix.longitude),
    decimal(fix.latitude),
  ];
  if (fix.altitude !== undefined || fix.satellites !== undefined || fix.velocity !== undefined) {
    args.push(decimal(fix.altitude ?? 0));
  }
  if (fix.satellites !== undefined || fix.velocity !== undefined) {
    args.push(String(fix.satellites ?? 1));
  }
  if (fix.velocity !== undefined) args.push(decimal(fix.velocity));
  return args;
}

function assertGeoFixOutput(status: number | null, output: string): void {
  if (status !== 0 || /^KO\b/.test(output)) {
    throw new CommandFailureError(
      "adb-failed",
      "adb emu geo fix failed",
      output || "unknown error",
    );
  }
}

export function parseGeoFix(value: unknown): GeoFix {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("location payload must be an object");
  }
  const record = value as Record<string, unknown>;
  const latitude = finiteNumber(record.latitude, "latitude");
  const longitude = finiteNumber(record.longitude, "longitude");
  const altitude = optionalNumber(record.altitude, "altitude");
  const satellites = optionalInteger(record.satellites, "satellites");
  const velocity = optionalNumber(record.velocity, "velocity");

  if (latitude < -90 || latitude > 90) throw new Error("latitude must be between -90 and 90");
  if (longitude < -180 || longitude > 180) throw new Error("longitude must be between -180 and 180");
  if (altitude !== undefined && (altitude < -1000 || altitude > 100000)) {
    throw new Error("altitude must be between -1000 and 100000");
  }
  if (satellites !== undefined && (satellites < 1 || satellites > 12)) {
    throw new Error("satellites must be between 1 and 12");
  }
  if (velocity !== undefined && (velocity < 0 || velocity > 1000)) {
    throw new Error("velocity must be between 0 and 1000");
  }

  return { latitude, longitude, altitude, satellites, velocity };
}

const CONSOLE_IDLE_MS = 30_000;
const CONSOLE_TIMEOUT_MS = 2_000;

let cachedConsoleToken: string | null | undefined;
async function readConsoleAuthToken(): Promise<string | null> {
  if (cachedConsoleToken !== undefined) return cachedConsoleToken;
  try {
    const raw = (await readFile(join(homedir(), ".emulator_console_auth_token"), "utf8")).trim();
    cachedConsoleToken = raw && !/[\r\n\0]/.test(raw) ? raw : null;
  } catch {
    cachedConsoleToken = null;
  }
  return cachedConsoleToken;
}

class EmulatorConsoleClient {
  readonly #port: number;
  #socket: Socket | null = null;
  #buffer = "";
  #ready: Promise<void> | null = null;
  #chain: Promise<unknown> = Promise.resolve();
  #idleTimer: ReturnType<typeof setTimeout> | null = null;
  #waiter: { resolve: (reply: string) => void; reject: (err: Error) => void } | null = null;

  constructor(port: number) {
    this.#port = port;
  }

  sendGeoFix(command: string, signal?: AbortSignal): Promise<string> {
    const run = this.#chain.then(() => this.#execute(command, signal));
    this.#chain = run.catch(() => {});
    return run;
  }

  #resetIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => this.#close(), CONSOLE_IDLE_MS);
    this.#idleTimer.unref?.();
  }

  #close(error?: Error): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const waiter = this.#waiter;
    this.#waiter = null;
    if (waiter) waiter.reject(error ?? new Error("emulator console closed"));
    const socket = this.#socket;
    this.#socket = null;
    this.#ready = null;
    this.#buffer = "";
    socket?.destroy();
  }

  #readResponse(signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("location update aborted"));
        return;
      }
      const timer = setTimeout(() => {
        this.#close(new Error("emulator console timed out"));
      }, CONSOLE_TIMEOUT_MS);
      const onAbort = () => {
        this.#close(new Error("location update aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const settle = (fn: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#waiter = null;
        fn();
      };
      this.#waiter = {
        resolve: (reply) => settle(() => resolve(reply)),
        reject: (err) => settle(() => reject(err)),
      };
      this.#tryFlushResponse();
    });
  }

  #tryFlushResponse(): void {
    if (!this.#waiter) return;
    const match = /(?:^|\r?\n)(OK|KO:[^\r\n]*)\r?\n/.exec(this.#buffer);
    if (!match) return;
    const end = match.index + match[0].length;
    const reply = match[1]!;
    this.#buffer = this.#buffer.slice(end);
    this.#waiter.resolve(reply);
  }

  async #ensureConnected(signal?: AbortSignal): Promise<Socket> {
    if (this.#socket && !this.#socket.destroyed && this.#ready) {
      await this.#ready;
      if (this.#socket && !this.#socket.destroyed) return this.#socket;
    }
    const connectPromise = (async () => {
      const socket = createConnection({ host: "127.0.0.1", port: this.#port });
      socket.setNoDelay(true);
      socket.setEncoding("utf8");
      this.#socket = socket;
      this.#buffer = "";
      socket.on("data", (chunk: string) => {
        this.#buffer += chunk;
        this.#tryFlushResponse();
      });
      socket.on("error", (err) => this.#close(err));
      socket.on("close", () => this.#close());
      await new Promise<void>((resolve, reject) => {
        const onConnect = () => {
          socket.off("error", onError);
          resolve();
        };
        const onError = (err: Error) => {
          socket.off("connect", onConnect);
          reject(err);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
      // Read initial banner terminating in OK.
      const banner = await this.#readResponse(signal);
      if (banner.startsWith("KO")) throw new Error(banner);
      const token = await readConsoleAuthToken();
      if (token) {
        socket.write(`auth ${token}\n`);
        const authReply = await this.#readResponse(signal);
        if (authReply.startsWith("KO")) throw new Error(authReply);
      }
    })();
    this.#ready = connectPromise;
    try {
      await connectPromise;
      return this.#socket!;
    } catch (err) {
      this.#close(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  async #execute(command: string, signal?: AbortSignal): Promise<string> {
    const socket = await this.#ensureConnected(signal);
    const pending = this.#readResponse(signal);
    socket.write(`${command}\n`);
    const reply = await pending;
    this.#resetIdle();
    return reply;
  }
}

const consoleClients = new Map<number, EmulatorConsoleClient>();

function consoleClientFor(serial: string): EmulatorConsoleClient | null {
  const match = /^emulator-(\d+)$/.exec(serial);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  let client = consoleClients.get(port);
  if (!client) {
    client = new EmulatorConsoleClient(port);
    consoleClients.set(port, client);
  }
  return client;
}

export async function setEmulatorLocationAsync(
  serial: string,
  fix: GeoFix,
  deps: AdbDeps = {},
): Promise<void> {
  throwIfAdbAborted(deps.signal, "location update aborted");
  const args = geoFixArgs(serial, fix);
  if (!deps.execText) {
    const consoleClient = consoleClientFor(serial);
    if (consoleClient) {
      try {
        // Strip leading "emu" — the console socket expects `geo fix ...` directly.
        const reply = await consoleClient.sendGeoFix(args.slice(1).join(" "), deps.signal);
        throwIfAdbAborted(deps.signal, "location update aborted");
        assertGeoFixOutput(0, reply);
        return;
      } catch (error) {
        if (error instanceof CommandFailureError) throw error;
        throwIfAdbAborted(deps.signal, "location update aborted");
        // Fall back transparently to `adb emu geo fix` if the direct console
        // socket is unavailable or uses a non-default auth configuration.
      }
    }
  }
  const result = await runAdb(serial, args, {
    timeout: 5_000,
    maxBuffer: 64 * 1024,
    lane: "interactive",
    signal: deps.signal,
    execText: deps.execText,
  });
  throwIfAdbAborted(deps.signal, "location update aborted");
  if (!adbSucceeded(result)) throw adbCommandFailure("adb emu geo fix", result);
  // The emulator console answers `KO: …` on a successful adb exit.
  assertGeoFixOutput(result.status, `${result.stdout}${result.stderr}`.trim());
}
