import { describe, expect, test } from "bun:test";
import { API_ERROR_STATUS } from "../src/api/api-error.ts";
import { createDeviceService } from "../src/device-service.ts";
import type { ExecResult } from "../src/exec.ts";
import { createApiRoutes } from "../src/api/routes/index.ts";
import {
  API_ERROR_CODES,
  API_SUCCESS_PARSERS,
  type ApiErrorCode,
} from "../src/shared/api-contracts.ts";
import { createHarness, json, response } from "./helpers/server-harness.ts";

// Every check here is derived from the registered routes, so a new endpoint in
// src/api/routes/* is covered without editing this file.

const routes = createApiRoutes();
const CHECKED_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function methodsByPath(): Map<string, Set<string>> {
  const byPath = new Map<string, Set<string>>();
  for (const route of routes) {
    const methods = byPath.get(route.path) ?? new Set<string>();
    methods.add(route.method);
    byPath.set(route.path, methods);
  }
  return byPath;
}

async function emptyAdb(): Promise<ExecResult<string>> {
  return { status: 0, signal: null, stdout: "", stderr: "", timedOut: false, error: null };
}

describe("API surface derived from the route table", () => {
  test("every route has one shared success parser for the UI client", () => {
    const registered = routes.map((route) => `${route.method} ${route.path}`).sort();
    const parsers = Object.entries(API_SUCCESS_PARSERS)
      .flatMap(([path, methods]) => Object.keys(methods).map((method) => `${method} ${path}`))
      .sort();
    expect(
      parsers,
      "API_SUCCESS_PARSERS in src/shared/api-contracts.ts must list exactly the registered routes",
    ).toEqual(registered);
  });

  test("every route path answers unregistered methods with 405 and Allow", async () => {
    const harness = await createHarness();
    for (const [path, methods] of methodsByPath()) {
      for (const method of CHECKED_METHODS.filter((m) => !methods.has(m))) {
        const where = `${method} ${path}`;
        const result = await json(harness, path, { method });
        expect(result.status, where).toBe(405);
        expect(result.body, where).toMatchObject({
          ok: false,
          error: { code: "method_not_allowed" },
        });
        expect(result.headers.get("allow")?.split(", ").sort(), where).toEqual(
          [...methods].sort(),
        );
      }
    }
  });

  test("no route echoes the access token in its headers or body", async () => {
    const token = "leak-canary-7f3a";
    const harness = await createHarness(
      { token },
      {
        deviceService: createDeviceService({ execText: emptyAdb as never }),
        avds: { catalog: async () => ({ ok: true, profiles: [], images: [] }) as never, create: async () => ({ name: "x" }) as never },
        listWebcams: async () => [],
        loadAccessibility: async () => ({ ok: true, capturedAt: new Date(0).toISOString(), nodes: [] }),
      },
    );
    const origin = "http://127.0.0.1:33040";
    for (const route of routes) {
      const where = `${route.method} ${route.path}`;
      const init: RequestInit =
        route.method === "GET"
          ? { headers: { authorization: `Bearer ${token}` } }
          : {
              method: route.method,
              headers: {
                authorization: `Bearer ${token}`,
                origin,
                "content-type": "application/json",
              },
              body: "{}",
            };
      const res = await response(harness.request(route.path, init));
      for (const [name, value] of res.headers) {
        expect(`${name}: ${value}`, where).not.toContain(token);
      }
      if (res.headers.get("content-type")?.includes("text/event-stream")) {
        await res.body?.cancel();
        continue;
      }
      expect(await res.text(), where).not.toContain(token);
    }
  });

  test("every mutating route answers malformed or empty JSON with a structured non-500 API error", async () => {
    const harness = await createHarness(
      {},
      {
        deviceService: createDeviceService({ execText: emptyAdb as never }),
        avds: {
          catalog: async () => ({ ok: true, profiles: [], images: [] }) as never,
          create: async () => ({ name: "x" }) as never,
        },
        listWebcams: async () => [],
        loadAccessibility: async () => ({
          ok: true,
          capturedAt: new Date(0).toISOString(),
          nodes: [],
        }),
      },
    );
    const validCodes = new Set<string>(API_ERROR_CODES);
    for (const route of routes) {
      if (route.method === "GET") continue;
      for (const [label, body] of [
        ["malformed JSON", "{"],
        ["empty JSON", "{}"],
      ] as const) {
        const where = `${route.method} ${route.path} (${label})`;
        const res = await response(
          harness.request(route.path, {
            method: route.method,
            headers: { "content-type": "application/json" },
            body,
          }),
        );
        if (res.status < 400) continue;
        expect(res.status, `${where} must not fall through to 500`).not.toBe(500);
        const payload = (await res.json()) as {
          ok?: unknown;
          error?: { code?: unknown; message?: unknown };
        };
        expect(payload.ok, where).toBe(false);
        expect(typeof payload.error?.code, where).toBe("string");
        expect(validCodes.has(payload.error?.code as string), where).toBe(true);
        expect(
          res.status,
          `${where} HTTP status must match API_ERROR_STATUS[code]`,
        ).toBe(API_ERROR_STATUS[payload.error?.code as ApiErrorCode]);
        expect(typeof payload.error?.message, where).toBe("string");
        expect((payload.error?.message as string).length, where).toBeGreaterThan(0);
      }
    }
  });
});
