import { describe, expect, test } from "bun:test";
import {
  API_ERROR_CODES,
  API_SUCCESS_PARSERS,
  isApiFailure,
  parseApiFailure,
  parseApiResponse,
  parseDeviceGridResponse,
  parseHealthResponse,
  parseLogcatEventJson,
  type ApiPath,
  type ApiRequest,
  type ApiResponse,
} from "../src/shared/api-contracts.ts";
import { healthResponse, routeSnapshot } from "./api-fixtures.ts";

describe("API contracts", () => {
  test("accepts every stable failure code and rejects drift", () => {
    for (const code of API_ERROR_CODES) {
      expect(parseApiFailure({ ok: false, error: { code, message: "safe" } })).toEqual({
        ok: false,
        error: { code, message: "safe" },
      });
    }
    expect(isApiFailure({ ok: false, error: { code: "bad_request", message: "old" } })).toBe(false);
    expect(() => parseApiFailure({ ok: false, error: "legacy" })).toThrow("invalid API failure");
  });

  test("validates required device-grid fields", () => {
    const response = parseDeviceGridResponse({
      ok: true,
      currentSerial: "emulator-5554",
      sessionStatus: "streaming",
      devices: [
        {
          id: "device:emulator-5554",
          kind: "emulator",
          serial: "emulator-5554",
          avd: "Pixel_8",
          name: "Pixel_8",
          state: "device",
          current: true,
          canSelect: true,
          canStart: false,
          canStop: true,
        },
      ],
    });
    expect(response.devices[0]?.current).toBe(true);
    expect(() => parseDeviceGridResponse({ ok: true, devices: [] })).toThrow("currentSerial");
  });

  test("the endpoint parser registry validates mutations and failures", () => {
    expect(parseApiResponse("/api/apps/launch", "POST", { ok: true, output: "started" })).toEqual({
      ok: true,
      output: "started",
    });
    expect(parseApiResponse("/api/route", "POST", { ok: true, route: routeSnapshot })).toEqual({
      ok: true,
      route: routeSnapshot,
    });
    expect(
      parseApiResponse("/api/network", "GET", {
        ok: false,
        error: { code: "downstream_failure", message: "adb unavailable" },
      }),
    ).toEqual({
      ok: false,
      error: { code: "downstream_failure", message: "adb unavailable" },
    });
    expect(() => parseApiResponse("/api/apps/launch", "POST", { ok: true })).toThrow("output");
  });

  test("request/response lookup types stay endpoint-specific", () => {
    const request: ApiRequest<"/api/location", "POST"> = {
      latitude: 51.5072,
      longitude: -0.1276,
    };
    const response: ApiResponse<"/api/tap", "POST"> = { ok: true };
    const paths: Record<ApiPath, true> = Object.fromEntries(
      Object.keys(API_SUCCESS_PARSERS).map((path) => [path, true]),
    ) as Record<ApiPath, true>;
    expect(request.latitude).toBe(51.5072);
    expect(response.ok).toBe(true);
    expect(Object.keys(paths).length).toBe(40);
  });

  test("validates health and logcat network boundaries without casts", () => {
    const health = healthResponse;
    expect(parseHealthResponse(health).generation).toBe(3);
    expect(() => parseHealthResponse({ ...health, clientsDetail: [{}] })).toThrow(
      "clientsDetail[0].id",
    );
    expect(() => parseHealthResponse({ ...health, generation: -1 })).toThrow(
      "non-negative safe integer",
    );
    expect(() => parseHealthResponse({ ...health, generation: undefined })).toThrow(
      "health response.generation",
    );
    expect(
      parseLogcatEventJson(
        "logs",
        JSON.stringify({
          lines: [{ line: "Activity started", at: health.startedAt }],
          dropped: 0,
          totalDropped: 0,
          sourceDropped: 0,
        }),
      ).lines,
    ).toEqual([{ line: "Activity started", at: health.startedAt }]);
    expect(() => parseLogcatEventJson("ready", '{"batchIntervalMs":100}')).toThrow(
      "serial",
    );
  });
});
