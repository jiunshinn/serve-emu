import { mkdtemp, open, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, join } from "node:path";
import { parseAccessibilityXml, type AccessibilitySnapshot } from "./accessibility.ts";
import { ApiError } from "./api/api-error.ts";

type Connection = { port: number; token: string };
const MAX_SHELL_BYTES = 256 * 1024;
const MAX_PNG_BYTES = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

// Each inspection uses its own authenticated connection. A slow dump or
// cancelled screenshot cannot consume the next input acknowledgement.
async function command({ port, token }: Connection, line: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection({ host: "127.0.0.1", port, signal });
  try {
    socket.write("auth " + token + "\n" + line + "\n");
    const chunks: Buffer[] = [];
    let size = 0;
    let lines = 0;
    for await (const chunk of socket) {
      size += chunk.length;
      if (size > 4 * Math.ceil(MAX_SHELL_BYTES / 3) + 32) throw new Error("Oversized reply");
      chunks.push(chunk);
      for (const byte of chunk) {
        if (byte !== 10 || ++lines < 2) continue;
        const [auth, result] = Buffer.concat(chunks).toString("utf8").split(/\r?\n/);
        if (auth !== "ok") throw new Error("Inspection authentication failed");
        return result!;
      }
    }
    throw new Error("Incomplete inspection reply");
  } finally {
    socket.destroy();
  }
}

async function inspect<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>) {
  const deadline = AbortSignal.timeout(8000);
  try {
    return await operation(AbortSignal.any([signal, deadline]));
  } catch (cause) {
    signal.throwIfAborted();
    if (deadline.aborted) throw new ApiError(504, "downstream_timeout", "apksim inspection timed out");
    if (cause instanceof ApiError) throw cause;
    throw new ApiError(502, "downstream_failure", "apksim inspection failed", { cause });
  }
}

// Only these two fixed commands go to the simulated shell. No client input,
// including accessibility selectors, is ever passed to it.
function dumpCommand(compressed: boolean) {
  const line = compressed ? "uiautomator dump --compressed /dev/tty" : "uiautomator dump /dev/tty";
  return "tabshell full " + Buffer.from(line).toString("base64");
}

export function apksimAccessibility(conn: Connection, signal: AbortSignal): Promise<AccessibilitySnapshot> {
  return inspect(signal, async (active) => {
    for (const compressed of [false, true]) {
      const result = await command(conn, dumpCommand(compressed), active);
      if (!result.startsWith("ok 0 ")) throw new Error("UI Automator dump failed");
      const data = Buffer.from(result.slice(5), "base64");
      const xml = data.toString("utf8");
      if (xml.includes("<hierarchy") && xml.includes("</hierarchy>")) {
        return { ok: true, capturedAt: new Date().toISOString(), nodes: parseAccessibilityXml(xml) };
      }
      // TabShell truncates large replies without a separate error status.
      if (data.length !== MAX_SHELL_BYTES) throw new Error("Invalid UI Automator XML");
    }
    throw new ApiError(502, "downstream_failure", "apksim accessibility tree exceeds 256 KiB", {
      reason: "apksim-tree-too-large",
    });
  });
}

export function apksimScreenshot(
  conn: Connection, output: string, mounted: boolean, signal: AbortSignal,
): Promise<Buffer> {
  return inspect(signal, async (active) => {
    // A private directory per request also prevents a late writer from
    // recreating the PNG after an abort. Only the output directory is shared.
    const dir = await mkdtemp(join(output, "capture-"));
    try {
      const target = mounted ? "/captures/" + basename(dir) : dir;
      // Read only the file we created, even if the simulator replaces its path.
      const file = await open(join(dir, "screen.png"), "wx+", 0o600);
      try {
        const result = await command(conn, "shot --display " + target + "/screen.png", active);
        if (result !== "ok") throw new Error("Screenshot command failed");
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > MAX_PNG_BYTES) throw new Error("Invalid screenshot file");
        const png = await file.readFile({ signal: active });
        if (!png.subarray(0, 8).equals(PNG_SIGNATURE) || !png.subarray(-12).equals(PNG_END))
          throw new Error("Incomplete PNG");
        return png;
      } finally {
        await file.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
