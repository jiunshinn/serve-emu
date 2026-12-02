import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { FramedReader, readFrame, type ScrcpySession } from "../src/scrcpy.ts";
import { parseFramePacket } from "../src/shared/frame-meta.ts";
import {
  createHarness,
  fakeScrcpy,
  response,
  waitFor,
  type Harness,
} from "./helpers/server-harness.ts";
import { deferred } from "./helpers/deferred.ts";

async function health(harness: Harness) {
  const res = await response(harness.request("/health"));
  return { status: res.status, body: await res.json() };
}

async function waitForStatus(harness: Harness, status: string) {
  await waitFor(async () => (await health(harness)).body.status === status);
}

describe("scrcpy stream termination", () => {
  test("reopens the same serial after an offline retry and publishes a new generation", async () => {
    const serial = "emulator-5554";
    const initial = fakeScrcpy(serial);
    const replacement = fakeScrcpy(serial);
    const waits: { ms: number; next: ReturnType<typeof deferred<void>> }[] = [];
    let online = false;
    let opens = 0;
    const harness = await createHarness({ sessions: [initial] }, {
      listDevices: async () => online ? [{ serial, state: "device" }] : [],
      openScrcpy: async (target) => {
        expect(target).toBe(serial);
        return ++opens === 1 ? initial : replacement;
      },
      waitForDeviceRetry(ms) {
        const next = deferred<void>();
        waits.push({ ms, next });
        return next.promise;
      },
    });
    const tap = () => response(harness.request("/api/tap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 0.5, y: 0.5 }),
    }));
    const exported = async () =>
      (await response(harness.request("/api/session/export"))).json();
    expect((await tap()).status).toBe(200);
    const recorded = await exported();
    expect(recorded.events).toHaveLength(1);
    initial.endFrames();
    await waitFor(() => waits.length === 1);
    initial.proc.emit("exit", 137, null);
    expect((await health(harness)).body).toMatchObject({ status: "error", recovering: true });
    expect((await response(harness.request("/ws"))).status).toBe(503);
    expect(initial.closeCalls).toBe(1);
    waits[0]!.next.resolve();
    await waitFor(() => waits.length === 2);
    expect(waits.map(({ ms }) => ms)).toEqual([500, 1000]);
    online = true;
    waits[1]!.next.resolve();
    await waitForStatus(harness, "streaming");
    expect((await health(harness)).body).toMatchObject({
      serial, generation: 2, recovering: false,
    });
    expect(opens).toBe(2);
    await harness.openWebSocket();
    expect(await exported()).toEqual(recorded);
    const replay = await response(harness.request("/api/session/replay", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }));
    expect(replay.ok).toBe(true);
    await waitFor(() => replacement.fakeControlSocket.writes.filter((packet) =>
      packet[0] === 2).length === 2);
    await waitFor(async () => !(await exported()).session.replaying);
    expect((await tap()).status).toBe(200);
    const continued = await exported();
    expect(continued.events).toHaveLength(2);
    expect(continued.events[1].id).toBe(recorded.events[0].id + 1);
  });

  test("an explicit stop cancels a preparing automatic replacement", async () => {
    const serial = "emulator-5554";
    const initial = fakeScrcpy(serial);
    const replacement = fakeScrcpy(serial);
    const candidate = deferred<typeof replacement>();
    let attemptSignal: AbortSignal | undefined;
    const harness = await createHarness({ sessions: [initial] }, {
      openScrcpy: async (_serial, signal) => {
        if (!initial.closeCalls) return initial;
        attemptSignal = signal;
        return candidate.promise;
      },
      waitForDeviceRetry: async () => {},
      stopEmulator: async () => {},
    });
    initial.failFrames(new Error("encoder interrupted"));
    await waitFor(() => attemptSignal !== undefined);
    const stopped = harness.request("/api/avds/stop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ serial }),
    });
    await waitFor(() => attemptSignal?.aborted ?? false);
    candidate.resolve(replacement);
    expect((await response(stopped)).status).toBe(200);
    expect(replacement.closeCalls).toBe(1);
    expect((await health(harness)).body).toMatchObject({
      generation: 0, recovering: false,
    });
    expect(harness.started.deviceSerial).toBeNull();
  });

  test("an abnormal scrcpy exit marks the session as errored", async () => {
    const harness = await createHarness();
    harness.session.proc.emit("exit", 137, null);
    await waitForStatus(harness, "error");

    const { status, body } = await health(harness);
    expect(status).toBe(503);
    expect(body).toMatchObject({
      ok: false,
      status: "error",
      lastError: "scrcpy exited with code 137 signal null",
      lastErrorCode: "process-exit",
      lastErrorMeta: { exitCode: 137 },
    });
  });

  test("a clean scrcpy exit leaves a streaming session alone", async () => {
    const harness = await createHarness();
    harness.session.proc.emit("exit", 0, null);
    await Promise.resolve();

    const { status, body } = await health(harness);
    expect(status).toBe(200);
    expect(body.status).toBe("streaming");
  });

  test("a crash after a clean end of the video stream escalates to error", async () => {
    const harness = await createHarness();
    harness.session.endFrames();
    await waitForStatus(harness, "stopped");

    harness.session.proc.emit("exit", null, "SIGKILL");
    await waitForStatus(harness, "error");
    expect((await health(harness)).body).toMatchObject({
      lastError: "scrcpy exited with code null signal SIGKILL",
      lastErrorCode: "process-exit",
      lastErrorMeta: { signal: "SIGKILL" },
    });
  });

  test("a control socket error marks the session as errored", async () => {
    const harness = await createHarness();
    harness.session.controlSocket.emit("error", new Error("EPIPE"));
    await waitForStatus(harness, "error");

    expect((await health(harness)).body).toMatchObject({
      status: "error",
      lastError: "scrcpy control socket error: EPIPE",
      lastErrorCode: null,
    });
  });

  test("an unstructured frame read failure is reported as text", async () => {
    const harness = await createHarness();
    harness.session.failFrames(new Error("read failed"));
    await waitForStatus(harness, "error");

    expect((await health(harness)).body).toMatchObject({
      status: "error",
      lastError: "Error: read failed",
      lastErrorCode: null,
    });
  });

  test("scrcpy ending during server stop is not reported as a failure", async () => {
    const harness = await createHarness();
    await harness.started.stop();
    harness.session.proc.emit("exit", 1, null);
    harness.session.controlSocket.emit("error", new Error("closed"));
    await Promise.resolve();

    expect((await health(harness)).body).toMatchObject({
      status: "stopped",
      lastError: "server stopping",
    });
  });

  test("push-based FramedReader pipeline delivers headroom-framed packets and replays cached GOP to late joiners", async () => {
    class MockVideoSock extends EventEmitter {
      destroyed = false;
      destroy() {
        this.destroyed = true;
        this.emit("close");
      }
    }
    const videoSock = new MockVideoSock();
    const reader = new FramedReader(videoSock as unknown as Socket);
    const base = fakeScrcpy("push-device");
    const pushSession = {
      ...base,
      videoReader: reader,
      readFrame: () => readFrame(reader, 4),
    } as unknown as ScrcpySession;

    const frameHdr = (size: number, pts: bigint, opts: { config?: boolean; key?: boolean } = {}) => {
      const h = Buffer.alloc(12);
      let flags = 0n;
      if (opts.config) flags |= 1n << 62n;
      if (opts.key) flags |= 1n << 61n;
      h.writeBigUInt64BE(pts | flags, 0);
      h.writeUInt32BE(size, 8);
      return h;
    };

    const harness = await createHarness({ sessions: [pushSession as never] });
    // Flush the initial microtask that starts the packet pump.
    await Promise.resolve();

    const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1f]);
    const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
    const delta = Buffer.from([0, 0, 0, 1, 0x41, 0x9a, 0xbc, 0xde]);

    // Emit config + keyframe + multi-chunk delta BEFORE any client opens.
    videoSock.emit(
      "data",
      Buffer.concat([
        frameHdr(sps.length, 0n, { config: true }),
        sps,
        frameHdr(idr.length, 100n, { key: true }),
        idr,
        frameHdr(delta.length, 200n),
        delta.subarray(0, 3),
      ]),
    );
    videoSock.emit("data", delta.subarray(3));
    await waitFor(async () => (await health(harness)).body.frames === 2);

    // Late-joining client receives cached SPS/PPS + IDR + delta immediately
    // with ZERO reset-video writes to the control socket.
    const lateMeta = await harness.openWebSocket({ query: "?frame-meta=1" });
    const lateRaw = await harness.openWebSocket();
    expect(base.fakeControlSocket.writes).toHaveLength(0);
    expect(lateMeta.sent).toHaveLength(2);
    expect(lateRaw.sent).toHaveLength(2);

    const parsedKey = parseFramePacket(lateMeta.sent[0] as Buffer);
    expect(parsedKey.isKey).toBe(true);
    expect(parsedKey.timestamp).toBe(100);
    expect(Buffer.from(parsedKey.data)).toEqual(Buffer.concat([sps, idr]));
    expect(lateRaw.sent[0]).toEqual(Buffer.concat([sps, idr]));

    const parsedDelta = parseFramePacket(lateMeta.sent[1] as Buffer);
    expect(parsedDelta.isKey).toBe(false);
    expect(parsedDelta.timestamp).toBe(200);
    expect(Buffer.from(parsedDelta.data)).toEqual(delta);
    expect(lateRaw.sent[1]).toEqual(delta);

    // Live multi-chunk delta frame hits the zero-extra-copy headroom fast path.
    const liveDelta = Buffer.from([0, 0, 0, 1, 0x41, 0x11, 0x22, 0x33]);
    videoSock.emit("data", Buffer.concat([frameHdr(liveDelta.length, 300n), liveDelta.subarray(0, 2)]));
    videoSock.emit("data", liveDelta.subarray(2));
    expect(lateMeta.sent).toHaveLength(3);
    expect(lateRaw.sent).toHaveLength(3);
    const liveParsed = parseFramePacket(lateMeta.sent[2] as Buffer);
    expect(liveParsed.timestamp).toBe(300);
    expect(Buffer.from(liveParsed.data)).toEqual(liveDelta);
    expect(lateRaw.sent[2]).toEqual(liveDelta);

    // Push-mode clean EOF transitions session to "stopped".
    videoSock.emit("end");
    await waitForStatus(harness, "stopped");
  });

  test("push-based frame handling that throws marks the session errored, not uncaught", async () => {
    class MockVideoSock extends EventEmitter {
      destroyed = false;
      destroy() {
        this.destroyed = true;
        this.emit("close");
      }
    }
    const videoSock = new MockVideoSock();
    const reader = new FramedReader(videoSock as unknown as Socket);
    const base = fakeScrcpy("push-throw-device");
    const pushSession = {
      ...base,
      videoReader: reader,
      readFrame: () => readFrame(reader, 4),
    } as unknown as ScrcpySession;

    const harness = await createHarness({ sessions: [pushSession as never] });
    await Promise.resolve();
    const client = await harness.openWebSocket();
    client.getBufferedAmount = () => {
      throw new Error("injected buffered-amount failure");
    };

    const header = Buffer.alloc(12);
    header.writeBigUInt64BE((1n << 61n) | 100n, 0);
    const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
    header.writeUInt32BE(idr.length, 8);
    expect(() =>
      videoSock.emit("data", Buffer.concat([header, idr])),
    ).not.toThrow();

    await waitForStatus(harness, "error");
    expect((await health(harness)).body).toMatchObject({
      status: "error",
      lastError: expect.stringContaining("injected buffered-amount failure"),
    });
  });

  test("push-based FramedReader stream error marks session as errored", async () => {
    class MockVideoSock extends EventEmitter {
      destroyed = false;
      destroy() {
        this.destroyed = true;
        this.emit("close");
      }
    }
    const videoSock = new MockVideoSock();
    const reader = new FramedReader(videoSock as unknown as Socket);
    const base = fakeScrcpy("push-err-device");
    const pushSession = {
      ...base,
      videoReader: reader,
      readFrame: () => readFrame(reader, 4),
    } as unknown as ScrcpySession;

    const harness = await createHarness({ sessions: [pushSession as never] });
    await Promise.resolve();

    videoSock.emit("data", Buffer.alloc(6));
    videoSock.emit("end");
    await waitForStatus(harness, "error");
    expect((await health(harness)).body).toMatchObject({
      status: "error",
      lastErrorCode: "truncated-header",
    });
  });

  test("bounded GOP cache evicts oversized GOPs and falls back to reset-video", async () => {
    const harness = await createHarness();
    const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42]);
    const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88]);
    const delta = Buffer.from([0, 0, 0, 1, 0x41, 0x99]);

    harness.session.pushFrame({ type: "frame", data: sps, pts: 0n, isConfig: true, isKey: false });
    harness.session.pushFrame({ type: "frame", data: idr, pts: 1n, isConfig: false, isKey: true });
    for (let i = 0; i < 32; i++) {
      harness.session.pushFrame({ type: "frame", data: delta, pts: BigInt(i + 2), isConfig: false, isKey: false });
    }
    await waitFor(async () => (await health(harness)).body.frames === 33);

    // GOP exceeded MAX_CACHED_GOP_FRAMES, so new client falls back to reset-video.
    const ws = await harness.openWebSocket();
    expect(ws.sent).toHaveLength(0);
    await waitFor(() => harness.session.fakeControlSocket.writes.length === 1);
  });
});
