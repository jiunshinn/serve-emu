import {
  StreamPerformance,
  StreamClockSync,
  VsyncEstimator,
  admitDuringRecovery,
  nextPresentation,
} from "./stream-performance";
import { parseWsServerJson } from "../../shared/websocket-contracts";
import { buildCodecString, scanAU } from "./h264";
import { epochNowMs, parseFramePacket } from "../../shared/frame-meta";
import {
  parseWorkerCommand,
  type StreamStats,
  type StreamWorkerEventPayload,
} from "../../shared/worker-contracts";
import {
  StreamSessionResources,
  beginStreamGeneration,
  createStreamLifecycle,
  deriveStreamDisplayStatus,
  isCurrentStreamGeneration,
  isStreamFatalStatus,
  reduceStreamLifecycle,
  type StreamGenerationReason,
  type StreamFatalStatus,
  type StreamPhase,
} from "./stream-lifecycle";

// The worker owns the whole WebSocket → decode → present pipeline so that
// main-thread work (React renders, health polling, panels) can never stall
// frame presentation, and vice versa.

const DECODER_RECOVERY_COOLDOWN_MS = 500;
const KEYFRAME_REQUEST_COOLDOWN_MS = 400;
const FRAME_QUEUE_SIZE = 3;
const PENDING_TIMING_LIMIT = 256;
const STATS_INTERVAL_MS = 1000;

// Typed against the worker global's message surface only, to avoid pulling the
// whole WebWorker lib into the DOM-flavored UI tsconfig.
const workerPort = self as unknown as {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: MessageEvent) => void): void;
};

// requestAnimationFrame is available in dedicated workers everywhere WebCodecs
// is, but fall back to a vsync-ish timer just in case.
// The callback gets the vsync time (performance timeline) when there is one.
const scheduleFrame: (cb: (vsyncAt?: number) => void) => number =
  typeof requestAnimationFrame === "function"
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16) as unknown as number;
const cancelFrame: (handle: number) => void =
  typeof cancelAnimationFrame === "function"
    ? (h) => cancelAnimationFrame(h)
    : (h) => clearTimeout(h);

let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let url = "";
let ws: WebSocket | null = null;
let stopped = false;
let reconnectDelay = 500;
/**
 * Service-restart (1012) closes since a socket last delivered a video frame.
 * Only the first one reconnects at once; later ones use the normal backoff.
 */
let restartClosesWithoutFrame = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let statsTimer: ReturnType<typeof setInterval> | null = null;
let decoder: VideoDecoder | null = null;
let sawKeyframe = false;
let frameIdx = 0;
let renderHandle = 0;
let lastDecoderRecoveryAt = Number.NEGATIVE_INFINITY;
let lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
let droppingUntilKeyframe = false;
let lastPostedStatus: string | null = null;
let controlDropNotifiedGeneration: number | null = null;
let lifecycle = createStreamLifecycle(epochNowMs(), "stopped");
let activeClientEpoch = 0;
let initFailureStatus: StreamFatalStatus | null = null;

// Per-frame receive/server timestamps keyed by chunk timestamp, so decoded
// VideoFrames (which carry the same timestamp) can be matched back for
// latency measurement.
type FrameTiming = {
  recvMs: number;
  serverTsMs: number | null;
  decodedAt: number | null;
};
const streamPerformance = new StreamPerformance();
const vsync = new VsyncEstimator();
const clockSync = new StreamClockSync();
let pendingClockSync: number | null = null;
let lastClockSyncAt = Number.NEGATIVE_INFINITY;
let recoveryCount = 0;
const resources = new StreamSessionResources<VideoFrame, FrameTiming>({
  frameCapacity: FRAME_QUEUE_SIZE,
  timingCapacity: PENDING_TIMING_LIMIT,
});
let renderedSinceTick = 0;
let transitSumMs = 0;
let transitCount = 0;
let e2eSumMs = 0;
let e2eCount = 0;

const postEvent = (event: StreamWorkerEventPayload) =>
  workerPort.postMessage({ ...event, clientEpoch: activeClientEpoch });

const postLifecycle = () => {
  postEvent({
    type: "lifecycle",
    generation: lifecycle.generation,
    state: { ...lifecycle },
  });
};

const postStatus = (status: string, force = false) => {
  if (!force && lastPostedStatus === status) return;
  lastPostedStatus = status;
  postEvent({ type: "status", generation: lifecycle.generation, status });
};

const postDerivedStatus = (now = epochNowMs(), force = false) => {
  postStatus(deriveStreamDisplayStatus(lifecycle, now), force);
};

const postStats = (includeLifecycleSnapshot = true) => {
  const generation = lifecycle.generation;
  requestClockSync();
  const stats: StreamStats = {
    fps: renderedSinceTick,
    decodeQueue: decoder?.decodeQueueSize ?? 0,
    transitMs:
      transitCount > 0
        ? Math.round((transitSumMs / transitCount) * 10) / 10
        : null,
    e2eMs: e2eCount > 0 ? Math.round((e2eSumMs / e2eCount) * 10) / 10 : null,
    codec: lifecycle.codec,
    rendered: lifecycle.rendered,
    ...streamPerformance.takeStats(),
    decodePendingMs: Math.round(streamPerformance.pendingMs(epochNowMs())),
    skippedFrames: resources.takeSkippedFrames(),
    recoveries: recoveryCount,
    clockUncertaintyMs: clockSync.estimate(epochNowMs())?.uncertaintyMs ?? null,
  };
  resetTickCounters();
  postDerivedStatus();
  if (includeLifecycleSnapshot) postLifecycle();
  postEvent({ type: "stats", generation, stats });
};

const cancelRender = () => {
  if (renderHandle) {
    cancelFrame(renderHandle);
    renderHandle = 0;
  }
};

const resetTickCounters = () => {
  renderedSinceTick = 0;
  transitSumMs = 0;
  transitCount = 0;
  e2eSumMs = 0;
  e2eCount = 0;
};

const closeDecoderInstance = () => {
  const activeDecoder = decoder;
  decoder = null;
  if (!activeDecoder) return;
  try {
    if (activeDecoder.state !== "closed") activeDecoder.close();
  } catch {}
};

/** Releases every object and counter owned by the current video generation. */
const resetSessionResources = () => {
  closeDecoderInstance();
  cancelRender();
  resources.reset();
  streamPerformance.reset();
  sawKeyframe = false;
  frameIdx = 0;
  lastDecoderRecoveryAt = Number.NEGATIVE_INFINITY;
  droppingUntilKeyframe = false;
  resetTickCounters();
  controlDropNotifiedGeneration = null;
};

const beginWorkerGeneration = (
  phase: StreamPhase,
  reason: StreamGenerationReason,
  at = epochNowMs(),
): number => {
  lifecycle = beginStreamGeneration(lifecycle, { phase, reason, at });
  // Replacing the decoder must not bypass the shared encoder's reset cooldown.
  if (reason !== "decoder-recovery") {
    recoveryCount = 0;
    lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
  }
  resetSessionResources();
  lastPostedStatus = null;
  postLifecycle();
  postDerivedStatus(at, true);
  postStats(false);
  return lifecycle.generation;
};

const publishInitFailure = (status: StreamFatalStatus) => {
  initFailureStatus = status;
  // A replayed effect requires a fresh connect boundary carrying its current
  // client epoch; otherwise correctly rejected old events leave it waiting.
  beginWorkerGeneration("stopped", "connect");
  postStatus(status, true);
};

const applyLifecycle = (
  transition: Parameters<typeof reduceStreamLifecycle>[1],
  publish = false,
) => {
  const next = reduceStreamLifecycle(lifecycle, transition);
  if (next === lifecycle) return false;
  lifecycle = next;
  if (publish) {
    postLifecycle();
    postDerivedStatus(transition.at);
  }
  return true;
};

/** Sends one control message; a failed send never crashes the worker. */
const sendControl = (message: object): boolean => {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch {
    // The socket close callback owns reconnect.
    return false;
  }
};

const requestClockSync = () => {
  const now = epochNowMs();
  if (now - lastClockSyncAt < 5000) return;
  pendingClockSync = now;
  if (!sendControl({ type: "clock-sync", clientTsMs: now, ack: false })) {
    pendingClockSync = null;
    return;
  }
  lastClockSyncAt = now;
};

const requestKeyframe = (generation = lifecycle.generation) => {
  if (!isCurrentStreamGeneration(lifecycle, generation)) return;
  const now = performance.now();
  if (now - lastKeyframeRequestAt < KEYFRAME_REQUEST_COOLDOWN_MS) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  lastKeyframeRequestAt = now;
  sendControl({ type: "reset-video", ack: false });
};

// Soft recovery: the pipeline fell behind but the decoder is still healthy.
// Keep it configured (no close/reconfigure cost, no SPS re-init) and just
// drop incoming deltas until the next keyframe to shed accumulated latency.
// Frames already inside the decoder keep draining to the canvas meanwhile,
// so the stream stays smooth instead of freezing on a teardown.
const recoverToKeyframe = () => {
  const now = performance.now();
  if (
    now - lastDecoderRecoveryAt < DECODER_RECOVERY_COOLDOWN_MS &&
    droppingUntilKeyframe
  )
    return;
  lastDecoderRecoveryAt = now;
  if (!droppingUntilKeyframe) recoveryCount++;
  droppingUntilKeyframe = true;
  requestKeyframe(lifecycle.generation);
};

// Hard recovery: the decoder failed, stalled or filled up. Rebuild from
// the next keyframe's SPS/PPS.
const beginDecoderRecovery = () => {
  const now = performance.now();
  if (
    lifecycle.phase === "recovering" &&
    now - lastDecoderRecoveryAt < DECODER_RECOVERY_COOLDOWN_MS &&
    droppingUntilKeyframe
  ) {
    return;
  }
  const generation = beginWorkerGeneration("recovering", "decoder-recovery");
  recoveryCount++;
  lastDecoderRecoveryAt = now;
  droppingUntilKeyframe = true;
  requestKeyframe(generation);
};

const renderFromQueue = (generation: number, vsyncAt?: number) => {
  renderHandle = 0;
  if (!isCurrentStreamGeneration(lifecycle, generation) || !canvas || !ctx)
    return;
  if (vsyncAt !== undefined) vsync.observe(vsyncAt);

  // Adaptive pacing (presentOldestFrame): while the player keeps up, show
  // the oldest of two queued frames and the other on the next vsync, so a
  // pair that decoded within one interval is not cut to one. Otherwise
  // present the NEWEST frame and discard the staler ones: they were
  // superseded before they could be shown, and drawing them would only add
  // display lag. The queue stays as a small burst absorber.
  const { frame, reschedule } = nextPresentation(
    resources,
    (queued) => resources.peekTiming(queued.timestamp)?.decodedAt ?? null,
    epochNowMs(),
    vsync.intervalMs,
  );
  if (!frame) return;
  if (reschedule && !renderHandle) {
    renderHandle = scheduleFrame((at) => renderFromQueue(generation, at));
  }
  if (!isCurrentStreamGeneration(lifecycle, generation)) {
    frame.close();
    return;
  }

  try {
    if (
      canvas.width !== frame.displayWidth ||
      canvas.height !== frame.displayHeight
    ) {
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
    }
    ctx.drawImage(frame, 0, 0);
  } catch (error) {
    console.error("VideoFrame draw failed", error);
    resources.takeTiming(frame.timestamp);
    frame.close();
    beginDecoderRecovery();
    return;
  }

  const timing = resources.takeTiming(frame.timestamp);
  const renderedAt = epochNowMs();
  if (timing) {
    if (timing.serverTsMs !== null) {
      const elapsed = clockSync.elapsedSinceServer(
        timing.serverTsMs,
        renderedAt,
      );
      if (elapsed !== null) {
        e2eSumMs += elapsed;
        e2eCount++;
      }
    }
    if (timing.decodedAt !== null) {
      streamPerformance.presented(timing.decodedAt, renderedAt);
    }
  }
  frame.close();
  const firstRenderedFrame = !lifecycle.rendered;
  if (!firstRenderedFrame && lifecycle.generation === generation) {
    const at = Math.max(lifecycle.generationStartedAt, renderedAt);
    lifecycle.lastRenderedAt =
      lifecycle.lastRenderedAt === null ? at : Math.max(lifecycle.lastRenderedAt, at);
  } else {
    applyLifecycle({ type: "frame-rendered", generation, at: renderedAt });
    if (firstRenderedFrame && lifecycle.rendered) {
      postLifecycle();
      postDerivedStatus(renderedAt, true);
      // Tell the main thread right away, before the next stats tick — the first
      // health poll races against it and would otherwise latch "waiting for video".
      postEvent({ type: "rendered", generation, at: renderedAt });
    }
  }
  renderedSinceTick++;
};

const ensureDecoder = (spsBytes: Uint8Array, generation: number): boolean => {
  if (!isCurrentStreamGeneration(lifecycle, generation)) return false;
  if (decoder?.state === "configured") return true;
  closeDecoderInstance();
  if (!ctx) return false;
  const codec = buildCodecString(spsBytes);
  let dec: VideoDecoder;
  dec = new VideoDecoder({
    output: (frame) => {
      if (
        decoder !== dec ||
        !isCurrentStreamGeneration(lifecycle, generation)
      ) {
        frame.close();
        return;
      }
      const now = epochNowMs();
      streamPerformance.decoded(frame.timestamp, now);
      const timing = resources.peekTiming(frame.timestamp);
      if (timing) timing.decodedAt = now;
      resources.pushFrame(frame);
      if (!renderHandle) {
        renderHandle = scheduleFrame((at) => renderFromQueue(generation, at));
      }
    },
    error: (e) => {
      if (decoder !== dec || !isCurrentStreamGeneration(lifecycle, generation))
        return;
      console.error("VideoDecoder error", e);
      postStatus("decoder error");
      beginDecoderRecovery();
    },
  });
  try {
    dec.configure({
      codec,
      optimizeForLatency: true,
      // Let the browser select hardware when available and software otherwise.
      // prefer-hardware rejects valid H.264 streams in headless/VM environments.
      hardwareAcceleration: "no-preference",
    });
    if (!isCurrentStreamGeneration(lifecycle, generation)) {
      dec.close();
      return false;
    }
    decoder = dec;
    applyLifecycle(
      { type: "decoder-configured", generation, at: epochNowMs(), codec },
      true,
    );
    console.log("VideoDecoder configured:", codec);
    return true;
  } catch (e) {
    console.error("VideoDecoder configure failed", e);
    try {
      dec.close();
    } catch {}
    postStatus("decoder config failed");
    requestKeyframe(generation);
    return false;
  }
};

const feedFrame = (raw: ArrayBuffer, generation: number) => {
  if (!isCurrentStreamGeneration(lifecycle, generation)) return;
  const recvMs = epochNowMs();
  let packet: ReturnType<typeof parseFramePacket>;
  try {
    packet = parseFramePacket(raw);
  } catch (error) {
    console.error("invalid frame packet", error);
    beginDecoderRecovery();
    return;
  }
  if (lifecycle.generation === generation) {
    const at = Math.max(lifecycle.generationStartedAt, recvMs);
    lifecycle.lastPacketAt =
      lifecycle.lastPacketAt === null ? at : Math.max(lifecycle.lastPacketAt, at);
  }
  if (packet.serverTsMs !== null) {
    const elapsed = clockSync.elapsedSinceServer(packet.serverTsMs, recvMs);
    if (elapsed !== null) {
      transitSumMs += elapsed;
      transitCount++;
    }
  }
  const needsScan =
    packet.isKey === null ||
    (packet.isKey && (!decoder || decoder.state !== "configured"));
  const scanned = needsScan ? scanAU(packet.data) : null;
  const isKey = packet.isKey ?? scanned?.isKey ?? false;
  const spsBytes = scanned?.spsBytes ?? null;
  if (spsBytes && !ensureDecoder(spsBytes, generation)) return;

  const admission = admitDuringRecovery({
    dropping: droppingUntilKeyframe,
    isKey,
    decoderReady: decoder?.state === "configured",
    recovery: streamPerformance.decodeRecovery(decoder?.decodeQueueSize ?? 0, recvMs),
  });
  if (admission.action === "replace") {
    beginDecoderRecovery();
    return;
  }
  if (admission.action === "drop") {
    if (admission.requestKeyframe) requestKeyframe(generation);
    return;
  }
  if (admission.action === "recover") {
    recoverToKeyframe();
    return;
  }
  if (admission.endsDrop) droppingUntilKeyframe = false;
  if (!decoder) return;

  if (!sawKeyframe) {
    if (!isKey) {
      requestKeyframe(generation);
      return;
    }
    sawKeyframe = true;
  }
  const timestamp = packet.timestamp ?? Math.round((frameIdx * 1_000_000) / 60);
  try {
    streamPerformance.submitted(timestamp, recvMs);
    resources.rememberTiming(timestamp, {
      recvMs,
      serverTsMs: packet.serverTsMs,
      decodedAt: null,
    });
    // The message buffer is no longer needed. Browsers without WebCodecs
    // transfer support ignore the optional member and copy the payload.
    const chunkInit = {
      type: isKey ? "key" : "delta",
      timestamp,
      data: packet.data,
      transfer: [raw],
    } satisfies EncodedVideoChunkInit & { transfer: ArrayBuffer[] };
    decoder.decode(new EncodedVideoChunk(chunkInit));
    frameIdx++;
    if (isKey) {
      applyLifecycle(
        { type: "keyframe-submitted", generation, at: recvMs },
        !lifecycle.rendered,
      );
    }
  } catch (e) {
    console.error("decode failed", e);
    beginDecoderRecovery();
  }
};

const connect = (reason: "connect" | "reconnect") => {
  if (stopped) return;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  clockSync.reset();
  pendingClockSync = null;
  lastClockSyncAt = Number.NEGATIVE_INFINITY;
  const previousSocket = ws;
  ws = null;
  try {
    previousSocket?.close();
  } catch {}
  beginWorkerGeneration("connecting", reason);

  let sock: WebSocket;
  try {
    sock = new WebSocket(url);
  } catch (error) {
    console.error("WebSocket creation failed", error);
    beginWorkerGeneration("disconnected", "disconnect");
    postStatus("connection error", true);
    retryTimer = setTimeout(() => connect("reconnect"), reconnectDelay);
    return;
  }
  sock.binaryType = "arraybuffer";
  ws = sock;
  let openedOnce = false;
  sock.onopen = () => {
    if (stopped || ws !== sock) return;
    openedOnce = true;
    // After a service restart, wait for a frame before the backoff resets, so
    // a server that keeps closing with 1012 meets a growing delay.
    if (restartClosesWithoutFrame === 0) reconnectDelay = 500;
    requestClockSync();
    controlDropNotifiedGeneration = null;
    applyLifecycle(
      {
        type: "socket-open",
        generation: lifecycle.generation,
        at: epochNowMs(),
      },
      true,
    );
  };
  sock.onerror = () => {
    if (stopped || ws !== sock) return;
    postStatus("connection error");
  };
  sock.onclose = (event) => {
    if (stopped || ws !== sock) return;
    ws = null;
    // Code 1012 (Service Restart) means the server already published the next
    // device session: reconnect immediately instead of sleeping 500ms. The
    // count lives across sockets, so 1012s that repeat before any frame
    // arrives fall back to normal backoff instead of a tight loop.
    if (event.code === 1012 && openedOnce && restartClosesWithoutFrame === 0) {
      restartClosesWithoutFrame++;
      reconnectDelay = 500;
      beginWorkerGeneration("connecting", "reconnect");
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect("reconnect");
      }, 0);
      return;
    }
    const retryIn = reconnectDelay;
    beginWorkerGeneration("disconnected", "disconnect");
    postStatus(
      `disconnected — retrying in ${Math.round(retryIn / 1000)}s`,
      true,
    );
    reconnectDelay = Math.min(Math.round(reconnectDelay * 1.6), 5000);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect("reconnect");
    }, retryIn);
  };
  sock.onmessage = (e) => {
    if (stopped || ws !== sock) return;
    if (typeof e.data === "string") {
      try {
        const msg = parseWsServerJson(e.data);
        if ("type" in msg && msg.type === "clock-sync") {
          if (msg.clientTsMs === pendingClockSync) {
            clockSync.observe(msg.clientTsMs, epochNowMs(), msg.serverTsMs);
            pendingClockSync = null;
          }
          return;
        }
        if ("ok" in msg && !msg.ok) {
          postEvent({
            type: "control-error",
            generation: lifecycle.generation,
            error: msg.error,
            requestId: msg.requestId,
          });
          return;
        }
        if (
          "type" in msg &&
          msg.type === "video-session" &&
          msg.size &&
          Number.isFinite(msg.size.width) &&
          Number.isFinite(msg.size.height)
        ) {
          // The new session's first frame is a key frame. Requesting another
          // reset here would restart the encoder before it can send it.
          const generation = beginWorkerGeneration(
            "awaiting-keyframe",
            "video-session",
          );
          droppingUntilKeyframe = true;
          postEvent({ type: "session", generation, size: msg.size });
        }
      } catch {}
      return;
    }
    restartClosesWithoutFrame = 0;
    try {
      feedFrame(e.data as ArrayBuffer, lifecycle.generation);
    } catch (error) {
      console.error("frame handler failed", error);
      beginDecoderRecovery();
    }
  };
};

const start = () => {
  stopped = false;
  if (statsTimer === null)
    statsTimer = setInterval(postStats, STATS_INTERVAL_MS);
  connect("connect");
};

const stop = () => {
  stopped = true;
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (statsTimer !== null) {
    clearInterval(statsTimer);
    statsTimer = null;
  }
  const sock = ws;
  ws = null;
  beginWorkerGeneration("stopped", "stop");
  try {
    sock?.close();
  } catch {}
};

const postControlDropped = (reason: "socket-not-open" | "send-failed") => {
  if (controlDropNotifiedGeneration === lifecycle.generation) return;
  controlDropNotifiedGeneration = lifecycle.generation;
  postEvent({
    type: "control-dropped",
    generation: lifecycle.generation,
    reason,
  });
};

const isOffscreenCanvas = (value: unknown): value is OffscreenCanvas =>
  typeof OffscreenCanvas !== "undefined" && value instanceof OffscreenCanvas;

workerPort.addEventListener("message", (e: MessageEvent) => {
  const msg = parseWorkerCommand(e.data, isOffscreenCanvas);
  if (!msg) return;
  switch (msg.type) {
    case "init": {
      activeClientEpoch = msg.clientEpoch;
      if (
        typeof VideoDecoder === "undefined" ||
        typeof EncodedVideoChunk === "undefined"
      ) {
        publishInitFailure("WebCodecs unsupported");
        return;
      }
      canvas = msg.canvas;
      ctx =
        (canvas.getContext("2d", {
          alpha: false,
          desynchronized: true,
        }) as OffscreenCanvasRenderingContext2D | null) ??
        (canvas.getContext("2d", {
          alpha: false,
        }) as OffscreenCanvasRenderingContext2D | null);
      if (!ctx) {
        publishInitFailure("canvas unavailable");
        return;
      }
      initFailureStatus = null;
      url = msg.url;
      start();
      break;
    }
    case "connect": {
      if (msg.clientEpoch < activeClientEpoch) return;
      activeClientEpoch = msg.clientEpoch;
      if (initFailureStatus && isStreamFatalStatus(initFailureStatus)) {
        publishInitFailure(initFailureStatus);
        return;
      }
      if (!canvas || !ctx) return;
      if (stopped) {
        reconnectDelay = 500;
        restartClosesWithoutFrame = 0;
        start();
      }
      break;
    }
    case "send": {
      if (msg.clientEpoch !== activeClientEpoch) break;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        postControlDropped("socket-not-open");
        break;
      }
      try {
        ws.send(msg.text);
      } catch {
        postControlDropped("send-failed");
      }
      break;
    }
    case "stop": {
      if (msg.clientEpoch !== activeClientEpoch) break;
      stop();
      break;
    }
  }
});
