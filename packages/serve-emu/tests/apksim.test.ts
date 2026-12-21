import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apksimAccessibility, apksimScreenshot } from "../src/apksim-inspection.ts";
import { compileApksimGesture, readApksimFrame } from "../src/apksim-protocol.ts";
import { ControlInputQueue } from "../src/control-input-queue.ts";
import { runCli } from "../src/cli.ts";
import { startServer } from "../src/server.ts";
import type { Gesture } from "../src/input.ts";

describe("apksim", () => {
  test("requires explicit selection and never silently chooses an ADB target", async () => {
    await expect(runCli(["--backend", "other"])).rejects.toThrow("--backend");
    await expect(runCli(["--apk", "x.apk"])).rejects.toThrow("--backend apksim");
    await expect(runCli(["--backend", "apksim"])).rejects.toThrow("--apk");
    for (const flag of ["--avd", "--serial", "--agent-bridge"]) {
      await expect(runCli(["--backend", "apksim", "--apk", "x.apk", flag, "x"])).rejects.toThrow(flag);
    }
  });

  test("bounds the video payload before reading it and rejects non-video frames", async () => {
    for (const size of [0, 21, 0xffffffff]) {
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32BE(size);
      await expect(readApksimFrame({ read: async () => bytes })).rejects.toThrow("length");
    }
    const bytes = Buffer.alloc(26);
    bytes.writeUInt32BE(22);
    bytes.writeUInt32BE(100, 4);
    bytes.writeUInt32BE(200, 8);
    bytes.writeBigUInt64BE(1234567890123456n, 12);
    bytes[24] = 2;
    const reader = { read: async (n: number) => n === 4 ? bytes.subarray(0, 4) : bytes.subarray(4) };
    await expect(readApksimFrame(reader)).rejects.toThrow("header");
    bytes[24] = 1;
    const result = await readApksimFrame(reader);
    expect(result).toMatchObject({ width: 100, height: 200, packet: { isKey: true, pts: 1234567890123456n } });
    expect(result.packet.data).toEqual(bytes.subarray(25));
  });

  test("maps normalized input and keeps user text on one command line", () => {
    const command = (gesture: Gesture) =>
      compileApksimGesture(gesture, { width: 100, height: 200 }).steps[0]!.packet.toString();
    expect(command({ type: "touch", action: "down", x: 1, y: 0 })).toBe("touch down 99 0\n");
    expect(command({ type: "tap", x: 0.5, y: 1 })).toBe("tap 50 199\n");
    expect(command({ type: "swipe", x1: 0, y1: 0, x2: 0.1, y2: 0.5 })).toBe("swipe 0 0 10 100 250\n");
    expect(command({ type: "key", keycode: 29, metaState: 4097 })).toBe("key A shift ctrl\n");
    expect(command({ type: "key", keycode: 67 })).toBe("key DEL\n");
    expect(command({ type: "back" })).toBe("back\n");
    expect(() => command({ type: "power" })).toThrow();
    expect(() => command({ type: "key", keycode: 999 })).toThrow();
    expect(() => command({ type: "key", keycode: 66, action: "up" })).toThrow();
    const text = "한글\nquit";
    expect(command({ type: "text", text })).toBe("type64 " + Buffer.from(text).toString("base64") + "\n");
  });

  test("a second client cannot interrupt an active single-finger drag", async () => {
    const queue = new ControlInputQueue({
      compile: compileApksimGesture,
      singlePointer: true,
      writer: { async write() {} },
    });
    const screen = { width: 64, height: 64 };
    const down = { type: "touch", action: "down", x: 0, y: 0, pointerId: 1 } as const;
    await queue.enqueue(down, screen).completion;
    expect(() => queue.enqueue({ ...down, pointerId: 2 }, screen)).toThrow("one active pointer");
    expect(() => queue.enqueue({ type: "tap", x: 0, y: 0 }, screen)).toThrow("one active pointer");
    await queue.enqueue({ ...down, action: "up" }, screen).completion;
    await queue.enqueue({ ...down, pointerId: 2 }, screen).completion;
    queue.close();
  });

  test("rejects truncated dumps and incomplete images, then removes private output", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apksim-inspection-"));
    const server = createServer(socket => {
      socket.once("data", () => {
        if (mode === "wait") {
          controller.abort(new Error("client left"));
          return;
        }
        const xml = Buffer.alloc(256 * 1024, 32);
        xml.write('<hierarchy><node text="truncated" bounds="[0,0][10,10]"/>');
        socket.end(mode === "dump" ? "ok\nok 0 " + xml.toString("base64") + "\n" : "ok\nok\n");
      });
    });
    let mode = "dump";
    const controller = new AbortController();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected a TCP port");
      const conn = { port: addr.port, token: "test" };
      await expect(apksimAccessibility(conn, controller.signal)).rejects.toMatchObject({
        status: 502, reason: "apksim-tree-too-large",
      });
      mode = "shot";
      await expect(apksimScreenshot(conn, dir, false, controller.signal)).rejects.toMatchObject({
        status: 502, code: "downstream_failure",
      });
      mode = "wait";
      await expect(apksimScreenshot(conn, dir, false, controller.signal)).rejects.toThrow("client left");
      expect(await readdir(dir)).toEqual([]);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("serves a separately installed simulator, routes keyframes, and blocks device operations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apksim-test-"));
    const apk = join(dir, "sample app.apk");
    const path = process.env.PATH;
    try {
      await writeFile(apk, "");
      await writeFile(join(dir, "apksim"), mockSimulator, { mode: 0o700 });
      process.env.PATH = dir + ":" + path;
      const options = { serial: "apksim", apksim: { apk }, port: 0 };
      await expect(startServer({ ...options, maxFps: 0 })).rejects.toThrow("fps");
      await expect(startServer({ ...options, bitRate: 1000 })).rejects.toThrow("H.264 encoder");
      const app = await startServer(options, { log() {} });
      try {
        const url = "http://127.0.0.1:" + app.server.port;
        expect(await (await fetch(url + "/health")).json()).toMatchObject({
          backend: "apksim", stream: { capture: "apksim" }, size: { width: 64, height: 64 }, status: "streaming",
        });
        for (const endpoint of ["devices", "avds/start", "foreground", "logcat", "apps/install"]) {
          const res = await fetch(url + "/api/" + endpoint);
          expect(res.status).toBe(404);
          expect(await res.json()).toMatchObject({ error: { reason: "unsupported-backend" } });
        }
        const pinned = await fetch(url + "/d/emulator-5554/api/screenshot");
        expect(pinned.status).toBe(404);
        expect(await pinned.json()).toMatchObject({ error: { reason: "unsupported-backend" } });
        const [png, encoded, snapshot] = await Promise.all([
          fetch(url + "/api/screenshot"),
          fetch(url + "/api/screenshot?format=base64", { method: "POST" }),
          fetch(url + "/api/accessibility"),
        ]);
        expect(png.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await png.arrayBuffer()).toString("base64")).toBe(pngBase64);
        expect(await encoded.json()).toEqual({ ok: true, mimeType: "image/png", data: pngBase64 });
        const session = app.session!;
        const args = session.proc.spawnargs;
        const token = args[args.indexOf("--control-token-file") + 1]!;
        expect(await readdir(join(token, "..", "captures"))).toEqual([]);
        expect(await snapshot.json()).toMatchObject({
          ok: true,
          nodes: [{
            id: "0", text: "Save & close", resourceId: "app:id/save", clickable: true,
            bounds: { left: 16, top: 8, right: 48, bottom: 24 },
          }],
        });
        const selected = await fetch(url + "/api/accessibility/tap", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selector: { resourceId: "app:id/save", clickable: true } }),
        });
        expect(await selected.json()).toMatchObject({ ok: true, status: "completed" });
        expect(await (await fetch(url + "/api/accessibility")).json()).toMatchObject({
          nodes: [{ text: "Saved" }],
        });
        const tap = await fetch(url + "/api/tap", {
          method: "POST", headers: { "Content-Type": "application/json", Origin: url },
          body: JSON.stringify({ x: 0.5, y: 0.25 }),
        });
        expect(await tap.json()).toMatchObject({ ok: true });
        const socket = new WebSocket("ws://127.0.0.1:" + app.server.port + "/ws");
        socket.binaryType = "arraybuffer";
        try {
          const data = await new Promise<ArrayBuffer>((resolve, reject) => {
            socket.onmessage = (event) => resolve(event.data);
            socket.onerror = () => reject(new Error("WebSocket failed"));
          });
          expect(new Uint8Array(data)).toEqual(new Uint8Array([0, 0, 1, 101]));
        } finally {
          socket.close();
        }
      } finally {
        await app.stop();
      }
    } finally {
      process.env.PATH = path;
      await rm(dir, { recursive: true, force: true });
    }
  }, 10000);
});

// A small stand-in on PATH keeps CI independent of Docker, Java and Android.
const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=";
const mockSimulator = `#!/usr/bin/env bun
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const option = name => process.argv[process.argv.indexOf(name) + 1];
const token = await Bun.file(option("--control-token-file")).text();
const frame = Buffer.alloc(29);
frame.writeUInt32BE(25);
frame.writeUInt32BE(64, 4);
frame.writeUInt32BE(64, 8);
frame.set([1, 0, 0, 1, 101], 24);
let saved = false;
createServer(socket => {
  let authenticated = false;
  createInterface({ input: socket }).on("line", line => {
    if (!authenticated) {
      authenticated = line === "auth " + token;
      socket.write(authenticated ? "ok\\n" : "error\\n");
    } else if (line === "tap 32 16") {
      saved = true;
      socket.write("ok\\n");
    } else if (line.startsWith("shot --display ")) {
      writeFileSync(line.slice(15), Buffer.from("${pngBase64}", "base64"));
      socket.write("ok\\n");
    } else if (line.startsWith("tabshell full ")) {
      const cmd = Buffer.from(line.slice(14), "base64").toString();
      const text = saved ? "Saved" : "Save &amp; close";
      const xml = '<hierarchy><node text="' + text + '" resource-id="app:id/save" clickable="true" enabled="true" bounds="[16,8][48,24]"/></hierarchy>';
      // Exercise TabShell's truncation and the compressed fallback.
      if (cmd === "uiautomator dump /dev/tty" && !saved)
        socket.write("ok 0 " + Buffer.alloc(256 * 1024, 32).toString("base64") + "\\n");
      else if (cmd === "uiautomator dump --compressed /dev/tty" || cmd === "uiautomator dump /dev/tty")
        socket.write("ok 0 " + Buffer.from(xml).toString("base64") + "\\n");
      else socket.write("error\\n");
    } else if (line === "stream 80 h264 1 bars") socket.write("ok stream jpeg\\n");
    else if (line === "stream 80 h264 8000 bars")
      socket.write(Buffer.concat([Buffer.from("ok stream h264\\n"), frame]));
    else if (line === "key") socket.write(frame);
    else socket.write("error\\n");
  });
}).listen(Number(option("--control")), "127.0.0.1");`;
