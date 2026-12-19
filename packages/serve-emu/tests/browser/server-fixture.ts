// Test-only adapter: production Bun HTTP/WS handlers and built UI, deterministic
// scrcpy transport. No fixture endpoint is shipped in the package.
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { startServer, type ServerDependencies } from "../../src/server.ts";
import { ControlInputQueue } from "../../src/control-input-queue.ts";
import { FramedReader, readFrame, type ScrcpySession } from "../../src/scrcpy.ts";
import {
  DEFAULT_ENCODER_OPTIONS,
  FakeEncoder,
  loadGop,
  type EncoderOptions,
} from "./fake-encoder.ts";

const port = Number(process.env.SERVE_EMU_FIXTURE_PORT ?? 33117);
const token = process.env.SERVE_EMU_FIXTURE_TOKEN || undefined;
const benchmark = process.env.SERVE_EMU_FIXTURE_BENCHMARK === "1";
const gop = loadGop(
  Buffer.from(await Bun.file(new URL("gop-red-green.h264", import.meta.url)).arrayBuffer()),
);
  if (benchmark) {
    // An Annex-B filler NAL makes the fixture exercise transport at roughly
    // 8 Mbps and 30 fps while keeping its tiny, repeatable H.264 picture.
    const filler = Buffer.alloc(32 * 1024, 0xff);
    filler.set([0, 0, 0, 1, 12], 0);
    filler[filler.length - 1] = 0x80;
    gop.idr = Buffer.concat([gop.idr, filler]);
    gop.deltas = gop.deltas.map((delta) => Buffer.concat([delta, filler]));
  }
let encoderOptions: EncoderOptions = { ...DEFAULT_ENCODER_OPTIONS };
const encoders = new Map<string, FakeEncoder>();
let rejectInput = false;
type TestPacket = { serial: string; type: number; action: number; pointerId: string | null };
const packets: TestPacket[] = [];
const sessions = new Map<string, ControlInputQueue>();
// The video stream is v4-framed bytes from FakeEncoder, read by the
// production FramedReader/readFrame, as for a real scrcpy server.
const openScrcpy = async (serial: string): Promise<ScrcpySession> => {
  encoders.get(serial)?.stop();
  const encoder = new FakeEncoder(gop, { width: 64, height: 64 }, benchmark ? 33 : 100);
  encoder.options = { ...encoderOptions };
  encoders.set(serial, encoder);
  const reader = new FramedReader(encoder.socket as unknown as Socket);
  encoder.start();
  return {
    transport: "scrcpy",
    serial,
    protocol: 4,
    meta: { deviceName: serial, codecId: "h264", width: 64, height: 64 },
    videoReader: reader,
    proc: new EventEmitter(),
    controlSocket: new EventEmitter(),
    readFrame: () => readFrame(reader, 4),
    async close() {
      encoder.stop();
    },
  } as unknown as ScrcpySession;
};

// Never outputs, so the decode queue only grows. Each key chunk it is asked
// to decode is reported to /__test/decoded, so a test can tell whether the
// key frame that ends a recovery was decoded or dropped.
const slowDecoder = `
const NativeDecoder = globalThis.VideoDecoder;
globalThis.VideoDecoder = class {
  state = "unconfigured"; decodeQueueSize = 0;
  configure() { this.state = "configured"; }
  decode(chunk) {
    this.decodeQueueSize++;
    if (chunk && chunk.type === "key") fetch("/__test/decoded", { method: "POST" }).catch(() => {});
  }
  close() {
    this.state = "closed";
    this.decodeQueueSize = 0;
    if (new URL(location.href).searchParams.get("slow") === "once") globalThis.VideoDecoder = NativeDecoder;
  }
};
`;
let decodedKeyframes = 0;
// When set, every WebSocket opens and closes at once with 1012 and no video,
// as ws.ts does for a socket whose device session is no longer current.
let restartCloses = false;
let wsOpens = 0;
const serve: ServerDependencies["serve"] = ((options: any) => {
  const productionFetch = options.fetch;
  const productionOpen = options.websocket.open;
  return Bun.serve({
    ...options,
    websocket: {
      ...options.websocket,
      open(ws: any) {
        wsOpens++;
        if (!restartCloses) return productionOpen(ws);
        ws.send(JSON.stringify({ ok: false, code: "session_changed", error: "device session changed" }));
        ws.close(1012, "device session changed");
      },
    },
    async fetch(req: Request, server: any) {
      const url = new URL(req.url);
      if (url.pathname === "/__test/control" && req.method === "POST") {
        const body = (await req.json()) as {
          reject?: boolean;
          clear?: boolean;
          encoder?: Partial<EncoderOptions>;
          restartCloses?: boolean;
        };
        rejectInput = body.reject === true;
        restartCloses = body.restartCloses === true;
        if (body.clear) {
          wsOpens = 0;
          packets.length = 0;
          decodedKeyframes = 0;
          encoderOptions = { ...DEFAULT_ENCODER_OPTIONS };
        }
        if (body.encoder) encoderOptions = { ...encoderOptions, ...body.encoder };
        for (const encoder of encoders.values()) encoder.options = { ...encoderOptions };
        return Response.json({ ok: true });
      }
      if (url.pathname === "/__test/ws-opens") return Response.json({ opens: wsOpens });
      if (url.pathname === "/__test/decoded") {
        if (req.method === "POST") decodedKeyframes++;
        return Response.json({ keyframes: decodedKeyframes });
      }
      if (url.pathname === "/__test/encoder")
        return Response.json(
          Object.fromEntries([...encoders].map(([serial, encoder]) => [serial, encoder.stats])),
        );
      if (url.pathname === "/__test/packets")
        return Response.json({
          packets,
          queues: Object.fromEntries(
            [...sessions].map(([serial, q]) => [serial, q.snapshot()]),
          ),
        });
      // The test marks the stream worker's script (found by its Worker name,
      // not its chunk name) with ?slow.
      if (url.pathname.startsWith("/assets/") && url.searchParams.has("slow")) {
        const file = Bun.file(
          new URL(`../../dist/ui${url.pathname}`, import.meta.url),
        );
        return new Response(slowDecoder + (await file.text()), {
          headers: { "Content-Type": "text/javascript" },
        });
      }
      return productionFetch(req, server);
    },
  });
}) as typeof Bun.serve;

const started = await startServer(
  { serial: "device-a", port, token },
  {
    openScrcpy,
    serve,
    listDevices: async () =>
      ["device-a", "device-b"].map((serial) => ({ serial, state: "device" })),
    listAvds: async () => [],
    listRunningAvds: async () => [],
    async loadAccessibility(serial) {
      // Derive the screen from completed touches. Clearing packets resets it.
      const opened = packets.some((p) => p.serial === serial && p.type === 2 && p.action === 1);
      const labels = opened ? ["Order details", "Close order"] : ["Orders", "Open order"];
      return {
        ok: true,
        capturedAt: new Date().toISOString(),
        nodes: labels.map((text, index) => ({
          id: String(index),
          text,
          contentDescription: "",
          resourceId: "",
          packageName: "com.example.orders",
          className: index ? "android.widget.Button" : "android.widget.TextView",
          clickable: index === 1,
          enabled: true,
          bounds: { left: 0, top: index * 32, right: 64, bottom: (index + 1) * 32 },
        })),
      };
    },
    createInputQueue(session) {
      const queue = new ControlInputQueue({
        writer: {
          async write(packet) {
            if (packet[0] === 17) encoders.get(session.serial)?.requestReset();
            if (rejectInput && packet[0] !== 17)
              throw new Error("injected device input failure");
            packets.push({
              serial: session.serial,
              type: packet[0]!,
              action: packet[1] ?? -1,
              pointerId:
                packet[0] === 2 ? packet.readBigUInt64BE(2).toString() : null,
            });
          },
        },
      });
      sessions.set(session.serial, queue);
      return queue;
    },
  },
);
if (benchmark) process.send?.(started.server.port);
process.on("SIGTERM", () => void started.stop().then(() => process.exit(0)));
process.on("SIGINT", () => void started.stop().then(() => process.exit(0)));
