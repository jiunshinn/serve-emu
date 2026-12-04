// SEMU frame-meta wire format, shared by the server writer (server/video.ts) and
// the browser worker reader (ui/lib/stream-worker.ts) so the header layout
// can never drift between the two. This module must stay runtime-neutral:
// no Bun/Node APIs (the UI tsconfig compiles it with DOM lib only).
// Canonical wire spec and golden examples: ../../docs/protocol.md
//
// Header layout (big-endian):
//   [0..3]   u32 magic "SEMU"
//   [4]      u8  version
//   [5]      u8  flags (bit 0 = keyframe)
//   [6..7]   u16 reserved, 0
//   [8..15]  u64 pts from scrcpy (µs)
//   [16..23] u64 server send time as epoch µs (v2 only), so a same-host
//            client can measure transit and glass-to-glass latency against
//            its own clock.

export const FRAME_META_MAGIC = 0x53454d55; // "SEMU"
const FRAME_META_VERSION = 2;
export const FRAME_META_V1_HEADER_BYTES = 16;
export const FRAME_META_HEADER_BYTES = 24;
export const FRAME_FLAG_KEY = 1 << 0;

export type ParsedFramePacket = {
  data: Uint8Array;
  /** null when the packet has no SEMU header (raw Annex-B passthrough). */
  isKey: boolean | null;
  /** pts in µs; null without a header or when the pts exceeds Number range. */
  timestamp: number | null;
  /** Server send time in epoch ms; null for v1 headers or raw packets. */
  serverTsMs: number | null;
};

const TIME_ORIGIN = performance.timeOrigin;
export const epochNowMs = () => TIME_ORIGIN + performance.now();

const UINT32_RANGE = 0x100000000;
const MAX_SAFE_HIGH32 = 0x001fffff;
const UINT32_MASK_BIGINT = 0xffffffffn;

/** Write a v2 frame-meta header into the first FRAME_META_HEADER_BYTES of `target`. */
export function writeFrameMetaHeader(
  target: Uint8Array,
  meta: { isKey: boolean; pts: bigint; serverTsMs: number },
): void {
  target[0] = 0x53;
  target[1] = 0x45;
  target[2] = 0x4d;
  target[3] = 0x55;
  target[4] = FRAME_META_VERSION;
  target[5] = meta.isKey ? FRAME_FLAG_KEY : 0;
  target[6] = 0;
  target[7] = 0;

  const pts = meta.pts;
  let ptsHi: number;
  let ptsLo: number;
  if (pts >= 0n && pts <= UINT32_MASK_BIGINT) {
    ptsHi = 0;
    ptsLo = Number(pts);
  } else {
    ptsHi = Number((pts >> 32n) & UINT32_MASK_BIGINT);
    ptsLo = Number(pts & UINT32_MASK_BIGINT);
  }
  target[8] = (ptsHi >>> 24) & 0xff;
  target[9] = (ptsHi >>> 16) & 0xff;
  target[10] = (ptsHi >>> 8) & 0xff;
  target[11] = ptsHi & 0xff;
  target[12] = (ptsLo >>> 24) & 0xff;
  target[13] = (ptsLo >>> 16) & 0xff;
  target[14] = (ptsLo >>> 8) & 0xff;
  target[15] = ptsLo & 0xff;

  const tsUs = Math.round(meta.serverTsMs * 1000);
  const tsHi = Math.floor(tsUs / UINT32_RANGE) >>> 0;
  const tsLo = tsUs >>> 0;
  target[16] = (tsHi >>> 24) & 0xff;
  target[17] = (tsHi >>> 16) & 0xff;
  target[18] = (tsHi >>> 8) & 0xff;
  target[19] = tsHi & 0xff;
  target[20] = (tsLo >>> 24) & 0xff;
  target[21] = (tsLo >>> 16) & 0xff;
  target[22] = (tsLo >>> 8) & 0xff;
  target[23] = tsLo & 0xff;
}

/**
 * Split a WebSocket video message into header fields and H.264 payload.
 * Understands v2 and v1 headers; anything else is treated as raw Annex-B.
 */
export function parseFramePacket(raw: ArrayBuffer | Uint8Array): ParsedFramePacket {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const len = bytes.byteLength;
  if (
    len > FRAME_META_V1_HEADER_BYTES &&
    bytes[0] === 0x53 &&
    bytes[1] === 0x45 &&
    bytes[2] === 0x4d &&
    bytes[3] === 0x55
  ) {
    const version = bytes[4];
    const isKey = (bytes[5] & FRAME_FLAG_KEY) !== 0;
    const ptsHi =
      ((bytes[8] << 24) | (bytes[9] << 16) | (bytes[10] << 8) | bytes[11]) >>> 0;
    const ptsLo =
      ((bytes[12] << 24) | (bytes[13] << 16) | (bytes[14] << 8) | bytes[15]) >>> 0;
    const timestamp =
      ptsHi <= MAX_SAFE_HIGH32 ? ptsHi * UINT32_RANGE + ptsLo : null;
    if (version === FRAME_META_VERSION && len > FRAME_META_HEADER_BYTES) {
      const tsHi =
        ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
      const tsLo =
        ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
      return {
        data: bytes.subarray(FRAME_META_HEADER_BYTES),
        isKey,
        timestamp,
        serverTsMs: (tsHi * UINT32_RANGE + tsLo) / 1000,
      };
    }
    if (version === 1) {
      return {
        data: bytes.subarray(FRAME_META_V1_HEADER_BYTES),
        isKey,
        timestamp,
        serverTsMs: null,
      };
    }
  }
  return { data: bytes, isKey: null, timestamp: null, serverTsMs: null };
}
