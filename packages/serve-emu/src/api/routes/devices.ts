import { getJson, postJson, objectPayload, settingRoutes, snapshot, type Route } from "./helpers.ts";

export function deviceRoutes(): Route[] {
  return [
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
    postJson("/api/avds/start", async (body, deps) => {
      const { requestContext, sessions, launchEmulator, switchSession } = deps;
      const payload = objectPayload(body, "start");
      const avd = typeof payload.avd === "string" ? payload.avd.trim() : "";
      if (!avd) throw new Error("avd is required");
      // The server owns the launch. A client timeout during a cold boot leaves it running.
      const launch = await launchEmulator({ avd });
      try {
        sessions.assertPublished(requestContext);
        if (payload.select !== false) {
          const switched = await switchSession(launch.serial);
          return Response.json({ ...switched, avd });
        }
      } catch (err) {
        await launch.stop();
        throw err;
      }
      return Response.json({ ok: true, serial: launch.serial, avd });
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
  ];
}
