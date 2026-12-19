import { describe, expect, test } from "bun:test";
import { isServicePath, splitDevicePath } from "../src/server/device-path.ts";
import type { DeviceContext } from "../src/server/types.ts";
import { deferred } from "./helpers/deferred.ts";
import {
  createHarness,
  fakeScrcpy,
  fakeWebSocket,
  postJson,
  response,
  waitFor,
  type FakeScrcpy,
} from "./helpers/server-harness.ts";

/** Fresh fake scrcpy per open, so a prefixed stream never shares one. */
async function multiDeviceHarness(
  options: Parameters<typeof createHarness>[0] = {},
  overrides: Parameters<typeof createHarness>[1] = {},
) {
  const opened: FakeScrcpy[] = [];
  const h = await createHarness(
    { serials: ["A", "B", "C"], ...options },
    {
      openScrcpy: async (serial) => {
        const session = fakeScrcpy(serial);
        opened.push(session);
        return session;
      },
      ...overrides,
    },
  );
  const opensOf = (serial: string) => opened.filter((s) => s.serial === serial);
  return { ...h, opened, opensOf };
}

async function json(value: Promise<Response | undefined>) {
  const res = await response(value);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("device path prefix", () => {
  test("splits /d/<serial>/ and decodes the serial", () => {
    expect(splitDevicePath("/health")).toEqual({ serial: null, path: "/health" });
    expect(splitDevicePath("/d/emulator-5556/api/tap")).toEqual({
      serial: "emulator-5556",
      path: "/api/tap",
    });
    expect(splitDevicePath("/d/10.0.0.2%3A5555/ws")).toEqual({
      serial: "10.0.0.2:5555",
      path: "/ws",
    });
    expect(splitDevicePath("/d/A")).toEqual({ serial: "A", path: "/" });
    expect(splitDevicePath("/d//health")).toBeNull();
    expect(splitDevicePath("/d/%E0/health")).toBeNull();
    expect(splitDevicePath("/d/a%2Fb/health")).toBeNull();
  });

  test("treats prefixed /api, /health, and /ws as service paths", () => {
    for (const path of ["/d/A/api", "/d/A/api/tap", "/d/A/health", "/d/A/ws", "/api/x"]) {
      expect(isServicePath(path)).toBe(true);
    }
    for (const path of ["/d/A/", "/d/A/index.html", "/apix", "/"]) {
      expect(isServicePath(path)).toBe(false);
    }
  });
});

describe("startServer multi-device routing", () => {
  test("opens a prefixed device on first use and leaves the selected one alone", async () => {
    const h = await multiDeviceHarness();
    const pinned = await json(h.request("/d/B/health"));
    expect(pinned.status).toBe(200);
    expect(pinned.body.serial).toBe("B");
    expect(h.opensOf("B")).toHaveLength(1);

    const again = await json(h.request("/d/B/api/devices"));
    expect(again.body.currentSerial).toBe("B");
    expect(h.opensOf("B")).toHaveLength(1);

    const selected = await json(h.request("/health"));
    expect(selected.body.serial).toBe("A");
    // The selected device's own prefix reaches the selected stream.
    expect((await json(h.request("/d/A/health"))).body.generation).toBe(
      selected.body.generation,
    );
    expect(h.opensOf("A")).toHaveLength(1);
    expect(pinned.body.generation).not.toBe(selected.body.generation);
  });

  test("binds a prefixed WebSocket to that device", async () => {
    const h = await multiDeviceHarness();
    expect(await h.request("/d/B/ws?frame-meta=1")).toBeUndefined();
    const data = h.server.upgrades.at(-1)!;
    const context = data.context as DeviceContext;
    expect(context.serial).toBe("B");
    expect(data.frameMeta).toBe(true);
    const socket = fakeWebSocket(data);
    h.handlers.websocket.open(socket);
    expect(context.clients.size).toBe(1);
    h.handlers.websocket.close(socket);
    expect(context.clients.size).toBe(0);
  });

  test("rejects unknown serials, malformed prefixes, and prefixed UI assets", async () => {
    const h = await multiDeviceHarness();
    const unknown = await json(h.request("/d/Z/health"));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error).toMatchObject({ code: "not_found", reason: "unknown-device" });
    expect((await response(h.request("/d/%E0/health"))).status).toBe(404);
    expect((await response(h.request("/d/B/assets/app.js"))).status).toBe(404);
    expect(h.opensOf("B")).toHaveLength(0);
  });

  test("caps open devices at maxDevices", async () => {
    const h = await multiDeviceHarness({ maxDevices: 2 });
    expect((await response(h.request("/d/B/health"))).status).toBe(200);
    const limited = await json(h.request("/d/C/health"));
    expect(limited.status).toBe(503);
    expect(limited.body.error).toMatchObject({
      code: "service_unavailable",
      reason: "device-limit",
    });
    expect(h.opensOf("C")).toHaveLength(0);
  });

  test("rejects a non-positive maxDevices", async () => {
    await expect(multiDeviceHarness({ maxDevices: 0 })).rejects.toThrow(
      "maxDevices must be a positive integer",
    );
  });

  test("reports a failed open as 503 and retries on the next request", async () => {
    let fail = true;
    const h = await createHarness(
      { serials: ["A", "B"] },
      {
        openScrcpy: async (serial) => {
          if (serial === "B" && fail) throw new Error("scrcpy exploded");
          return fakeScrcpy(serial);
        },
      },
    );
    const failed = await json(h.request("/d/B/health"));
    expect(failed.status).toBe(503);
    expect(failed.body.error).toMatchObject({ reason: "device-open-failed" });
    expect(JSON.stringify(failed.body)).not.toContain("exploded");
    fail = false;
    expect((await response(h.request("/d/B/health"))).status).toBe(200);
  });

  for (const serial of ["A", "B"]) {
    test(`/d/${serial} cannot switch devices or boot a device for selection`, async () => {
      const launched: string[] = [];
      const h = await multiDeviceHarness({}, {
        startEmulator: async (opts) => {
          launched.push(opts.avd);
          return { serial: "C", proc: null, ownsProcess: false, stop: async () => {} };
        },
      });
      const api = `/d/${serial}/api`;
      for (const [path, body] of [
        ["devices/select", { serial: "C" }],
        ["avds/start", { avd: "pixel" }],
        ["avds/start", { avd: "pixel", select: true }],
      ] as const) {
        const res = await json(postJson(h, `${api}/${path}`, body));
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({ code: "conflict", reason: "device-pinned" });
      }
      expect(launched).toEqual([]);
      const started = await json(postJson(h, `${api}/avds/start`, { avd: "pixel", select: false }));
      expect(started.status).toBe(200);
      expect(launched).toEqual(["pixel"]);
      expect(h.started.deviceSerial).toBe("A");
      expect(h.opensOf("C")).toHaveLength(0);
    });
  }

  test("a pinned emulator releases its own slot after stop and can reopen", async () => {
    const serial = "emulator-5556";
    const other = "emulator-5558";
    const killed: string[] = [];
    const h = await multiDeviceHarness(
      { serials: ["emulator-5554", serial, other], maxDevices: 2 },
      { stopEmulator: async (target) => { killed.push(target); } },
    );
    const stop = (target: string) => postJson(h, `/d/${target}/api/avds/stop`, { serial: target });
    const first = await json(h.request(`/d/${serial}/health`));
    expect(first.status).toBe(200);
    expect((await stop(serial)).status).toBe(200);
    expect(h.opensOf(serial)[0]!.closeCalls).toBe(1);
    expect((await json(h.request(`/d/${other}/health`))).status).toBe(200);
    expect((await stop(other)).status).toBe(200);
    expect(killed).toEqual([serial, other]);
    const reopened = await json(h.request(`/d/${serial}/health`));
    expect(reopened.status).toBe(200);
    expect(reopened.body.generation).not.toBe(first.body.generation);
    expect(h.opensOf(serial)).toHaveLength(2);
  });

  test("stopping an emulator through another prefix stops its streams", async () => {
    const killed: string[] = [];
    const h = await multiDeviceHarness(
      { serials: ["emulator-5554", "emulator-5556", "emulator-5558"] },
      {
        stopEmulator: async (serial) => {
          killed.push(serial);
        },
      },
    );
    const stopVia = (prefix: string, serial: string) =>
      postJson(h, `${prefix}/api/avds/stop`, { serial });
    await response(h.request("/d/emulator-5558/health"));
    expect((await stopVia("/d/emulator-5556", "emulator-5558")).status).toBe(200);
    expect(h.opensOf("emulator-5558")[0]!.closeCalls).toBe(1);

    expect((await stopVia("/d/emulator-5556", "emulator-5554")).status).toBe(200);
    expect(h.started.deviceSerial).toBeNull();
    expect(killed).toEqual(["emulator-5558", "emulator-5554"]);
  });

  test("stopping an emulator cancels and drains a pending prefixed stream before killing it", async () => {
    const selected = "emulator-5554";
    const target = "emulator-5556";
    const pending = deferred<FakeScrcpy>();
    const candidate = fakeScrcpy(target);
    let openSignal: AbortSignal | undefined;
    let closeCallsAtKill: number | undefined;
    const h = await multiDeviceHarness(
      { serials: [selected, target] },
      {
        openScrcpy: async (serial, signal) => {
          if (serial === selected) return fakeScrcpy(serial);
          openSignal = signal;
          return pending.promise;
        },
        stopEmulator: async () => { closeCallsAtKill = candidate.closeCalls; },
      },
    );
    const opening = response(h.request(`/d/${target}/health`));
    await waitFor(() => openSignal !== undefined);
    const stopping = postJson(h, "/api/avds/stop", { serial: target });
    await waitFor(() => openSignal!.aborted || closeCallsAtKill !== undefined);
    pending.resolve(candidate);
    const [openResult, stopResult] = await Promise.all([opening, stopping]);
    expect(stopResult.status).toBe(200);
    expect(openSignal!.aborted).toBe(true);
    expect(closeCallsAtKill).toBe(1);
    expect(openResult.status).toBe(503);
  });

  test("sets stream quality per device and restarts only that device", async () => {
    const qualities: Array<[string, unknown]> = [];
    const opened: FakeScrcpy[] = [];
    const h = await createHarness(
      { serials: ["A", "B"] },
      {
        openScrcpy: async (serial, _signal, quality) => {
          qualities.push([serial, quality]);
          const session = fakeScrcpy(serial);
          opened.push(session);
          return session;
        },
      },
    );
    await response(h.request("/d/B/health"));
    const set = await json(
      postJson(h, "/d/B/api/stream-quality", { maxSize: 480, maxFps: 15 }),
    );
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ serial: "B", quality: { maxSize: 480, maxFps: 15 } });
    expect(qualities.at(-1)).toEqual(["B", expect.objectContaining({ maxSize: 480, maxFps: 15 })]);
    expect(opened.filter((s) => s.serial === "B")[0]!.closeCalls).toBe(1);
    expect(opened[0]!.closeCalls).toBe(0);

    const b = await json(h.request("/d/B/api/stream-quality"));
    expect(b.body.quality).toMatchObject({ maxSize: 480, maxFps: 15 });
    expect(b.body.generation).toBe(set.body.generation);
    const a = await json(h.request("/api/stream-quality"));
    expect(a.body).toMatchObject({ serial: "A", quality: { maxSize: 1280, maxFps: 60 } });
  });

  test("keeps the encoder and generation when a quality patch is already applied", async () => {
    const h = await multiDeviceHarness();
    const patch = (path: string, body: unknown) => json(postJson(h, path, body));
    const changed = await patch("/d/B/api/stream-quality", { maxFps: 15 });
    expect(changed.status).toBe(200);
    expect(h.opensOf("B")).toHaveLength(2);
    const original = h.opensOf("B")[1]!;

    const unchanged = await patch("/d/B/api/stream-quality", { maxFps: 15 });
    expect(unchanged.status).toBe(200);
    expect(unchanged.body).toEqual(changed.body);
    expect(h.opensOf("B")).toHaveLength(2);
    expect(original.closeCalls).toBe(0);
  });

  test("reads and patches the selected device's defaults while the old stream closes", async () => {
    const opens: Array<[string, unknown]> = [];
    const h = await createHarness(
      { serials: ["A", "B"] },
      {
        openScrcpy: async (serial, _signal, quality) => {
          opens.push([serial, quality]);
          return fakeScrcpy(serial);
        },
      },
    );
    const path = "/api/stream-quality";
    const defaults = (await json(h.request(path))).body.quality;
    expect((await postJson(h, path, { maxSize: 480, maxFps: 15 })).status).toBe(200);

    const closing = deferred();
    const release = deferred();
    const previous = h.started.session!;
    const close = previous.close;
    previous.close = async () => {
      closing.resolve();
      await release.promise;
      await close();
    };

    const selection = postJson(h, "/api/devices/select", { serial: "B" });
    await closing.promise;
    const read = await json(h.request(path));
    const patch = json(postJson(h, path, { bitRate: 2_000_000 }));
    // Let the request queue its restart before the switch finishes.
    await Bun.sleep(0);
    release.resolve();

    expect((await selection).status).toBe(200);
    const updated = await patch;
    const expected = { ...defaults, bitRate: 2_000_000 };
    expect(opens.at(-1)).toEqual(["B", expected]);
    expect(updated.body).toMatchObject({ serial: "B", quality: expected });
    expect(read.body).toMatchObject({ serial: "B", quality: defaults });
  });

  test("reselecting the streaming device keeps its quality", async () => {
    const h = await multiDeviceHarness();
    const post = (path: string, body: unknown) => json(postJson(h, path, body));
    expect((await post("/api/stream-quality", { maxSize: 480 })).status).toBe(200);
    expect((await post("/api/devices/select", { serial: "A" })).status).toBe(200);
    const read = await json(h.request("/api/stream-quality"));
    expect(read.body.quality).toMatchObject({ maxSize: 480 });
  });

  test("a quality change queued behind a selection fails instead of reverting it", async () => {
    let releaseB!: () => void;
    const bGate = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const h = await createHarness(
      { serials: ["A", "B"] },
      {
        openScrcpy: async (serial) => {
          if (serial === "B") await bGate;
          return fakeScrcpy(serial);
        },
      },
    );
    const post = (path: string, body: unknown) => json(postJson(h, path, body));
    const select = post("/api/devices/select", { serial: "B" });
    await Bun.sleep(5);
    const quality = post("/api/stream-quality", { maxFps: 60 });
    await Bun.sleep(5);
    releaseB();
    expect((await select).status).toBe(200);
    const res = await quality;
    expect(res.status).toBe(409);
    expect(h.started.deviceSerial).toBe("B");
  });

  test("selecting a prefixed device closes its prefixed stream", async () => {
    const h = await multiDeviceHarness();
    await response(h.request("/d/B/health"));
    const select = await postJson(h, "/api/devices/select", { serial: "B" });
    expect(select.status).toBe(200);
    const [pinnedB, selectedB] = h.opensOf("B");
    await waitFor(() => pinnedB!.closeCalls === 1);
    expect(selectedB!.closeCalls).toBe(0);
    expect(h.started.session).toBe(selectedB!);
    // The prefix now reaches the selected stream instead of opening another.
    expect((await json(h.request("/d/B/health"))).body.serial).toBe("B");
    expect(h.opensOf("B")).toHaveLength(2);
  });

  test("closes a prefixed stream once nothing uses it", async () => {
    const h = await multiDeviceHarness({ idleDeviceMs: 20 });
    expect(await h.request("/d/B/ws")).toBeUndefined();
    const data = h.server.upgrades.at(-1)!;
    const socket = fakeWebSocket(data);
    h.handlers.websocket.open(socket);
    const [pinnedB] = h.opensOf("B");
    await Bun.sleep(80);
    expect(pinnedB!.closeCalls).toBe(0);

    h.handlers.websocket.close(socket);
    await waitFor(() => pinnedB!.closeCalls === 1);
    // The next request opens a fresh stream.
    expect((await response(h.request("/d/B/health"))).status).toBe(200);
    expect(h.opensOf("B")).toHaveLength(2);
  });

  test("stop closes prefixed streams", async () => {
    const h = await multiDeviceHarness();
    await response(h.request("/d/B/health"));
    await response(h.request("/d/C/health"));
    await h.started.stop();
    expect(h.opened.map((s) => s.closeCalls)).toEqual([1, 1, 1]);
    const stopped = await json(h.request("/d/C/health"));
    expect(stopped.status).toBe(503);
  });

  test("applies the cross-site and Origin gates under the prefix", async () => {
    const h = await multiDeviceHarness();
    const crossSite = await response(
      h.request("/d/B/health", {
        headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
      }),
    );
    expect(crossSite.status).toBe(403);

    const tokened = await multiDeviceHarness({ token: "secret", port: 33_041 });
    const badOrigin = await response(
      tokened.request("/d/B/ws", {
        headers: { authorization: "Bearer secret", origin: "http://evil.example" },
      }),
    );
    expect(badOrigin.status).toBe(403);
    expect(tokened.opensOf("B")).toHaveLength(0);
  });
});
