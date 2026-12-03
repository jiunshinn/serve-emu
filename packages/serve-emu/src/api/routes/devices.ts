import type {
  StreamQuality,
} from "../../shared/api-contracts.ts";
import type { ApiDependencies } from "../dependencies.ts";
import { ApiError } from "../api-error.ts";
import type { ApiRoute } from "../router.ts";
import {
  choice,
  deviceGet,
  deviceSet,
  jsonHandler,
  readObject,
} from "./device-route-helpers.ts";

export function deviceRoutes(): ApiRoute<ApiDependencies>[] {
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
    {
      method: "GET",
      path: "/api",
      handler: async ({ deps }) => {
        const { requestContext } = deps;
        return Response.json({
          generation: requestContext.generation,
          serial: requestContext.serial,
          device: requestContext.scrcpy.meta.deviceName,
          codec: requestContext.scrcpy.meta.codecId,
          size: {
            width: requestContext.screen.width,
            height: requestContext.screen.height,
          },
          status: requestContext.status,
          clients: requestContext.clients.size,
        });
      },
    },
    {
      method: "GET",
      path: "/api/devices",
      handler: jsonHandler(async (_req, deps) => {
        const { requestContext } = deps;
        const devices = await deps.runForPublishedContext(requestContext, () =>
          deps.listDevices(),
        );
        return Response.json({
          ok: true,
          currentSerial: requestContext.serial,
          devices: devices.map((device) => ({
            ...device,
            current: device.serial === requestContext.serial,
          })),
        });
      }),
    },
    {
      method: "GET",
      path: "/api/device-grid",
      handler: jsonHandler(async (_req, deps) =>
        Response.json(await deps.deviceGrid(deps.requestContext)),
      ),
    },
    {
      method: "POST",
      path: "/api/devices/select",
      handler: jsonHandler(async (req, deps) => {
        const { serial } = await readObject(req, deps, "select payload must be an object", false);
        if (typeof serial !== "string" || !serial.trim()) {
          throw new Error("serial is required");
        }
        return Response.json(await deps.switchSession(serial.trim()));
      }),
    },
    {
      method: "POST",
      path: "/api/avds/start",
      handler: jsonHandler(async (req, deps) => {
        const body = await readObject(req, deps, "start payload must be an object", false);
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
          throw new ApiError(400, "invalid_request", cause instanceof Error ? cause.message : "Invalid camera mode", { cause });
        }
        const select = body.select !== false;
        // Refuse before a cold boot that the switch would only throw away.
        if (select) deps.assertCanSwitch();
        // A client that gives up during a long cold boot does not cancel it:
        // agents often time out first and pick the emulator up later. The
        // server owns the launch and stops it when it stops.
        const launch = await deps.launchEmulator({ avd: avd.trim(), ...cameras });
        try {
          deps.sessions.assertPublished(deps.requestContext);
          if (!select) {
            return Response.json({ ok: true, serial: launch.serial, avd: avd.trim() });
          }
          return Response.json({
            ...(await deps.switchSession(launch.serial)),
            avd: avd.trim(),
          });
        } catch (err) {
          await launch.stop();
          throw err;
        }
      }),
    },
    {
      method: "POST",
      path: "/api/avds/stop",
      handler: jsonHandler(async (req, deps) => {
        const { requestContext, sessions } = deps;
        const body = await readObject(req, deps, "stop payload must be an object", false);
        let serial = typeof body.serial === "string" ? body.serial.trim() : "";
        if (!serial && typeof body.avd === "string" && body.avd.trim()) {
          const running = await deps.listActiveAvds();
          sessions.assertPublished(requestContext);
          serial = running.find((entry) => entry.avd === body.avd)?.serial ?? "";
        }
        if (!serial) throw new Error("serial or running avd is required");
        if (!/^emulator-\d+$/.test(serial)) {
          throw new Error(`${serial} is not an emulator`);
        }
        if (serial === requestContext.serial) {
          await sessions.stop(requestContext, "current emulator stopped", {
            byClient: true,
          });
        }
        await deps.killEmulator(serial);
        sessions.assertPublished(requestContext);
        return Response.json({ ok: true, serial });
      }),
    },
    {
      method: "GET",
      path: "/api/orientation",
      handler: deviceGet("orientation", (device, serial, signal) =>
        device.orientation(serial, signal),
      ),
    },
    {
      method: "POST",
      path: "/api/orientation",
      handler: deviceSet(
        "orientation",
        "orientation",
        choice(
          "orientation",
          ["auto", "portrait", "landscape"] as const,
          "orientation must be auto, portrait, or landscape",
        ),
        (device, serial, value, signal) =>
          device.setOrientation(serial, value, signal),
      ),
    },
    {
      method: "GET",
      path: "/api/night-mode",
      handler: deviceGet("nightMode", (device, serial, signal) =>
        device.nightMode(serial, signal),
      ),
    },
    {
      method: "POST",
      path: "/api/night-mode",
      handler: deviceSet(
        "nightMode",
        "night mode",
        choice(
          "mode",
          ["dark", "light", "auto"] as const,
          "mode must be dark, light, or auto",
        ),
        (device, serial, value, signal) =>
          device.setNightMode(serial, value, signal),
      ),
    },
    {
      method: "GET",
      path: "/api/font-scale",
      handler: deviceGet("fontScale", (device, serial, signal) =>
        device.fontScale(serial, signal),
      ),
    },
    {
      method: "POST",
      path: "/api/font-scale",
      handler: deviceSet(
        "fontScale",
        "font scale",
        (payload) => {
          const scale = Number(payload.scale);
          if (!Number.isFinite(scale) || scale < 0.7 || scale > 2) {
            throw new Error("scale must be a number between 0.7 and 2.0");
          }
          return scale;
        },
        (device, serial, value, signal) => device.setFontScale(serial, value, signal),
      ),
    },
    {
      method: "GET",
      path: "/api/network",
      handler: deviceGet("network", (device, serial, signal) =>
        device.network(serial, signal),
      ),
    },
    {
      method: "POST",
      path: "/api/network",
      handler: deviceSet(
        "network",
        "network",
        (payload) => {
          if (typeof payload.enabled !== "boolean") {
            throw new Error("enabled must be a boolean");
          }
          return payload.enabled;
        },
        (device, serial, value, signal) => device.setNetwork(serial, value, signal),
      ),
    },
    {
      method: "GET",
      path: "/api/stream-quality",
      handler: async ({ deps }) =>
        Response.json(deps.streamQuality(deps.requestContext)),
    },
    {
      method: "POST",
      path: "/api/stream-quality",
      handler: jsonHandler(async (req, deps) => {
        const payload = await readObject(req, deps, "stream quality payload must be an object", false);
        return Response.json(
          await deps.setStreamQuality(
            deps.requestContext,
            parseQualityPatch(payload),
          ),
        );
      }),
    },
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
