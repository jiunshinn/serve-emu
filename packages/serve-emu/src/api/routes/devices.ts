import type { StreamQuality } from "../../shared/api-contracts.ts";
import { ApiError } from "../api-error.ts";
import { jsonHandler, getJson, postJson, objectPayload, settingRoutes, snapshot, type Route } from "./helpers.ts";

export function deviceRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: "/api/webcams",
      handler: jsonHandler(
        async (req, deps) =>
          Response.json({ ok: true, webcams: await deps.webcams(req.signal) }),
        "internal_error",
      ),
    },
    snapshot("/api", ({ generation, serial, scrcpy, screen, status, clients }) => ({
      generation,
      serial,
      device: scrcpy.meta.deviceName,
      codec: scrcpy.meta.codecId,
      size: { width: screen.width, height: screen.height },
      status,
      clients: clients.size,
    })),
    getJson("/api/devices", async ({ runForPublishedContext, requestContext, listDevices }) => {
      const devices = await runForPublishedContext(requestContext, () => listDevices());
      return {
        ok: true,
        currentSerial: requestContext.serial,
        devices: devices.map((device) => ({
          ...device,
          current: device.serial === requestContext.serial,
        })),
      };
    }),
    getJson("/api/device-grid", ({ deviceGrid, requestContext }) => deviceGrid(requestContext)),
    postJson("/api/devices/select", async (body, { switchSession }) => {
      const { serial } = objectPayload(body, "select");
      if (typeof serial !== "string" || !serial.trim()) throw new Error("serial is required");
      return Response.json(await switchSession(serial.trim()));
    }, { session: "published" }),
    postJson("/api/avds/start", async (payload, deps) => {
      const body = objectPayload(payload, "start");
      const { avd } = body;
      if (typeof avd !== "string" || !avd.trim()) throw new Error("avd is required");
      const cameras: { cameraBack?: string; cameraFront?: string } = {};
      for (const key of ["cameraBack", "cameraFront"] as const) {
        const value = body[key];
        if (value === undefined) continue;
        if (typeof value !== "string") {
          throw new ApiError(400, "invalid_request", `${key} must be a string`);
        }
        cameras[key] = value;
      }
      try {
        deps.validateCameras(cameras);
      } catch (cause) {
        throw new ApiError(
          400,
          "invalid_request",
          cause instanceof Error ? cause.message : "Invalid camera mode",
          { cause },
        );
      }
      const select = body.select !== false;
      // Refuse before a cold boot that the switch would only throw away.
      if (select) deps.assertCanSwitch();
      // A client that gives up during a long cold boot does not cancel it:
      // agents often time out first and pick the emulator up later. The
      // server owns the launch and stops it when it stops.
      const launch = await deps.launchEmulator({ avd: avd.trim(), ...cameras });
      if (!select) {
        return Response.json({ ok: true, serial: launch.serial, avd: avd.trim() });
      }
      try {
        deps.sessions.assertPublished(deps.requestContext);
        return Response.json({
          ...(await deps.switchSession(launch.serial)),
          avd: avd.trim(),
        });
      } catch (err) {
        await launch.stop();
        throw err;
      }
    }, { session: "published" }),
    postJson("/api/avds/stop", async (body, deps) => {
      const { requestContext, sessions, listActiveAvds, killEmulator } = deps;
      const payload = objectPayload(body, "stop");
      let serial = typeof payload.serial === "string" ? payload.serial.trim() : "";
      if (!serial && typeof payload.avd === "string" && payload.avd.trim()) {
        const running = await listActiveAvds();
        sessions.assertPublished(requestContext);
        serial = running.find((item) => item.avd === payload.avd)?.serial ?? "";
      }
      if (!serial) throw new Error("serial or running avd is required");
      if (!/^emulator-\d+$/.test(serial)) throw new Error(`${serial} is not an emulator`);
      if (serial === requestContext.serial) {
        await sessions.stop(requestContext, "current emulator stopped", { byClient: true });
      }
      await killEmulator(serial);
      sessions.assertPublished(requestContext);
      return Response.json({ ok: true, serial });
    }, { session: "published" }),
    ...settingRoutes("/api/orientation", "orientation", ({ orientation }, { device }) => {
      if (orientation !== "auto" && orientation !== "portrait" && orientation !== "landscape") {
        throw new Error("orientation must be auto, portrait, or landscape");
      }
      return ({ serial }, signal) => device.setOrientation(serial, orientation, signal);
    }),
    ...settingRoutes("/api/night-mode", "nightMode", ({ mode }, { device }) => {
      if (mode !== "dark" && mode !== "light" && mode !== "auto") {
        throw new Error("mode must be dark, light, or auto");
      }
      return ({ serial }, signal) => device.setNightMode(serial, mode, signal);
    }),
    ...settingRoutes("/api/font-scale", "fontScale", (payload, { device }) => {
      const scale = Number(payload.scale);
      if (!Number.isFinite(scale) || scale < 0.7 || scale > 2) {
        throw new Error("scale must be a number between 0.7 and 2.0");
      }
      return ({ serial }, signal) => device.setFontScale(serial, scale, signal);
    }),
    ...settingRoutes("/api/network", "network", ({ enabled }, { device }) => {
      if (typeof enabled !== "boolean") throw new Error("enabled must be a boolean");
      return ({ serial }, signal) => device.setNetwork(serial, enabled, signal);
    }),
    {
      method: "GET",
      path: "/api/stream-quality",
      handler: ({ deps }) => Response.json(deps.streamQuality(deps.requestContext)),
    },
    postJson("/api/stream-quality", async (payload, deps) => {
      const patch = parseQualityPatch(objectPayload(payload, "stream quality"));
      return Response.json(await deps.setStreamQuality(deps.requestContext, patch));
    }, { session: "published" }),
  ];
}

/** Inclusive bounds for each stream quality field. */
const QUALITY_LIMITS = {
  maxSize: [0, 8192],
  maxFps: [1, 120],
  bitRate: [100_000, 100_000_000],
} as const satisfies Record<keyof StreamQuality, readonly [number, number]>;

function parseQualityPatch(body: Record<string, unknown>): Partial<StreamQuality> {
  const patch: Partial<StreamQuality> = {};
  for (const key of Object.keys(body)) {
    if (!(key in QUALITY_LIMITS)) throw new Error(`unknown stream quality field ${key}`);
    const name = key as keyof StreamQuality;
    const [min, max] = QUALITY_LIMITS[name];
    const value = body[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${name} must be an integer from ${min} to ${max}`);
    }
    patch[name] = value;
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("set at least one of maxSize, maxFps, or bitRate");
  }
  return patch;
}
