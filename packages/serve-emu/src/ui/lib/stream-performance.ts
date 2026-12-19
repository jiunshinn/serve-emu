/** Local elapsed times are independent of server/browser clock skew. */
const SAMPLE_CAPACITY = 256;
const MAX_DECODE_WAIT_MS = 250;
const DECODE_STALL_MS = 3_000;
const HARD_DECODE_QUEUE_SIZE = 48;

type DecodeRecovery = "none" | "soft" | "hard";

class Samples {
  #values = new Float64Array(SAMPLE_CAPACITY);
  #count = 0;
  #cursor = 0;
  add(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.#values[this.#cursor] = value;
    this.#cursor = (this.#cursor + 1) % SAMPLE_CAPACITY;
    if (this.#count < SAMPLE_CAPACITY) this.#count++;
  }
  takeP95(): number | null {
    const count = this.#count;
    if (count === 0) return null;
    const sorted = this.#values.subarray(0, count).sort();
    const value = sorted[Math.ceil(count * 0.95) - 1]!;
    this.#count = 0;
    this.#cursor = 0;
    return Math.round(value * 10) / 10;
  }
}

export type RecoveryAdmission =
  | { action: "decode"; endsDrop: boolean }
  | { action: "drop"; requestKeyframe: boolean }
  | { action: "recover" }
  | { action: "replace" };

/**
 * Decides what an incoming packet does to a pipeline that may be recovering.
 *
 * While dropping until a keyframe, every dropped delta re-asks for one (the
 * request has its own cooldown), so a request lost to a cooldown or coalesced
 * by the server cannot leave the stream frozen until the encoder's next
 * periodic IDR. A keyframe bypasses soft recovery so the decoder can catch up.
 * Even a requested keyframe must not enter a full or stalled decoder.
 */
export function admitDuringRecovery(input: {
  dropping: boolean;
  isKey: boolean;
  decoderReady: boolean;
  recovery: DecodeRecovery;
}): RecoveryAdmission {
  if (input.recovery === "hard") return { action: "replace" };
  if (input.dropping) {
    if (!input.isKey || !input.decoderReady) {
      return { action: "drop", requestKeyframe: true };
    }
    return { action: "decode", endsDrop: true };
  }
  if (!input.decoderReady) {
    return { action: "drop", requestKeyframe: !input.isKey };
  }
  if (input.recovery === "soft") return { action: "recover" };
  return { action: "decode", endsDrop: false };
}

/** The display interval assumed until vsync callbacks have been observed. */
const DEFAULT_VSYNC_MS = 1000 / 60;
const VSYNC_WINDOW = 32;
// Older gaps are forgotten, so a move to a slower display shows within 2 s.
const VSYNC_SAMPLE_MAX_AGE_MS = 2_000;

/**
 * Estimates the display's frame interval from animation-frame timestamps.
 * Callbacks are requested only when a frame is waiting, so a gap can span
 * several vsyncs; the shortest recent gap is one interval once callbacks
 * ran on consecutive vsyncs. On a fast display showing slower content they
 * rarely do, and the estimate is the content's interval instead, which only
 * makes presentOldestFrame stricter.
 */
export class VsyncEstimator {
  #last: number | null = null;
  #times = new Float64Array(VSYNC_WINDOW);
  #gaps = new Float64Array(VSYNC_WINDOW);
  #head = 0;
  #count = 0;

  observe(timestampMs: number): void {
    if (!Number.isFinite(timestampMs)) return;
    if (this.#last !== null) {
      const gap = timestampMs - this.#last;
      // 4–50 ms covers 240 Hz through 20 Hz; anything else is a pause.
      if (gap >= 4 && gap <= 50) {
        if (this.#count === VSYNC_WINDOW) {
          this.#head = (this.#head + 1) & (VSYNC_WINDOW - 1);
          this.#count--;
        }
        const tail = (this.#head + this.#count) & (VSYNC_WINDOW - 1);
        this.#times[tail] = timestampMs;
        this.#gaps[tail] = gap;
        this.#count++;
      }
    }
    while (
      this.#count > 0 &&
      timestampMs - this.#times[this.#head] > VSYNC_SAMPLE_MAX_AGE_MS
    ) {
      this.#head = (this.#head + 1) & (VSYNC_WINDOW - 1);
      this.#count--;
    }
    this.#last = timestampMs;
  }

  get intervalMs(): number {
    if (this.#count === 0) return DEFAULT_VSYNC_MS;
    let min = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.#count; i++) {
      const gap = this.#gaps[(this.#head + i) & (VSYNC_WINDOW - 1)];
      if (gap < min) min = gap;
    }
    return min;
  }
}

/**
 * Adaptive pacing (#75): which decoded frame a vsync shows.
 *
 * Two frames that finish decoding within one display interval would cost
 * the older one under newest-only pacing (about 6% of a steady 60 fps
 * stream on a 60 Hz display). While the player keeps up (no more than two
 * frames queued, and the oldest decoded under 1.5 intervals ago), it shows
 * the oldest and keeps the next for the following vsync, which adds at most
 * one interval of latency. A deeper queue or an older frame means the
 * player fell behind, after a stall or a burst: it skips to the newest, as
 * before, so latency recovers at once.
 */
function presentOldestFrame(input: {
  queued: number;
  oldestAgeMs: number | null;
  vsyncMs: number;
}): boolean {
  return (
    input.queued === 2 &&
    input.oldestAgeMs !== null &&
    input.oldestAgeMs < 1.5 * input.vsyncMs
  );
}

/** The decoded-frame queue as a vsync reads it (StreamSessionResources). */
type PresentationQueue<Frame> = {
  readonly queuedFrameCount: number;
  peekOldestFrame(): Frame | null;
  takeOldestFrame(): Frame | null;
  takeLatestFrame(): Frame | null;
};

/**
 * One vsync's presentation (#75): the frame to draw, chosen by
 * presentOldestFrame, and whether a frame stays queued for the next vsync.
 * The caller must then request that vsync itself: on a static screen no
 * decoder output follows to request it, and the kept frame would wait until
 * the screen next changes.
 */
export function nextPresentation<Frame>(
  queue: PresentationQueue<Frame>,
  decodedAtOf: (frame: Frame) => number | null,
  nowMs: number,
  vsyncMs: number,
): { frame: Frame | null; reschedule: boolean } {
  const oldest = queue.peekOldestFrame();
  const decodedAt = oldest ? decodedAtOf(oldest) : null;
  const frame = presentOldestFrame({
    queued: queue.queuedFrameCount,
    oldestAgeMs: decodedAt === null ? null : nowMs - decodedAt,
    vsyncMs,
  })
    ? queue.takeOldestFrame()
    : queue.takeLatestFrame();
  return { frame, reschedule: frame !== null && queue.queuedFrameCount > 0 };
}

export class StreamPerformance {
  #pending = new Map<number, number>();
  #queuedSince: number | null = null;
  #decode = new Samples();
  #present = new Samples();

  submitted(timestamp: number, now: number): void {
    if (this.#pending.size >= SAMPLE_CAPACITY)
      this.#pending.delete(this.#pending.keys().next().value!);
    this.#pending.set(timestamp, now);
  }
  decoded(timestamp: number, now: number): void {
    this.#queuedSince = null;
    const submitted = this.#pending.get(timestamp);
    this.#pending.delete(timestamp);
    if (submitted !== undefined) this.#decode.add(now - submitted);
  }
  presented(decodedAt: number, now: number): void {
    this.#present.add(now - decodedAt);
  }
  pendingMs(now: number): number {
    const oldest = this.#pending.values().next().value;
    return oldest === undefined ? 0 : Math.max(0, now - oldest);
  }
  decodeRecovery(queueSize: number, now: number): DecodeRecovery {
    // A static source may leave output in a hardware pipeline while no decode
    // work is queued. That is not evidence of decoder overload.
    if (queueSize === 0) {
      this.#queuedSince = null;
      return "none";
    }
    // An old timestamp can outlive a dropped frame. Only count time with
    // queued work and no output, even while waiting for a keyframe.
    this.#queuedSince ??= now;
    if (queueSize >= HARD_DECODE_QUEUE_SIZE || now - this.#queuedSince >= DECODE_STALL_MS)
      return "hard";
    return this.pendingMs(now) > MAX_DECODE_WAIT_MS ? "soft" : "none";
  }
  takeStats() {
    return {
      decodeMsP95: this.#decode.takeP95(),
      presentMsP95: this.#present.takeP95(),
    };
  }
  reset(): void {
    this.#pending.clear();
    this.#queuedSince = null;
    this.#decode = new Samples();
    this.#present = new Samples();
  }
}

/** Lowest-RTT sample in a rolling minute; one-way values remain estimates. */
type ClockSample = { at: number; offsetMs: number; uncertaintyMs: number };

export class StreamClockSync {
  #samples: ClockSample[] = [];
  #cachedBest: ClockSample | null = null;
  #cacheMinNow = Number.POSITIVE_INFINITY;
  #cacheValidUntil = Number.NEGATIVE_INFINITY;

  observe(sentMs: number, receivedMs: number, serverMs: number): void {
    const rtt = receivedMs - sentMs;
    if (
      !Number.isFinite(sentMs) ||
      !Number.isFinite(receivedMs) ||
      !Number.isFinite(serverMs) ||
      rtt < 0 ||
      rtt > 5000
    )
      return;
    let write = 0;
    for (let i = 0; i < this.#samples.length; i++) {
      const sample = this.#samples[i]!;
      if (receivedMs - sample.at < 60_000) {
        this.#samples[write++] = sample;
      }
    }
    if (write > 11) {
      const drop = write - 11;
      for (let i = 0; i < 11; i++) this.#samples[i] = this.#samples[i + drop]!;
      write = 11;
    }
    this.#samples.length = write;
    this.#samples.push({
      at: receivedMs,
      offsetMs: serverMs - (sentMs + receivedMs) / 2,
      uncertaintyMs: rtt / 2,
    });
    this.#cachedBest = null;
    this.#cacheMinNow = Number.POSITIVE_INFINITY;
    this.#cacheValidUntil = Number.NEGATIVE_INFINITY;
  }
  estimate(now: number) {
    if (now >= this.#cacheMinNow && now < this.#cacheValidUntil) {
      return this.#cachedBest;
    }
    let best: ClockSample | null = null;
    for (let i = 0; i < this.#samples.length; i++) {
      const sample = this.#samples[i]!;
      if (now - sample.at < 60_000) {
        if (!best || sample.uncertaintyMs < best.uncertaintyMs) best = sample;
      }
    }
    this.#cachedBest = best;
    this.#cacheMinNow = now;
    this.#cacheValidUntil = best ? best.at + 60_000 : Number.POSITIVE_INFINITY;
    return best;
  }
  elapsedSinceServer(serverMs: number, now: number): number | null {
    const sample = this.estimate(now);
    return sample ? Math.max(0, now + sample.offsetMs - serverMs) : null;
  }
  reset(): void {
    this.#samples.length = 0;
    this.#cachedBest = null;
    this.#cacheMinNow = Number.POSITIVE_INFINITY;
    this.#cacheValidUntil = Number.NEGATIVE_INFINITY;
  }
}
