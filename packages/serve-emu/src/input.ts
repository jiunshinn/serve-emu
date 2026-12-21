import {
  parseGesture as parseSharedGesture,
  type Gesture,
} from "./shared/control-contracts.ts";

// Canonical control-message layout and upgrade checklist: ../docs/protocol.md
// ControlMessage type codes validated against the pinned scrcpy server.
const TYPE_INJECT_KEYCODE = 0;
const TYPE_INJECT_TEXT = 1;
const TYPE_INJECT_TOUCH = 2;
const TYPE_BACK_OR_SCREEN_ON = 4;
const TYPE_RESET_VIDEO = 17;

export function resetVideoPacket(): Buffer {
  return RESET_VIDEO_PACKET;
}

// Android KeyEvent action
const ACTION_DOWN = 0;
const ACTION_UP = 1;
const ACTION_MOVE = 2;

// Common Android keycodes
const KEY = {
  home: 3,
  recents: 187,
  power: 26,
} as const;

const PRIMARY_POINTER_ID = 0n;
const PRESSURE_FULL = 0xffff;
const BUTTON_PRIMARY = 1;
const RESET_VIDEO_PACKET = Buffer.from([TYPE_RESET_VIDEO]);

export type { Gesture };

export type Screen = { width: number; height: number };

export const MAX_TEXT_BYTES = 300;

function truncateTextUtf8(text: string): string {
  // Encoding first also canonicalizes lone surrogates to the U+FFFD bytes
  // scrcpy receives, so the truncated string and packet always agree.
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_TEXT_BYTES) return bytes.toString("utf8");
  let end = MAX_TEXT_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export function normalizeTextForControl(text: string): string {
  return truncateTextUtf8(text);
}

export function parseGesture(value: unknown): Gesture {
  const gesture = parseSharedGesture(value);
  // The shared parser bounds every field but leaves text untruncated; the
  // control side additionally clamps text to MAX_TEXT_BYTES before recording.
  return gesture.type === "text"
    ? { type: "text", text: truncateTextUtf8(gesture.text) }
    : gesture;
}

function touchPacket(
  action: number,
  x: number,
  y: number,
  screen: Screen,
  pointerId: number | bigint = PRIMARY_POINTER_ID,
): Buffer {
  const buf = Buffer.allocUnsafe(32);
  buf[0] = TYPE_INJECT_TOUCH;
  buf[1] = action;
  if (typeof pointerId === "number") {
    if (pointerId >= 0 && pointerId <= 0xffffffff) {
      buf.writeUInt32BE(0, 2);
      buf.writeUInt32BE(pointerId, 6);
    } else {
      buf.writeBigUInt64BE(BigInt(pointerId), 2);
    }
  } else if (pointerId >= 0n && pointerId <= 0xffffffffn) {
    buf.writeUInt32BE(0, 2);
    buf.writeUInt32BE(Number(pointerId), 6);
  } else {
    buf.writeBigUInt64BE(pointerId, 2);
  }
  // Rounding the last half pixel can produce the display width or height.
  buf.writeInt32BE(Math.min(Math.round(x), screen.width - 1), 10);
  buf.writeInt32BE(Math.min(Math.round(y), screen.height - 1), 14);
  buf.writeUInt16BE(screen.width, 18);
  buf.writeUInt16BE(screen.height, 20);
  buf.writeUInt16BE(action === ACTION_UP ? 0 : PRESSURE_FULL, 22);
  buf.writeUInt32BE(BUTTON_PRIMARY, 24);
  buf.writeUInt32BE(action === ACTION_UP ? 0 : BUTTON_PRIMARY, 28);
  return buf;
}

function keyPacket(action: number, keycode: number, metaState = 0): Buffer {
  const buf = Buffer.allocUnsafe(14);
  buf[0] = TYPE_INJECT_KEYCODE;
  buf[1] = action;
  buf.writeInt32BE(keycode, 2);
  buf.writeInt32BE(0, 6); // repeat
  buf.writeInt32BE(metaState, 10);
  return buf;
}

function textPacket(text: string): Buffer {
  // Callers pass text already normalized by parseGesture/compileGesture.
  const bytes = Buffer.from(text, "utf8");
  const len = bytes.length;
  const buf = Buffer.allocUnsafe(5 + len);
  buf[0] = TYPE_INJECT_TEXT;
  buf.writeUInt32BE(len, 1);
  bytes.copy(buf, 5);
  return buf;
}

function backOrScreenOnPacket(action: number): Buffer {
  const buf = Buffer.allocUnsafe(2);
  buf[0] = TYPE_BACK_OR_SCREEN_ON;
  buf[1] = action;
  return buf;
}

function actionCode(a: "down" | "move" | "up"): number {
  return a === "down" ? ACTION_DOWN : a === "up" ? ACTION_UP : ACTION_MOVE;
}

export type ControlStep = {
  delayMs: number;
  packet: Buffer;
};

export type CompiledGesture = {
  gesture: Gesture;
  steps: ControlStep[];
  bytes: number;
};

function validateScreen(screen: Screen): Screen {
  if (
    !Number.isInteger(screen.width) ||
    !Number.isInteger(screen.height) ||
    screen.width <= 0 ||
    screen.height <= 0 ||
    screen.width > 0xffff ||
    screen.height > 0xffff
  ) {
    throw new Error("screen width and height must be integers between 1 and 65535");
  }
  return { width: screen.width, height: screen.height };
}

export function compileGesture(
  gesture: Gesture,
  screenValue: Screen,
): CompiledGesture {
  const normalized = parseGesture(gesture);
  const screen = validateScreen(screenValue);
  const px = (n: number) => n * screen.width;
  const py = (n: number) => n * screen.height;
  const steps: ControlStep[] = [];
  let bytes = 0;
  const append = (packet: Buffer, delayMs = 0) => {
    steps.push({ delayMs, packet });
    bytes += packet.length;
  };
  const pressKey = (code: number) => {
    append(keyPacket(ACTION_DOWN, code));
    append(keyPacket(ACTION_UP, code));
  };

  switch (normalized.type) {
    case "tap": {
      const x = px(normalized.x);
      const y = py(normalized.y);
      append(touchPacket(ACTION_DOWN, x, y, screen));
      append(touchPacket(ACTION_UP, x, y, screen), 20);
      break;
    }
    case "swipe": {
      const { x1, y1, x2, y2 } = normalized;
      const dur = Math.max(80, normalized.durationMs ?? 250);
      const stepCount = Math.max(8, Math.round(dur / 16));
      const stepDelayMs = dur / stepCount;
      append(touchPacket(ACTION_DOWN, px(x1), py(y1), screen));
      for (let i = 1; i < stepCount; i++) {
        const t = i / stepCount;
        append(
          touchPacket(
            ACTION_MOVE,
            px(x1 + (x2 - x1) * t),
            py(y1 + (y2 - y1) * t),
            screen,
          ),
          stepDelayMs,
        );
      }
      append(touchPacket(ACTION_UP, px(x2), py(y2), screen), stepDelayMs);
      break;
    }
    case "touch":
      append(
        touchPacket(
          actionCode(normalized.action),
          px(normalized.x),
          py(normalized.y),
          screen,
          normalized.pointerId ?? 0,
        ),
      );
      break;
    case "key": {
      const metaState = normalized.metaState ?? 0;
      if (normalized.action !== "up") {
        append(keyPacket(ACTION_DOWN, normalized.keycode, metaState));
      }
      if (normalized.action !== "down") {
        append(keyPacket(ACTION_UP, normalized.keycode, metaState));
      }
      break;
    }
    case "text":
      append(textPacket(normalized.text));
      break;
    case "back":
      append(backOrScreenOnPacket(ACTION_DOWN));
      append(backOrScreenOnPacket(ACTION_UP));
      break;
    case "home":
    case "recents":
    case "power":
      pressKey(KEY[normalized.type]);
      break;
  }

  return {
    gesture: normalized,
    steps,
    bytes,
  };
}
