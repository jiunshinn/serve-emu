import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { terminateChild } from "./adb-command.ts";
import { apksimAccessibility, apksimScreenshot } from "./apksim-inspection.ts";
import { compileApksimGesture, readApksimFrame } from "./apksim-protocol.ts";
import { ControlInputQueue, SocketControlWriter } from "./control-input-queue.ts";
import { FramedReader, SCRCPY_DEFAULTS, ScrcpyStreamError, type ScrcpySession, type StartOpts, type VideoPacket } from "./scrcpy.ts";

export type ApksimOptions = { apk: string; image?: string };
export type ApksimSession = Pick<ScrcpySession,
  "serial" | "proc" | "controlSocket" | "meta" | "readFrame" | "close"
> & {
  transport: "apksim";
  inputQueue: ControlInputQueue;
  requestKeyFrame: () => Promise<void>;
  screenshot: (signal: AbortSignal) => Promise<Buffer>;
  accessibility: (signal: AbortSignal) => ReturnType<typeof apksimAccessibility>;
};
export type StreamSession = ScrcpySession | ApksimSession;

async function localPort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  server.close();
  if (!addr || typeof addr === "string") throw new Error("Cannot allocate apksim port");
  return addr.port;
}

async function reply(reader: FramedReader) {
  let line = "";
  while (line.length < 512) {
    const byte = (await reader.read(1, "header"))[0];
    if (byte === 10) return line.trim();
    line += String.fromCharCode(byte);
  }
  throw new Error("Oversized apksim response");
}

async function connect(port: number, token: string, signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    const socket = createConnection(port, "127.0.0.1");
    const reader = new FramedReader(socket);
    const abort = () => socket.destroy();
    signal.addEventListener("abort", abort, { once: true });
    let authenticated: boolean;
    try {
      await once(socket, "connect", { signal });
      socket.setNoDelay(true);
      socket.write("auth " + token + "\n");
      authenticated = await reply(reader) === "ok";
    } catch {
      socket.destroy();
      // Docker may accept TCP before the app starts its control listener.
      await sleep(50, undefined, { signal });
      continue;
    } finally {
      signal.removeEventListener("abort", abort);
    }
    if (authenticated) return reader;
    socket.destroy();
    throw new Error("apksim authentication failed");
  }
}

function inputQueue(reader: FramedReader) {
  const writer = new SocketControlWriter(reader.sock);
  return new ControlInputQueue({
    compile: compileApksimGesture,
    singlePointer: true,
    writer: {
      async write(packet, signal) {
        reader.sock.setTimeout(5000);
        try {
          await writer.write(packet, signal);
          if (await reply(reader) !== "ok") throw new Error("apksim rejected input");
        } finally {
          reader.sock.setTimeout(0);
        }
      },
      close: (error) => writer.close(error),
    },
  });
}

export async function startApksim(opts: StartOpts & ApksimOptions): Promise<ApksimSession> {
  opts.signal?.throwIfAborted();
  const apk = await realpath(opts.apk);
  if (!apk.toLowerCase().endsWith(".apk") || !(await stat(apk)).isFile())
    throw new Error("--apk must name an APK file");
  const fps = opts.maxFps ?? SCRCPY_DEFAULTS.maxFps;
  const bitRate = opts.bitRate ?? SCRCPY_DEFAULTS.bitRate;
  const kbps = Math.round(bitRate / 1000);
  if (!Number.isInteger(fps) || fps < 1 || fps > 120)
    throw new Error("apksim requires 1–120 fps");
  if (!Number.isFinite(bitRate) || bitRate < 1000 || kbps > 2_147_483)
    throw new Error("apksim requires an H.264 bit rate between 1000 and 2147483000 bps");
  const image = opts.image;
  if (image && (!/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$/.test(image) || apk.includes(",")))
    throw new Error("Invalid Docker image or APK mount path");
  const port = await localPort();
  // Native control commands split paths on whitespace. Docker mount
  // specifications also use commas as field delimiters.
  const root = /[\s,]/.test(tmpdir()) ? "/tmp" : tmpdir();
  const dir = await mkdtemp(join(root, "serve-emu-apksim-"));
  const output = join(dir, "captures");
  const file = join(dir, "token");
  const token = randomBytes(32).toString("hex");
  const name = "serve-emu-" + randomBytes(8).toString("hex");
  const args = ["--headless", "--control", String(port), "--max-fps", String(fps), "--control-token-file"];
  const sockets: Socket[] = [];
  const startup = new AbortController();
  const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(60_000), ...(opts.signal ? [opts.signal] : [])]);
  const abort = () => { for (const socket of sockets) socket.destroy(); };
  signal.addEventListener("abort", abort, { once: true });
  let stopProcess: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    abort();
    try {
      await stopProcess?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  })();
  try {
    await mkdir(output, { mode: 0o700 });
    await writeFile(file, token, { mode: 0o600 });
    signal.throwIfAborted();
    const proc = image
      ? spawn("docker", ["run", "--pull=never", "--rm", "--init", "--name", name,
          "-p", "127.0.0.1:" + port + ":" + port,
          "--mount", "type=bind,src=" + apk + ",dst=/app.apk,readonly",
          "--mount", "type=bind,src=" + file + ",dst=/control-token,readonly",
          "--mount", "type=bind,src=" + output + ",dst=/captures",
          image, ...args, "/control-token", "--control-bind", "0.0.0.0", "/app.apk"])
      : spawn("apksim", [...args, file, apk]);
    proc.stdin.end();
    proc.stdout.resume();
    let diagnostic = "";
    proc.stderr.on("data", (bytes) => { diagnostic = (diagnostic + bytes.toString()).slice(-1024); });
    const exited = new Promise<void>((resolve) => {
      proc.once("error", (error) => {
        startup.abort(new Error("Could not start " + (image ? "Docker" : "apksim") + ": " + error.message));
        resolve();
      });
      proc.once("exit", (code) => {
        startup.abort(new Error("apksim exited (" + code + "): " + diagnostic.trim()));
        resolve();
      });
    });
    stopProcess = async () => {
      if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
        if (image) await promisify(execFile)("docker", ["stop", "-t", "1", name], { timeout: 5000 }).catch(() => {});
        await terminateChild(proc, { exited, graceMs: 1500, label: "apksim" });
      }
    };
    const video = await connect(port, token, signal);
    sockets.push(video.sock);
    signal.throwIfAborted();
    video.sock.write("stream 80 h264 " + kbps + " bars\n");
    if (await reply(video) !== "ok stream h264") throw new Error("apksim requires an H.264 encoder");
    const first = await readApksimFrame(video);
    if (!first.packet.isKey) throw new Error("apksim did not send an initial keyframe");
    const control = await connect(port, token, signal);
    sockets.push(control.sock);
    signal.throwIfAborted();
    control.sock.on("timeout", () => control.sock.destroy(new Error("apksim input timed out")));
    control.sock.once("close", () => video.sock.destroy());
    const meta = { deviceName: "apksim", codecId: "h264", width: first.width, height: first.height };
    let pending: VideoPacket | null = first.packet;
    const keyWriter = new SocketControlWriter(video.sock);
    return {
      transport: "apksim", serial: opts.serial, proc, meta, controlSocket: control.sock,
      inputQueue: inputQueue(control),
      screenshot: (signal) => apksimScreenshot({ port, token }, output, !!image, signal),
      accessibility: (signal) => apksimAccessibility({ port, token }, signal),
      requestKeyFrame: () => keyWriter.write(Buffer.from("key\n"), startup.signal),
      async readFrame() {
        if (pending) {
          const packet = pending;
          pending = null;
          return packet;
        }
        let next;
        try {
          next = await readApksimFrame(video);
        } catch (err) {
          if (err instanceof ScrcpyStreamError && err.code === "clean-eof") return null;
          throw err;
        }
        const { width, height, packet } = next;
        if (width === meta.width && height === meta.height) return packet;
        meta.width = width;
        meta.height = height;
        pending = packet;
        return { type: "session", width, height, clientResized: false };
      },
      close,
    };
  } catch (error) {
    const cause = signal.aborted ? signal.reason : error;
    await close();
    throw cause;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
