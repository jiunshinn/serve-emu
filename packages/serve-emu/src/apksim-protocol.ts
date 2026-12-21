import { parseGesture, type CompiledGesture, type Gesture, type Screen } from "./input.ts";
import type { FramedReader, VideoPacket } from "./scrcpy.ts";

// apksim's control-port stream includes a length prefix. The browser relay
// in "apksim serve" omits it. Only request Annex B, without still frames.
export async function readApksimFrame(reader: Pick<FramedReader, "read">) {
  const size = (await reader.read(4, "header")).readUInt32BE();
  if (size < 22 || size > 16 * 1024 * 1024) throw new Error("Invalid apksim frame length");
  const frame = await reader.read(size, "payload");
  const width = frame.readUInt32BE(0);
  const height = frame.readUInt32BE(4);
  if (!width || !height || width > 65535 || height > 65535 || frame[20] > 1)
    throw new Error("Invalid apksim video header");
  const packet: VideoPacket = {
    type: "frame",
    pts: frame.readBigUInt64BE(8),
    isConfig: false, // The encoder includes SPS and PPS with the IDR.
    isKey: frame[20] === 1,
    data: frame.subarray(21),
  };
  return { width, height, packet };
}

const keys: Record<number, string> = {
  4: "BACK", 19: "DPAD_UP", 20: "DPAD_DOWN", 21: "DPAD_LEFT", 22: "DPAD_RIGHT",
  23: "DPAD_CENTER", 61: "TAB", 62: "SPACE", 66: "ENTER", 67: "DEL",
  92: "PAGE_UP", 93: "PAGE_DOWN", 111: "ESCAPE", 112: "FORWARD_DEL",
  122: "MOVE_HOME", 123: "MOVE_END",
};

function keyCommand(code: number, meta = 0) {
  const name = code >= 29 && code <= 54 ? String.fromCharCode(code + 36)
    : code >= 7 && code <= 16 ? String(code - 7) : keys[code];
  if (!name || (meta & ~0x11003)) throw new Error("Unsupported apksim key or modifier");
  const parts = ["key", name];
  if (meta & 1) parts.push("shift");
  if (meta & 2) parts.push("alt");
  if (meta & 0x1000) parts.push("ctrl");
  if (meta & 0x10000) parts.push("meta");
  return parts.join(" ");
}

export function compileApksimGesture(value: Gesture, screen: Screen): CompiledGesture {
  const gesture = parseGesture(value);
  const point = (x: number, y: number) =>
    Math.min(screen.width - 1, Math.round(x * screen.width)) + " " +
    Math.min(screen.height - 1, Math.round(y * screen.height));
  let command: string;
  switch (gesture.type) {
    case "touch":
      command = "touch " + gesture.action + " " + point(gesture.x, gesture.y);
      break;
    case "tap":
      command = "tap " + point(gesture.x, gesture.y);
      break;
    case "swipe":
      command = ["swipe", point(gesture.x1, gesture.y1), point(gesture.x2, gesture.y2),
        Math.max(80, Math.round(gesture.durationMs ?? 250))].join(" ");
      break;
    case "text":
      // The control protocol is line-oriented. Never interpolate raw text.
      command = "type64 " + Buffer.from(gesture.text).toString("base64");
      break;
    case "key":
      if (gesture.action) throw new Error("apksim requires a complete key press");
      command = keyCommand(gesture.keycode, gesture.metaState);
      break;
    case "back":
      command = "back";
      break;
    default:
      throw new Error("This hardware button is unavailable in apksim");
  }
  const packet = Buffer.from(command + "\n");
  return { gesture, steps: [{ packet, delayMs: 0 }], bytes: packet.length };
}
