import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  FramedReader,
  ScrcpyStreamError,
  parseFrameHeader,
  parseVideoPreamble,
  readFrame,
} from "../src/scrcpy.ts";
import { SCRCPY_VERSION } from "../scripts/fetch-scrcpy.ts";
import {
  goldenBytes,
} from "./fixtures/protocol-golden.ts";

function frameHeader(
  protocol: 3 | 4,
  o: { pts?: bigint; size: number; config?: boolean; key?: boolean },
) {
  const h = Buffer.alloc(12);
  let flags = 0n;
  if (protocol === 4) {
    if (o.config) flags |= 1n << 62n;
    if (o.key) flags |= 1n << 61n;
  } else {
    if (o.config) flags |= 1n << 63n;
    if (o.key) flags |= 1n << 62n;
  }
  h.writeBigUInt64BE((o.pts ?? 0n) | flags, 0);
  h.writeUInt32BE(o.size, 8);
  return h;
}

function sessionHeader(width: number, height: number, clientResized: boolean) {
  const header = Buffer.alloc(12);
  header.writeUInt32BE(0x80000000 + (clientResized ? 1 : 0), 0);
  header.writeUInt32BE(width, 4);
  header.writeUInt32BE(height, 8);
  return header;
}

function videoPreamble(
  protocol: 3 | 4,
  options: { dummy: boolean; extra?: Buffer; codecId?: number },
): Buffer {
  const name = Buffer.alloc(64);
  name.write("Pixel 8", "utf8");
  const metadata = Buffer.alloc(protocol === 4 ? 16 : 12);
  metadata.writeUInt32BE(options.codecId ?? 0x68323634, 0);
  if (protocol === 4) {
    metadata.writeUInt32BE(0x80000000, 4);
    metadata.writeUInt32BE(720, 8);
    metadata.writeUInt32BE(1280, 12);
  } else {
    metadata.writeUInt32BE(720, 4);
    metadata.writeUInt32BE(1280, 8);
  }
  return Buffer.concat([
    ...(options.dummy ? [Buffer.of(0)] : []),
    name,
    metadata,
    options.extra ?? Buffer.alloc(0),
  ]);
}

class MockSock extends EventEmitter {
  destroyed = false;
  destroyCalls = 0;
  destroy() {
    this.destroyCalls++;
    this.destroyed = true;
    this.emit("close");
  }
}

function makeReader() {
  const s = new MockSock();
  return { s, r: new FramedReader(s as unknown as Socket) };
}

describe("scrcpy protocol goldens", () => {
  test("fixtures are pinned to the vendored scrcpy 4.0 protocol", () => {
    expect(SCRCPY_VERSION).toBe("4.0");
  });

  test("documented byte fixtures are accepted by the parser", () => {
    const name = Buffer.alloc(64);
    name.write("Pixel Golden", "utf8");
    for (const [protocol, tail] of [
      [3, "v3-preamble-tail"],
      [4, "v4-preamble-tail"],
    ] as const) {
      expect(
        parseVideoPreamble(Buffer.concat([name, Buffer.from(goldenBytes(tail))])),
      ).toMatchObject({ protocol, width: 1080, height: 1920 });
    }

    expect(
      parseFrameHeader(Buffer.from(goldenBytes("v3-key-header")), 3),
    ).toMatchObject({ kind: "frame", pts: 42n, isKey: true });
    expect(
      parseFrameHeader(Buffer.from(goldenBytes("v4-key-header")), 4),
    ).toMatchObject({ kind: "frame", pts: 42n, isKey: true });
    expect(
      parseFrameHeader(Buffer.from(goldenBytes("v4-resize")), 4),
    ).toEqual({
      kind: "session",
      clientResized: true,
      width: 1080,
      height: 1920,
    });
    // Built from the documented layout (bit 31 session, bit 0 client
    // resized, then width and height) rather than a copy of the constant.
    const documented = Buffer.alloc(12);
    documented.writeUInt32BE(0x8000_0000 + 0x1, 0);
    documented.writeUInt32BE(1080, 4);
    documented.writeUInt32BE(1920, 8);
    expect(Buffer.from(goldenBytes("v4-resize"))).toEqual(documented);
  });

  test.each([
    { protocol: 3 as const, dummy: false },
    { protocol: 3 as const, dummy: true },
    { protocol: 4 as const, dummy: false },
    { protocol: 4 as const, dummy: true },
  ])("parses v$protocol preamble (dummy=$dummy)", ({ protocol, dummy }) => {
    const extra = Buffer.of(0xaa, 0xbb, 0xcc);
    expect(parseVideoPreamble(videoPreamble(protocol, { dummy, extra }))).toEqual({
      deviceName: "Pixel 8",
      codecName: "h264",
      width: 720,
      height: 1280,
      protocol,
      extra,
    });
  });

  test("v3 config and key headers match emitted flag layouts", () => {
    expect(
      parseFrameHeader(Buffer.from("800000000000000000000004", "hex"), 3),
    ).toEqual({
      kind: "frame",
      size: 4,
      pts: 0n,
      isConfig: true,
      isKey: false,
    });
    expect(
      parseFrameHeader(Buffer.from("400000000000007b00000004", "hex"), 3),
    ).toEqual({
      kind: "frame",
      size: 4,
      pts: 123n,
      isConfig: false,
      isKey: true,
    });
  });

  test("v4 config and key headers match emitted flag layouts", () => {
    expect(
      parseFrameHeader(Buffer.from("400000000000000000000004", "hex"), 4),
    ).toEqual({
      kind: "frame",
      size: 4,
      pts: 0n,
      isConfig: true,
      isKey: false,
    });
    expect(
      parseFrameHeader(Buffer.from("200000000000007b00000004", "hex"), 4),
    ).toEqual({
      kind: "frame",
      size: 4,
      pts: 123n,
      isConfig: false,
      isKey: true,
    });
  });

  test.each([
    {
      resized: false,
      header: "80000000000002d000000500",
    },
    {
      resized: true,
      header: "80000001000002d000000500",
    },
  ])("v4 session header exposes resized=$resized", ({ resized, header }) => {
    expect(parseFrameHeader(Buffer.from(header, "hex"), 4)).toEqual({
      kind: "session",
      clientResized: resized,
      width: 720,
      height: 1280,
    });
  });

  test("fragmented dummy v4 preamble is reassembled exactly", async () => {
    const { s, r } = makeReader();
    const promise = r
      .read(81, "header")
      .then((buffer) => parseVideoPreamble(buffer));
    const preamble = videoPreamble(4, { dummy: true });
    for (const chunk of [
      preamble.subarray(0, 1),
      preamble.subarray(1, 17),
      preamble.subarray(17, 64),
      preamble.subarray(64),
    ]) {
      s.emit("data", chunk);
    }
    expect(await promise).toEqual({
      deviceName: "Pixel 8",
      codecName: "h264",
      width: 720,
      height: 1280,
      protocol: 4,
      extra: Buffer.alloc(0),
    });
  });

  test("fragmented v3 frame preserves flags, pts, and payload", async () => {
    const { s, r } = makeReader();
    const promise = readFrame(r, 3);
    const packet = Buffer.concat([
      Buffer.from("400000000000002a00000004", "hex"),
      Buffer.of(1, 2, 3, 4),
    ]);
    for (const byte of packet) s.emit("data", Buffer.of(byte));
    expect(await promise).toEqual({
      type: "frame",
      data: Buffer.of(1, 2, 3, 4),
      pts: 42n,
      isConfig: false,
      isKey: true,
    });
  });

  test("fragmented v4 session packet preserves session flags", async () => {
    const { s, r } = makeReader();
    const promise = readFrame(r, 4);
    const header = sessionHeader(720, 1280, true);
    s.emit("data", header.subarray(0, 3));
    s.emit("data", header.subarray(3, 11));
    s.emit("data", header.subarray(11));
    expect(await promise).toEqual({
      type: "session",
      width: 720,
      height: 1280,
      clientResized: true,
    });
  });
});

test("clean EOF when stream ends before a header (read after end)", async () => {
  const { s, r } = makeReader();
  s.emit("end");
  const err = await r.read(12, "header").catch((e) => e);
  expect(err).toBeInstanceOf(ScrcpyStreamError);
  expect(err.code).toBe("clean-eof");
});

test("overflow destroys reader and cannot resume", async () => {
  const { s, r } = makeReader();
  s.emit("data", Buffer.allocUnsafe(33 * 1024 * 1024));
  const err = await r.read(4, "header").catch((e) => e);
  expect(err.code).toBe("reader-overflow");
  expect(s.destroyed).toBe(true);
  s.emit("data", Buffer.allocUnsafe(33 * 1024 * 1024));
  expect(s.destroyCalls).toBe(1);
  const err2 = await r.read(4, "header").catch((e) => e);
  expect(err2.code).toBe("reader-overflow");
});

// The server maps readFrame's result to a terminal status: null → "stopped"
// (clean shutdown), thrown ScrcpyStreamError → "error" with code/meta.
describe("readFrame terminal mapping", () => {
  test("clean EOF at a frame boundary returns null (→ status 'stopped')", async () => {
    const { s, r } = makeReader();
    s.emit("end");
    expect(await readFrame(r, 4)).toBeNull();
  });

  test("truncated header throws truncated-header (→ status 'error')", async () => {
    const { s, r } = makeReader();
    s.emit("data", Buffer.alloc(6));
    s.emit("end");
    const err = await readFrame(r, 4).catch((e) => e);
    expect(err).toBeInstanceOf(ScrcpyStreamError);
    expect(err.code).toBe("truncated-header");
  });

  test("truncated payload throws truncated-payload (→ status 'error')", async () => {
    const { s, r } = makeReader();
    s.emit("data", frameHeader(4, { size: 100 }));
    s.emit("data", Buffer.alloc(40));
    s.emit("end");
    const err = await readFrame(r, 4).catch((e) => e);
    expect(err).toBeInstanceOf(ScrcpyStreamError);
    expect(err.code).toBe("truncated-payload");
    expect(err.meta).toEqual({ needed: 100, had: 40 });
  });

  test("zero-size frame header throws invalid-frame-size (→ status 'error')", async () => {
    const { s, r } = makeReader();
    s.emit("data", frameHeader(4, { size: 0 }));
    const err = await readFrame(r, 4).catch((e) => e);
    expect(err).toBeInstanceOf(ScrcpyStreamError);
    expect(err.code).toBe("invalid-frame-size");
  });

  test("returns a complete buffered frame by view, even after EOF", async () => {
    const { s, r } = makeReader();
    const packet = Buffer.concat([
      frameHeader(4, { size: 4, key: true }),
      Buffer.of(1, 2, 3, 4),
    ]);
    s.emit("data", packet);
    s.emit("end");
    const frame = await readFrame(r, 4);
    expect(frame).toMatchObject({
      type: "frame",
      isKey: true,
      data: Buffer.of(1, 2, 3, 4),
    });
    if (frame?.type !== "frame") throw new Error("expected a frame");
    expect(frame.data.buffer).toBe(packet.buffer);
    expect(frame.data.byteOffset).toBe(packet.byteOffset + 12);
    expect(await readFrame(r, 4)).toBeNull();
  });

  test("waits for a payload arriving after its header and preserves the next frame", async () => {
    const { s, r } = makeReader();
    const next = readFrame(r, 4);
    s.emit("data", Buffer.concat([frameHeader(4, { size: 4 }), Buffer.of(1)]));
    await Promise.resolve();
    s.emit("data", Buffer.concat([
      Buffer.of(2, 3, 4),
      frameHeader(4, { size: 1, pts: 99n }),
      Buffer.of(5),
    ]));
    expect(await next).toMatchObject({ data: Buffer.of(1, 2, 3, 4) });
    expect(await readFrame(r, 4)).toMatchObject({ pts: 99n, data: Buffer.of(5) });
  });
});

describe("FramedReader push packet pump", () => {
  test("delivers v4 session, config, key, and multi-chunk delta frames with headroom", async () => {
    const { s, r } = makeReader();
    const packets: unknown[] = [];
    let ended = false;
    let error: Error | null = null;

    r.startPacketPump(4, {
      headroomBytes: 24,
      onPacket: (packet) => packets.push(packet),
      onEnd: () => {
        ended = true;
      },
      onError: (err) => {
        error = err;
      },
    });
    await Promise.resolve();

    // Session + config + keyframe in one contiguous chunk (fast path).
    const configPayload = Buffer.of(0, 0, 0, 1, 0x67, 0x42);
    const keyPayload = Buffer.of(0, 0, 0, 1, 0x65, 0x88);
    s.emit(
      "data",
      Buffer.concat([
        sessionHeader(1080, 1920, true),
        frameHeader(4, { size: configPayload.length, config: true }),
        configPayload,
        frameHeader(4, { size: keyPayload.length, pts: 100n, key: true }),
        keyPayload,
      ]),
    );

    // Multi-chunk delta frame gets a private 24-byte headroom buffer.
    const deltaHeader = frameHeader(4, { size: 6, pts: 200n });
    s.emit("data", deltaHeader.subarray(0, 5));
    s.emit("data", Buffer.concat([deltaHeader.subarray(5), Buffer.of(1, 2)]));
    s.emit("data", Buffer.of(3, 4, 5, 6));
    s.emit("end");

    expect(error).toBeNull();
    expect(ended).toBe(true);
    expect(packets).toHaveLength(4);
    expect(packets[0]).toEqual({
      type: "session",
      width: 1080,
      height: 1920,
      clientResized: true,
    });
    expect(packets[1]).toEqual({
      type: "frame",
      data: configPayload,
      pts: 0n,
      isConfig: true,
      isKey: false,
    });
    expect(packets[2]).toEqual({
      type: "frame",
      data: keyPayload,
      pts: 100n,
      isConfig: false,
      isKey: true,
    });
    const delta = packets[3] as {
      type: "frame";
      data: Buffer;
      frameBuffer?: Buffer;
      pts: bigint;
      isConfig: boolean;
      isKey: boolean;
    };
    expect(delta.pts).toBe(200n);
    expect(delta.isKey).toBe(false);
    expect(delta.data).toEqual(Buffer.of(1, 2, 3, 4, 5, 6));
    expect(delta.frameBuffer).toBeDefined();
    expect(delta.frameBuffer!.length).toBe(24 + 6);
    expect(delta.frameBuffer!.subarray(24)).toEqual(delta.data);
  });

  test("delivers v3 frames with high-bit PTS and reports truncation, invalid size, and socket errors", async () => {
    {
      const { s, r } = makeReader();
      const packets: unknown[] = [];
      let ended = false;
      const highPts = (1n << 33n) | 7n;
      r.prepend(
        Buffer.concat([
          frameHeader(3, { size: 2, pts: highPts, key: true }),
          Buffer.of(9, 8),
        ]),
      );
      r.startPacketPump(3, {
        onPacket: (packet) => packets.push(packet),
        onEnd: () => {
          ended = true;
        },
        onError: () => {},
      });
      await Promise.resolve();
      s.emit("end");
      expect(ended).toBe(true);
      expect(packets).toEqual([
        {
          type: "frame",
          data: Buffer.of(9, 8),
          pts: highPts,
          isConfig: false,
          isKey: true,
        },
      ]);
    }

    // Truncated header
    {
      const { s, r } = makeReader();
      const codes: string[] = [];
      r.startPacketPump(4, {
        onPacket: () => {},
        onEnd: () => {},
        onError: (err) => {
          codes.push(err.code);
        },
      });
      await Promise.resolve();
      s.emit("data", Buffer.alloc(5));
      s.emit("end");
      expect(codes).toEqual(["truncated-header"]);
    }

    // Truncated payload
    {
      const { s, r } = makeReader();
      const codes: string[] = [];
      r.startPacketPump(4, {
        onPacket: () => {},
        onEnd: () => {},
        onError: (err) => {
          codes.push(err.code);
        },
      });
      await Promise.resolve();
      s.emit("data", frameHeader(4, { size: 10 }));
      s.emit("data", Buffer.alloc(3));
      s.emit("end");
      expect(codes).toEqual(["truncated-payload"]);
    }

    // Invalid frame size
    {
      const { s, r } = makeReader();
      const codes: string[] = [];
      r.startPacketPump(4, {
        onPacket: () => {},
        onEnd: () => {},
        onError: (err) => {
          codes.push(err.code);
        },
      });
      await Promise.resolve();
      s.emit("data", frameHeader(4, { size: 0 }));
      expect(codes).toEqual(["invalid-frame-size"]);
      expect(s.destroyed).toBe(true);
    }

    // Pre-existing error before startPacketPump
    {
      const { s, r } = makeReader();
      const codes: string[] = [];
      s.emit("error", new Error("ECONNRESET"));
      r.startPacketPump(4, {
        onPacket: () => {},
        onEnd: () => {},
        onError: (err) => {
          codes.push(err.code);
        },
      });
      await Promise.resolve();
      expect(codes).toEqual(["socket-error"]);
    }

    // Stop detaches before subsequent data
    {
      const { s, r } = makeReader();
      const packets: unknown[] = [];
      const stop = r.startPacketPump(4, {
        onPacket: (packet) => packets.push(packet),
        onEnd: () => {},
        onError: () => {},
      });
      await Promise.resolve();
      stop();
      s.emit("data", Buffer.concat([frameHeader(4, { size: 2 }), Buffer.of(1, 2)]));
      expect(packets).toHaveLength(0);
    }
  });
});
