import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { createDeviceService } from "../src/device-service.ts";
import { TreeReader } from "../src/tree-reader.ts";
import { createHarness, response, stopHarnesses, waitFor } from "./helpers/server-harness.ts";

// Exercise the actual long-lived stdin/stdout protocol with a fake adb binary.
const originalPath = process.env.PATH;
let dir: string;
const calls = () => readFile(join(dir, "calls"), "utf8");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "serve-emu-tree-"));
  await writeFile(join(dir, "calls"), "");
  await writeFile(join(dir, "adb"), `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
const log = line => appendFileSync(import.meta.dir + "/calls", line + "\\n");
const [, , , serial, command, arg] = process.argv;
log(process.argv.slice(2).join(" "));
if (arg === "getprop") console.log(serial === "old" ? "33" : "35");
if (arg === "-T") {
  let count = 0;
  for await (const data of process.stdin) {
    if (data.toString() === "S") {
      log("shot");
      const header = Buffer.alloc(12);
      if (serial === "unsupported" || serial === "oversized") {
        header.writeUInt32BE(serial === "unsupported" ? 0 : 0xffffffff);
        process.stdout.write(header.subarray(0, 4));
        continue;
      }
      const compressed = deflateSync(Buffer.from([0, ++count, 128, 99, 255]));
      header.writeUInt32BE(compressed.length + 8);
      header.writeUInt32BE(serial === "invalid-size" ? 0 : 1, 4);
      header.writeUInt32BE(1, 8);
      if (serial === "truncated") {
        process.stdout.write(header);
        break;
      }
      process.stdout.write(header.subarray(0, 2));
      await Bun.sleep(5);
      process.stdout.write(header.subarray(2));
      process.stdout.write(compressed);
      continue;
    }
    if (data.toString() !== "D") process.exit(2);
    log("read");
    if (serial === "broken") { console.log("secret invalid JSON"); break; }
    if (serial === "blocked") continue;
    const node = {
      id: "0", text: "read " + (++count), packageName: "test", className: "View",
      resourceId: "", contentDescription: "", enabled: true, clickable: true,
      bounds: { left: 1, top: 1, right: 20, bottom: 20 },
    };
    console.log(JSON.stringify([node]));
  }
  log("closed");
}
`, { mode: 0o755 });
  process.env.PATH = dir + delimiter + originalPath;
});

afterEach(async () => {
  await stopHarnesses();
  process.env.PATH = originalPath;
  await rm(dir, { force: true, recursive: true });
});

test("fast scrcpy shares pending reads, refreshes each completed read and cleans up", async () => {
  const h = await createHarness({ fastAccessibility: true }, {
    loadAccessibility: async () => { throw new Error("unexpected fallback"); },
  });
  const get = async () => (await response(h.request("/api/accessibility"))).json();
  expect(await calls()).toBe("");
  const [first, concurrent] = await Promise.all([get(), get()]);
  expect(first).toMatchObject({ nodes: [{ text: "read 1" }] });
  expect(concurrent).toEqual(first);
  expect(await get()).toMatchObject({ nodes: [{ text: "read 2" }] });
  await h.started.stop();
  const log = await calls();
  expect(log.match(/app_process/g)).toHaveLength(1);
  const remote = log.match(/push .*tree-reader\.dex (\/data\/local\/tmp\/serve-emu-tree-[\w-]+\.dex)/)?.[1];
  expect(remote).toBeDefined();
  expect(log).toContain("chmod 400 " + remote);
  expect(log).toContain("CLASSPATH=" + remote);
  expect(log).toContain("closed");
  expect(log).toContain("rm -f " + remote);
});

for (const serial of ["old", "broken"]) {
  test("uses CLI fallback for " + serial + " reader without logging screen text", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let loads = 0;
      const h = await createHarness({ fastAccessibility: true, serial }, {
        loadAccessibility: async () => {
          loads++;
          return { ok: true, capturedAt: "fallback", nodes: [] };
        },
      });
      for (let i = 0; i < 3; i++) {
        const res = await response(h.request("/api/accessibility"));
        expect(await res.json()).toMatchObject({ capturedAt: "fallback" });
      }
      const log = await calls();
      expect(loads).toBe(1);
      expect(log.match(/getprop/g)).toHaveLength(1);
      if (serial === "old") expect(log).not.toContain("push");
      else expect(log).toContain("rm -f");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
    } finally {
      warn.mockRestore();
    }
  });
}

test("a session abort stops a blocked reader and removes its file once", async () => {
  const reader = new TreeReader("blocked");
  const controller = new AbortController();
  const result = reader.read(controller.signal);
  await waitFor(async () => (await calls()).includes("\nread\n"));
  controller.abort(new Error("switched"));
  await expect(result).rejects.toThrow("switched");
  await reader.close();
  expect((await calls()).match(/rm -f/g)).toHaveLength(1);
});

function checkPixel(png: Buffer, red: number) {
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
  let offset = 8;
  for (const type of ["IHDR", "IDAT", "IEND"]) {
    const end = offset + 8 + png.readUInt32BE(offset);
    expect(png.toString("ascii", offset + 4, offset + 8)).toBe(type);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(offset + 4, end)));
    const data = png.subarray(offset + 8, end);
    if (type === "IHDR") expect(data.toString("hex")).toBe("00000001000000010806000000");
    if (type === "IDAT") expect([...inflateSync(data)]).toEqual([0, red, 128, 99, 255]);
    offset = end + 4;
  }
  expect(offset).toBe(png.length);
}

test("concurrent PNG, tree and base64 requests each get their own response", async () => {
  const h = await createHarness({ fastInspection: true });
  const [png, tree, encoded] = await Promise.all([
    response(h.request("/api/screenshot")),
    response(h.request("/api/accessibility")),
    response(h.request("/api/screenshot?format=base64", { method: "POST" })),
  ]);
  expect(png.headers.get("content-type")).toBe("image/png");
  expect(png.headers.get("x-serve-emu-screenshot")).toBe("ui-automation");
  expect(encoded.headers.get("x-serve-emu-screenshot")).toBe("ui-automation");
  checkPixel(Buffer.from(await png.arrayBuffer()), 1);
  expect(await tree.json()).toMatchObject({ nodes: [{ text: "read 2" }] });
  const payload = await encoded.json() as { data: string };
  checkPixel(Buffer.from(payload.data, "base64"), 3);
  expect((await calls()).match(/app_process/g)).toHaveLength(1);
});

test("a tap delays capture but a cancelled wait leaves the shared helper usable", async () => {
  const h = await createHarness({ fastInspection: true });
  const get = () => response(h.request("/api/screenshot"));
  const tap = () => response(h.request("/api/tap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ x: 0.5, y: 0.5 }),
  }));
  await get();
  const start = performance.now();
  expect((await tap()).ok).toBe(true);
  checkPixel(Buffer.from(await (await get()).arrayBuffer()), 2);
  expect(performance.now() - start).toBeGreaterThanOrEqual(50);
  expect((await tap()).ok).toBe(true);
  const controller = new AbortController();
  const cancelled = response(h.request("/api/screenshot", { signal: controller.signal }));
  controller.abort();
  expect((await cancelled).ok).toBe(false);
  checkPixel(Buffer.from(await (await get()).arrayBuffer()), 3);
  expect((await calls()).match(/app_process/g)).toHaveLength(1);
});

for (const serial of ["unsupported", "oversized", "truncated", "invalid-size", "trees-only"]) {
  test("uses standard screencap for " + serial, async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = await createHarness({
        serial, fastAccessibility: true, fastInspection: serial !== "trees-only",
      }, {
        deviceService: { ...createDeviceService(), screenshot: async () => Buffer.from("native") },
      });
      const res = await response(h.request("/api/screenshot"));
      expect(await res.text()).toBe("native");
      expect(res.headers.has("x-serve-emu-screenshot")).toBe(false);
      if (serial === "trees-only") {
        expect(await calls()).toBe("");
      } else if (serial === "unsupported") {
        const tree = await response(h.request("/api/accessibility"));
        expect(await tree.json()).toMatchObject({ nodes: [{ text: "read 1" }] });
        expect(warn).not.toHaveBeenCalled();
      } else {
        expect(await calls()).toContain("rm -f");
        expect(warn).toHaveBeenCalledTimes(1);
      }
    } finally {
      warn.mockRestore();
    }
  });
}
