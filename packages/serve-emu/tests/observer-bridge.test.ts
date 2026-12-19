import { expect, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createObserverBridge } from "../src/observer-bridge.ts";

const reply = JSON.stringify({
  width: 1080, height: 1920,
  nodes: [{
    id: "1", text: "한글", contentDescription: "", resourceId: "",
    className: "Button", packageName: "app", enabled: true, clickable: true,
    bounds: { left: 0, top: 1, right: 2, bottom: 3 },
  }],
}) + "\n";

function harness(respond: (out: PassThrough, count: number) => void, readMs = 500, idleMs = 60000, ignoreQuit = false) {
  const session = new AbortController();
  const commands: string[][] = [];
  const launches: string[][] = [];
  let kills = 0;
  let quits = 0;
  let requests = 0;
  const bridge = createObserverBridge("A", "/local helper.jar", session.signal, {
    readMs, idleMs,
    adb: async (serial, args) => {
      commands.push([serial!, ...args]);
      return "";
    },
    launch: (args) => {
      launches.push(args);
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill() {
          kills++;
          child.emit("exit");
          return true;
        },
      });
      child.stdin.on("data", (chunk) => {
        if (chunk.toString() === "quit\n") {
          quits++;
          if (!ignoreQuit) child.emit("exit");
          return;
        }
        expect(chunk.toString()).toBe("snapshot\n");
        respond(child.stdout, ++requests);
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  });
  return { bridge, commands, launches, session, quits: () => quits, kills: () => kills };
}

test("shares one flight, decodes split UTF-8 and reads fresh snapshots", async () => {
  const h = harness((out, count) => {
    for (const byte of Buffer.from(reply.replace("1080", String(count + 10)))) {
      out.write(Buffer.from([byte]));
    }
  });
  expect(h.commands).toHaveLength(0);
  const first = h.bridge.read();
  expect(h.bridge.read()).toBe(first);
  expect(await first).toMatchObject({ ok: true, width: 11, nodes: [{ text: "한글" }] });
  expect((await h.bridge.read()).width).toBe(12);
  const path = h.commands[0]![3]!;
  expect(path).toMatch(/^\/data\/local\/tmp\/serve-emu-observer-[a-f0-9-]+\.jar$/);
  expect(h.launches).toEqual([["-s", "A", "shell", "-T", `CLASSPATH=${path} app_process / ServeEmuObserver`]]);
  const done = h.bridge.close();
  expect(h.bridge.close()).toBe(done);
  await done;
  expect(h.quits()).toBe(1);
  expect(h.kills()).toBe(0);
  expect(h.commands[1]).toEqual(["A", "shell", "rm", "-f", path]);
});

test("missing root does not restart the helper", async () => {
  const h = harness((out, count) => out.write(count === 1 ? '{"error":"unavailable"}\n' : reply));
  expect((await h.bridge.read()).height).toBe(1920);
  expect(h.launches).toHaveLength(1);
  await h.bridge.close();
});

test("persistent missing roots stop after one retry and keep the next read usable", async () => {
  let attempts = 0;
  const h = harness((out) => out.write(++attempts <= 2 ? '{"error":"unavailable"}\n' : reply));
  await expect(h.bridge.read()).rejects.toMatchObject({ code: "adb-device-unavailable" });
  expect(attempts).toBe(2);
  expect((await h.bridge.read()).height).toBe(1920);
  expect(h.launches).toHaveLength(1);
  await h.bridge.close();
});

test.each(["limit", "display"])("does not retry an unsupported %s reply", async (error) => {
  let reads = 0;
  const h = harness((out) => out.write(++reads === 1 ? JSON.stringify({ error }) + "\n" : reply));
  await expect(h.bridge.read()).rejects.toMatchObject({
    code: error === "limit" ? "adb-output-limit" : "adb-failed",
  });
  expect(reads).toBe(1);
  expect((await h.bridge.read()).height).toBe(1920);
  expect(h.launches).toHaveLength(1);
  await h.bridge.close();
});

for (const [label, data, code] of [
  ["duplicate", reply + reply, "adb-failed"],
  ["malformed", "private screen data\n", "adb-failed"],
  ["invalid dimensions", reply.replace("1080", "0"), "adb-failed"],
  ["invalid node", reply.replace("true", "null"), "adb-failed"],
  ["oversized dimension", reply.replace("1080", "65536"), "adb-failed"],
  ["fractional bound", reply.replace('"left":0', '"left":0.5'), "adb-failed"],
  ["empty bounds", reply.replace('"left":0', '"left":2'), "adb-failed"],
  ["outside screen", reply.replace('"bottom":3', '"bottom":1921'), "adb-failed"],
  ["negative coordinate", reply.replace('"top":1', '"top":-1'), "adb-failed"],
  ["empty tree", '{"width":10,"height":10,"nodes":[]}\n', "adb-failed"],
  ["excess nodes", JSON.stringify({ width: 10, height: 10, nodes: Array(4097).fill(JSON.parse(reply).nodes[0]) }) + "\n", "adb-failed"],
  ["invalid window", reply.replace("{", '{"windowId":2147483648,'), "adb-failed"],
  ["oversized", "x".repeat(1024 * 1024 + 1), "adb-output-limit"],
  ["timeout", "", "adb-timeout"],
] as const) {
  test(`${label} discards the helper before retry`, async () => {
    const h = harness((out, count) => out.write(count === 1 ? data : reply), 30);
    await expect(h.bridge.read()).rejects.toMatchObject({
      code, message: "Could not read the Android accessibility observer",
    });
    expect((await h.bridge.read()).width).toBe(1080);
    expect(h.kills()).toBe(1);
    expect(h.commands[1]!.at(-1)).toBe(h.commands[0]!.at(-1));
    expect(h.commands[2]!.at(-1)).not.toBe(h.commands[0]!.at(-1));
    await h.bridge.close();
  });
}

test("session abort interrupts a pending read and removes the jar once", async () => {
  const h = harness(() => h.session.abort());
  await expect(h.bridge.read()).rejects.toMatchObject({ code: "adb-aborted" });
  await h.bridge.close();
  await expect(h.bridge.read()).rejects.toMatchObject({ code: "adb-aborted" });
  expect(h.quits()).toBe(1);
  expect(h.commands).toHaveLength(2);
});

test("startup deadline aborts the push and schedules cleanup", async () => {
  const calls: string[] = [];
  const bridge = createObserverBridge("A", "observer.jar", new AbortController().signal, {
    startupMs: 10,
    adb: async (_, args, __, deps) => {
      calls.push(args[0]!);
      if (args[0] === "push") {
        return new Promise<string>((_, reject) => {
          deps!.signal!.addEventListener("abort", () => reject(new Error("cancelled")));
        });
      }
      return "";
    },
  });
  await expect(bridge.read()).rejects.toMatchObject({ code: "adb-timeout" });
  await bridge.close();
  expect(calls).toEqual(["push", "shell"]);
});

test("unexpected EOF rejects a partial reply and the next read restarts", async () => {
  const h = harness((out, count) => {
    if (count === 1) out.end(reply.slice(0, 20));
    else out.write(reply);
  });
  await expect(h.bridge.read()).rejects.toMatchObject({ code: "adb-failed" });
  expect((await h.bridge.read()).width).toBe(1080);
  expect(h.launches).toHaveLength(2);
  await h.bridge.close();
});

test("idle shutdown releases the helper and allows a fresh read", async () => {
  const h = harness((out) => out.write(reply.replace("{", '{"windowId":-1,')), 500, 10);
  expect((await h.bridge.read()).windowId).toBe(-1);
  await Bun.sleep(50);
  expect(h.quits()).toBe(1);
  expect(h.commands[1]!.at(-1)).toBe(h.commands[0]!.at(-1));
  await h.bridge.read();
  expect(h.launches).toHaveLength(2);
  await h.bridge.close();
  expect(h.quits()).toBe(2);
  expect(h.kills()).toBe(0);
});

test("graceful close escalates if the observer ignores quit", async () => {
  const h = harness((out) => out.write(reply), 500, 60000, true);
  await h.bridge.read();
  const done = h.bridge.close();
  expect(h.quits()).toBe(1);
  expect(h.kills()).toBe(0);
  expect(h.commands).toHaveLength(1);
  await done;
  expect(h.kills()).toBe(1);
  expect(h.commands).toHaveLength(2);
});
