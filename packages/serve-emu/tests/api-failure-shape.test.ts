import { describe, expect, test } from "bun:test";
import { AppManagementError } from "../src/app-management.ts";
import { CommandFailureError } from "../src/command-failure.ts";
import { parseApiFailure, type ApiErrorCode } from "../src/shared/api-contracts.ts";
import { createHarness, response } from "./helpers/server-harness.ts";

const ORIGIN = "http://127.0.0.1:33040";
const json = (body: unknown, init: RequestInit = {}): RequestInit => ({
  method: "POST",
  ...init,
  headers: { "content-type": "application/json", origin: ORIGIN, ...(init.headers as Record<string, string>) },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

type Case = readonly [name: string, status: number, code: ApiErrorCode, run: () => Promise<Response>];

const cases: Case[] = [
  ["invalid input", 400, "invalid_request",
    async () => response((await createHarness()).request("/api/tap", json({ x: "left", y: 0.5 })))],
  ["malformed JSON", 400, "invalid_json",
    async () => response((await createHarness()).request("/api/tap", json("{")))],
  ["oversized body", 413, "payload_too_large",
    async () => response((await createHarness()).request("/api/tap", json({ x: 0.5, y: 0.5, pad: "x".repeat(9_000) })))],
  ["unknown route", 404, "not_found",
    async () => response((await createHarness()).request("/api/nope"))],
  ["wrong method", 405, "method_not_allowed",
    async () => response((await createHarness()).request("/api/tap", { method: "DELETE", headers: { origin: ORIGIN } }))],
  ["missing token", 401, "unauthorized",
    async () => response((await createHarness({ token: "secret" })).request("/api/health-check"))],
  ["cross-origin mutation", 403, "forbidden",
    async () => response((await createHarness()).request("/api/tap", json({ x: 0.5, y: 0.5 }, { headers: { origin: "https://evil.example" } })))],
  ["ended device session", 409, "conflict",
    async () => {
      const h = await createHarness();
      h.session.endFrames();
      for (let turn = 0; turn < 50 && h.started.session !== null; turn++) await Promise.resolve();
      return response(h.request("/api/route/control", json({ action: "stop" })));
    }],
  ["adb failure", 502, "downstream_failure",
    async () => mediaImportFailure(new AppManagementError("adb-failed", "adb: error: failed to copy '/tmp/x' to '/sdcard/Pictures/x'"))],
  ["adb timeout", 504, "downstream_timeout",
    async () => mediaImportFailure(new AppManagementError("adb-timeout", "adb push '/tmp/x' timed out"))],
  ["emulator boot failure", 502, "downstream_failure",
    async () => {
      const h = await createHarness({}, {
        startEmulator: async () => {
          throw new CommandFailureError("emulator-failed", "Timed out waiting for emulator-5556 to boot.");
        },
      });
      return response(h.request("/api/avds/start", json({ avd: "Pixel_8" })));
    }],
];

/** Imports a PNG through multipart with a failing media import. */
async function mediaImportFailure(error: Error): Promise<Response> {
  const h = await createHarness({}, {
    importMediaFile: async () => {
      throw error;
    },
  });
  const form = new FormData();
  form.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "x.png", { type: "image/png" }));
  return response(h.request("/api/files/import", { method: "POST", body: form, headers: { origin: ORIGIN } }));
}

describe("every /api failure uses the documented ApiFailure shape", () => {
  test.each(cases)("%s", async (_name, status, code, run) => {
    const result = await run();
    expect(result.status).toBe(status);
    const failure = parseApiFailure(await result.json());
    expect(failure.error.code).toBe(code);
    expect(failure.error.message).not.toContain("/tmp/");
  });
});
