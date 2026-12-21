import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { adbText, terminateChild } from "./adb-command.ts";
import { ApiError } from "./api/api-error.ts";
import { parseAccessibilitySnapshot } from "./shared/api-contracts.ts";

const DEX = join(import.meta.dir, "..", "vendor", "tree-reader.dex");
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_FRAME = 34 * 1024 * 1024;
// A tree update can precede the corresponding frame by several refreshes.
// Give the display three 60 Hz frames from tap completion, including time
// already spent checking the tree. This does not guarantee an idle app.
const POST_TAP_MS = 50;

// The device sends a zlib stream of RGBA scanlines. Add the PNG container
// without decoding or recompressing the pixels on the server.
function screenshotPng(frame: Buffer) {
  if (!frame.length) return null; // Device requested a native screencap.
  if (frame.length < 10) throw new Error("Short screenshot");
  const width = frame.readUInt32BE(0), height = frame.readUInt32BE(4);
  if (!width || !height || (width * 4 + 1) * height > 32 * 1024 * 1024) {
    throw new Error("Invalid screenshot size");
  }
  const data = frame.subarray(8);
  const png = Buffer.alloc(57 + data.length);
  png.write("89504e470d0a1a0a", 0, "hex");
  let offset = 8;
  function chunk(type: string, payload: Buffer) {
    png.writeUInt32BE(payload.length, offset);
    png.write(type, offset + 4, "ascii");
    payload.copy(png, offset + 8);
    const end = offset + 8 + payload.length;
    png.writeUInt32BE(crc32(png.subarray(offset + 4, end)), end);
    offset = end + 4;
  }
  chunk("IHDR", Buffer.concat([frame.subarray(0, 8), Buffer.from([8, 6, 0, 0, 0])]));
  chunk("IDAT", data);
  chunk("IEND", Buffer.alloc(0));
  return png;
}

function launch(serial: string, remote: string) {
  const child = spawn("adb", [
    "-s", serial, "shell", "-T", "CLASSPATH=" + remote,
    "app_process", "/", "dev.serveemu.TreeReader",
  ], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.on("error", () => child.stdout.destroy());
  child.stdin.on("error", () => child.stdout.destroy());
  const output = child.stdout[Symbol.asyncIterator]();

  return {
    async screenshot() {
      child.stdin.write("S");
      const header = Buffer.alloc(4);
      let filled = 0;
      let frame: Buffer | undefined;
      for (;;) {
        const { done, value } = await output.next();
        if (done) throw new Error("Reader disconnected");
        let chunk = value as Buffer;
        if (!frame) {
          const copied = chunk.copy(header, filled);
          filled += copied;
          if (filled < header.length) continue;
          const length = header.readUInt32BE();
          if (length > MAX_FRAME) throw new Error("Screenshot too large");
          frame = Buffer.alloc(length);
          filled = 0;
          chunk = chunk.subarray(copied);
        }
        if (filled + chunk.length > frame.length) throw new Error("Unexpected trailing data");
        filled += chunk.copy(frame, filled);
        if (filled === frame.length) return screenshotPng(frame);
      }
    },
    async dump() {
      child.stdin.write("D");
      const chunks: Buffer[] = [];
      let bytes = 0;
      for (;;) {
        const { done, value } = await output.next();
        if (done) throw new Error("Reader disconnected");
        const chunk = value as Buffer;
        bytes += chunk.length;
        if (bytes > MAX_BYTES) throw new Error("Tree too large");
        chunks.push(chunk);
        const newline = chunk.indexOf(10);
        if (newline === -1) continue;
        if (newline !== chunk.length - 1) throw new Error("Unexpected trailing data");
        return parseAccessibilitySnapshot({
          ok: true,
          capturedAt: new Date().toISOString(),
          nodes: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        });
      }
    },
    async stop() {
      child.stdin.end();
      // Allow the shell to disconnect UiAutomation before stopping adb.
      const closed = await Promise.race([exited.then(() => true), Bun.sleep(300).then(() => false)]);
      if (!closed) await terminateChild(child, { exited, graceMs: 500, label: "tree reader" });
    },
  };
}

type Reader = ReturnType<typeof launch>;

/** One lazy, private adb pipe per session. Never interleave tree and PNG replies. */
export class TreeReader {
  readonly #remote = "/data/local/tmp/serve-emu-tree-" + randomUUID() + ".dex";
  #opening?: Promise<Reader>;
  #tail = Promise.resolve();
  #pending = 0;
  #captureAfter = 0;
  #closing?: Promise<void>;
  #pushed = false;

  constructor(private readonly serial: string, readonly screenshots = false) {}

  get enabled() { return !this.#closing; }

  async #open(signal: AbortSignal) {
    const run = (args: string[]) => adbText(
      this.serial, args, { timeout: 4_000, operation: "start tree reader" }, { signal },
    );
    const sdk = await run(["shell", "getprop", "ro.build.version.sdk"]);
    // UiAutomation.clearCache() is available from API 34.
    if (!(Number(sdk) >= 34)) throw new Error("Requires Android 14");
    this.#pushed = true;
    await run(["push", DEX, this.#remote]);
    await run(["shell", "chmod", "400", this.#remote]);
    signal.throwIfAborted();
    return launch(this.serial, this.#remote);
  }

  read(signal: AbortSignal) {
    return this.#enqueue(signal, reader => reader.dump());
  }

  noteTap() {
    this.#captureAfter = performance.now() + POST_TAP_MS;
  }

  screenshot(session: AbortSignal, request: AbortSignal) {
    return this.#enqueue(session, reader => reader.screenshot(), request);
  }

  async #enqueue<T>(
    signal: AbortSignal,
    operation: (reader: Reader) => Promise<T>,
    screenshotRequest?: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (this.#pending >= 16) throw new ApiError(503, "service_unavailable", "Inspection queue full");
    this.#pending++;
    const result = this.#tail.then(async () => {
      if (screenshotRequest) {
        screenshotRequest.throwIfAborted();
        const remaining = this.#captureAfter - performance.now();
        if (remaining > 0) await Bun.sleep(Math.ceil(remaining));
        screenshotRequest.throwIfAborted();
      }
      return this.#run(signal, operation);
    });
    this.#tail = result.then(() => {}, () => {});
    try {
      return await result;
    } finally {
      this.#pending--;
    }
  }

  async #run<T>(signal: AbortSignal, operation: (reader: Reader) => Promise<T>) {
    signal.throwIfAborted();
    if (!this.enabled) return null;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    const abort = Promise.withResolvers<never>();
    const onAbort = () => abort.reject(deadline.reason);
    deadline.addEventListener("abort", onAbort, { once: true });
    try {
      this.#opening ??= this.#open(deadline);
      const reader = await Promise.race([this.#opening, abort.promise]);
      return await Promise.race([operation(reader), abort.promise]);
    } catch {
      // Never log JSON parse errors or device output, which can contain screen text.
      await this.close();
      signal.throwIfAborted();
      console.warn("Android inspection helper unavailable. Using standard commands for this session.");
      return null;
    } finally {
      deadline.removeEventListener("abort", onAbort);
    }
  }

  close(): Promise<void> {
    return this.#closing ??= this.#cleanup();
  }

  async #cleanup() {
    const reader = await this.#opening?.catch(() => undefined);
    await reader?.stop().catch(() => {});
    if (this.#pushed) {
      await adbText(this.serial, ["shell", "rm", "-f", this.#remote], {
        timeout: 2_000, operation: "remove tree reader",
      }).catch(() => {});
    }
  }
}
