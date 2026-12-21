import type { DeviceSessionManager } from "../device-session-context.ts";
import { resetVideoPacket } from "../input.ts";
import { ScrcpyStreamError, type VideoPacket } from "../scrcpy.ts";
import {
  SessionRecoveryWatchdog,
  type RecoveryWatchdogClock,
} from "../session-recovery-watchdog.ts";
import {
  isAbnormalExit,
  procExitDetail,
  terminalTransitionAllowed,
  type SessionStatus,
} from "../session-status.ts";
import {
  epochNowMs,
  FRAME_META_HEADER_BYTES,
  writeFrameMetaHeader,
} from "../shared/frame-meta.ts";
import {
  frameDeliveryDecision,
  sendResultDecision,
} from "./backpressure.ts";
import type { Client, DeviceContext } from "./types.ts";
import { sendJson } from "./ws.ts";
import { JoinFrames } from "./join-frames.ts";

const DROP_FRAME_BUFFERED_BYTES = 512 * 1024;
const CLOSE_CLIENT_BUFFERED_BYTES = 16 * 1024 * 1024;
const VIDEO_RESET_COOLDOWN_MS = 500;
export const SOURCE_STALL_RESET_MS = 2500;
export const RESET_SETTLE_MS = 2500;

function withFrameMeta(
  frameData: Buffer,
  frame: { pts: bigint; isKey: boolean },
  config: Buffer | null,
  frameBuffer?: Buffer,
): Buffer {
  // Zero-extra-copy fast path: multi-chunk delta frames arrive with private
  // headroom bytes already reserved ahead of the payload.
  if (
    !config &&
    frameBuffer &&
    frameBuffer.length === FRAME_META_HEADER_BYTES + frameData.length
  ) {
    writeFrameMetaHeader(frameBuffer, {
      isKey: frame.isKey,
      pts: frame.pts,
      serverTsMs: epochNowMs(),
    });
    return frameBuffer;
  }
  const configBytes = config?.length ?? 0;
  const out = Buffer.allocUnsafe(
    FRAME_META_HEADER_BYTES + configBytes + frameData.length,
  );
  writeFrameMetaHeader(out, {
    isKey: frame.isKey,
    pts: frame.pts,
    serverTsMs: epochNowMs(),
  });
  if (config) config.copy(out, FRAME_META_HEADER_BYTES);
  frameData.copy(out, FRAME_META_HEADER_BYTES + configBytes);
  return out;
}

function withConfig(frameData: Buffer, config: Buffer | null): Buffer {
  if (!config) return frameData;
  const out = Buffer.allocUnsafe(config.length + frameData.length);
  config.copy(out, 0);
  frameData.copy(out, config.length);
  return out;
}

/**
 * A device session's stream once it is activated: the frame pump that reads
 * scrcpy, frame delivery with backpressure, bounded GOP caching for instant
 * client joins, the recovery watchdog that asks the encoder for key frames,
 * and the terminal transitions when scrcpy ends.
 */
export function createVideoPipeline(deps: {
  sessions: DeviceSessionManager<DeviceContext>;
  clock: RecoveryWatchdogClock;
  /** True once the server is stopping; scrcpy endings are then expected. */
  isStopping: () => boolean;
  onTerminated: (context: DeviceContext, disposed: Promise<void>) => void;
}) {
  const { sessions, clock, isStopping } = deps;
  const recoveries = new WeakMap<
    DeviceContext,
    SessionRecoveryWatchdog<Client>
  >();
  const joinFrames = new WeakMap<DeviceContext, JoinFrames>();

  const canReceive = (client: Client) =>
    client.ws.getBufferedAmount() <= DROP_FRAME_BUFFERED_BYTES;
  const hasHealthyViewer = (context: DeviceContext, except?: Client) => {
    for (const viewer of context.clients) {
      if (viewer !== except && !viewer.awaitingKeyFrame && canReceive(viewer)) return true;
    }
    return false;
  };

  const markTerminal = (
    context: DeviceContext,
    nextStatus: Exclude<SessionStatus, "streaming">,
    reason: string,
    detail?: { code?: string; meta?: Record<string, string | number> | null },
  ) => {
    if (sessions.current !== context) return;
    if (!terminalTransitionAllowed(context.status, nextStatus)) return;
    context.terminalTransitionStarted = true;
    context.status = nextStatus;
    context.lastError = reason;
    context.lastErrorCode = detail?.code ?? null;
    context.lastErrorMeta = detail?.meta ?? null;
    const disposed = context.dispose(reason, {
      status: nextStatus,
      clientCode: nextStatus === "error" ? 1011 : 1000,
    });
    // A fresh simulator process would lose the running APK state.
    if (context.scrcpy.transport !== "apksim") deps.onTerminated(context, disposed);
  };

  const enqueueVideoReset = (client: Client, reason: string) => {
    const { context } = client;
    sessions.assertCurrent(context);
    context.inputQueue.assertOpen();
    const now = clock.now();
    // Client requests share the watchdog's gate, so they cannot restart an
    // encoder whose key frame is still on its way.
    const recovery = recoveries.get(context);
    if ((!context.scrcpy.requestKeyFrame && hasHealthyViewer(context, client)) || !canReceive(client)) {
      recovery?.markAwaiting(client);
      return { completion: Promise.resolve({ status: "coalesced" as const }) };
    }
    const blocked = recovery
      ? !recovery.canRequestReset(now)
      : now - context.lastVideoResetMs < VIDEO_RESET_COOLDOWN_MS;
    if (blocked) {
      return { completion: Promise.resolve({ status: "coalesced" as const }) };
    }
    // Priority: a reset must not wait behind a long swipe (the next step
    // boundary is at most ~20 ms away), and it is excluded from the depth
    // limit so a full gesture queue cannot block it.
    const accepted = context.scrcpy.requestKeyFrame ? (() => {
      const sent = context.scrcpy.requestKeyFrame();
      return { completion: Promise.resolve(sent).then(() => ({ status: "completed" as const })) };
    })() : context.inputQueue.enqueuePacket(resetVideoPacket(), {
      coalesceKey: "reset-video",
      priority: true,
    });
    recovery?.noteResetAdmitted(now);
    context.noteVideoReset(reason, now);
    return accepted;
  };

  const createRecovery = (context: DeviceContext) =>
    new SessionRecoveryWatchdog<Client>({
      clock,
      clients: () => context.clients,
      intervalMs: 250,
      shouldRetryAwaiting: (client, sourceQuiet) =>
        canReceive(client) && (!!context.scrcpy.requestKeyFrame || !hasHealthyViewer(context) ||
          (sourceQuiet && client.sentFrames === 0 && client.backpressureEvents === 0)),
      requestReset: (reason, now) => {
        if (!sessions.isCurrent(context) || context.status !== "streaming") {
          return false;
        }
        try {
          if (context.scrcpy.requestKeyFrame) {
            void Promise.resolve(context.scrcpy.requestKeyFrame()).catch(() => {});
            context.noteVideoReset(reason, now);
            return true;
          }
          const accepted = context.inputQueue.enqueuePacket(
            resetVideoPacket(),
            { coalesceKey: "reset-video", priority: true },
          );
          void accepted.completion.catch(() => {});
          context.noteVideoReset(reason, now);
          return true;
        } catch {
          return false;
        }
      },
    });

  const dropUntilKeyFrame = (
    client: Client,
    recovery: SessionRecoveryWatchdog<Client> | undefined,
  ) => {
    client.droppedFrames++;
    client.context.totalDroppedFrames++;
    recovery?.markAwaiting(client);
  };

  const sendFrame = (
    client: Client,
    payload: Buffer,
    isKeyFrame: boolean,
    recovery: SessionRecoveryWatchdog<Client> | undefined,
  ): boolean => {
    let sent: number;
    try {
      sent = client.ws.send(payload);
    } catch {
      client.context.clients.delete(client);
      try {
        client.ws.close(1011, "frame send failed");
      } catch {}
      return false;
    }
    const sendDecision = sendResultDecision(sent);
    if (sendDecision === "backpressure") {
      client.backpressureEvents++;
      client.context.totalBackpressureEvents++;
      dropUntilKeyFrame(client, recovery);
      return false;
    }
    if (sendDecision === "closed") {
      client.context.clients.delete(client);
      return false;
    }
    client.sentFrames++;
    if (isKeyFrame) recovery?.keyFrameAccepted(client);
    return true;
  };

  const deliverFrameToClient = (
    context: DeviceContext,
    client: Client,
    isKeyFrame: boolean,
    recovery: SessionRecoveryWatchdog<Client> | undefined,
    payloadFor: (frameMeta: boolean) => Buffer,
  ): boolean => {
    const decision = frameDeliveryDecision({
      awaitingKeyFrame: client.awaitingKeyFrame,
      isKeyFrame,
      bufferedBytes: client.ws.getBufferedAmount(),
      dropThresholdBytes: DROP_FRAME_BUFFERED_BYTES,
      closeThresholdBytes: CLOSE_CLIENT_BUFFERED_BYTES,
    });
    if (decision === "drop-awaiting-keyframe") {
      client.droppedFrames++;
      context.totalDroppedFrames++;
      return false;
    }
    if (decision === "close-slow-client") {
      context.clients.delete(client);
      try {
        client.ws.close(1013, "client too slow");
      } catch {}
      return false;
    }
    if (decision === "drop-buffered") {
      dropUntilKeyFrame(client, recovery);
      return false;
    }
    return sendFrame(client, payloadFor(client.frameMeta), isKeyFrame, recovery);
  };

  const join = (client: Client) => {
    const { context } = client;
    const recovery = recoveries.get(context);
    recovery?.markAwaiting(client);
    const frames = joinFrames.get(context)?.frames;
    if (frames?.length) {
      for (const frame of frames) {
        const config = frame.isKey ? context.cachedConfig : null;
        const framed = withFrameMeta(frame.data, frame, config);
        const raw = framed.subarray(FRAME_META_HEADER_BYTES);
        const sent = deliverFrameToClient(
          context,
          client,
          frame.isKey,
          recovery,
          (meta) => (meta ? framed : raw),
        );
        if (!sent) break;
      }
    } else if (
      canReceive(client) &&
      (context.scrcpy.requestKeyFrame || !hasHealthyViewer(context, client))
    ) {
      recovery?.requestVideoReset("client opened");
    }
  };

  const startFramePump = (context: DeviceContext) => {
    context.cachedConfig = null;
    const recovery = recoveries.get(context);
    const cache = new JoinFrames();
    joinFrames.set(context, cache);
    context.registerCleanup(() => cache.clear());

    const handlePacket = (f: VideoPacket) => {
      if (!sessions.isCurrent(context)) return;
      if (f.type === "session") {
        if (f.width > 0 && f.height > 0) {
          if (context.screen.width !== f.width || context.screen.height !== f.height) {
            context.invalidateScreen();
          }
          context.screen.width = f.width;
          context.screen.height = f.height;
          context.cachedConfig = null;
          cache.clear();
          // A new encoder session always opens with codec config and a
          // key frame. Requesting a reset here would restart the encoder
          // before it can send that key frame.
          for (const c of context.clients) {
            recovery?.markAwaiting(c);
            sendJson(c.ws, {
              type: "video-session",
              size: { width: f.width, height: f.height },
            });
          }
        }
        return;
      }
      if (f.isConfig) {
        context.cachedConfig = f.data;
        cache.clear();
        context.configPacketCount++;
        return;
      }
      context.frameCount++;
      recovery?.recordFrame(f.isKey);
      context.frameStats.record(f.data.length, f.isKey);
      const config = f.isKey ? context.cachedConfig : null;
      cache.append(f, config);
      if (context.clients.size === 0) return;
      let rawOut: Buffer | null = null;
      let framedOut: Buffer | null = null;
      for (const c of context.clients) {
        deliverFrameToClient(context, c, f.isKey, recovery, (meta) =>
          meta
            ? (framedOut ??= withFrameMeta(f.data, f, config, f.frameBuffer))
            : (rawOut ??= withConfig(f.data, config)),
        );
      }
    };

    const handleEnd = () => {
      if (!isStopping() && sessions.isCurrent(context)) {
        markTerminal(context, "stopped", `${context.scrcpy.transport} video stream ended`);
      }
    };

    const handleError = (err: unknown) => {
      if (
        isStopping() ||
        (context.signal.aborted && !context.terminalTransitionStarted)
      ) {
        return;
      }
      if (err instanceof ScrcpyStreamError) {
        markTerminal(context, "error", err.message, {
          code: err.code,
          meta: err.meta ?? null,
        });
      } else {
        markTerminal(context, "error", String(err));
      }
    };

    // Push path for real `FramedReader` sessions: parses packets directly inside
    // `sock.on("data")` with no per-frame Promise or microtask overhead.
    if (context.scrcpy.transport === "scrcpy" && context.scrcpy.videoReader) {
      const reader = context.scrcpy.videoReader;
      let finishPump!: () => void;
      const pump = new Promise<void>((resolve) => {
        finishPump = resolve;
      });
      let stopped = false;
      const finish = () => {
        if (stopped) return;
        stopped = true;
        stopPump();
        finishPump();
      };
      const stopPump = reader.startPacketPump(context.scrcpy.protocol, {
        headroomBytes: FRAME_META_HEADER_BYTES,
        onPacket: (f) => {
          if (stopped) return;
          // This runs inside the socket's `data` event: an exception here
          // must end the session like the pull pump does, not escape as an
          // uncaught error.
          try {
            if (isStopping() || !sessions.isCurrent(context)) {
              finish();
              return;
            }
            handlePacket(f);
          } catch (err) {
            finish();
            handleError(err);
          }
        },
        onEnd: () => {
          if (stopped) return;
          finish();
          handleEnd();
        },
        onError: (err) => {
          if (stopped) return;
          finish();
          handleError(err);
        },
      });
      context.registerCleanup(finish);
      void context.trackDrain(pump).catch(() => {});
      return;
    }

    // Fallback async pull loop for sessions without a `FramedReader` (e.g.
    // test fakes supplying only `readFrame`).
    const pump = (async () => {
      try {
        while (!isStopping() && sessions.isCurrent(context)) {
          const f = await context.scrcpy.readFrame();
          if (!sessions.isCurrent(context)) break;
          if (!f) {
            handleEnd();
            break;
          }
          handlePacket(f);
        }
      } catch (err) {
        handleError(err);
      }
    })();
    void context.trackDrain(pump).catch(() => {});
  };

  const attachSessionHandlers = (context: DeviceContext) => {
    context.scrcpy.proc.once("exit", (code, signal) => {
      // An abnormal exit (non-zero code or killed by signal) means scrcpy died
      // unexpectedly — classify it as "error" even if the video socket already
      // ended cleanly and marked the session "stopped" (markTerminal escalates).
      // Normal exits and server-initiated teardowns (the server stopping / a bumped
      // generation) are left alone.
      if (
        isStopping() ||
        sessions.current !== context ||
        (context.signal.aborted && !context.terminalTransitionStarted)
      ) {
        return;
      }
      if (!isAbnormalExit(code, signal) && context.scrcpy.transport !== "host-capture") return;
      const { reason, ...detail } = procExitDetail(code, signal, context.scrcpy.transport);
      markTerminal(context, "error", reason, detail);
    });
    context.scrcpy.controlSocket.once("error", (err) => {
      if (
        !isStopping() &&
        sessions.current === context &&
        (!context.signal.aborted || context.terminalTransitionStarted)
      ) {
        markTerminal(
          context,
          "error",
          `${context.scrcpy.transport} control socket error: ${err.message}`,
        );
      }
    });
    if (context.scrcpy.transport === "host-capture") {
      context.scrcpy.controlSocket.once("close", () => {
        if (!isStopping() && sessions.current === context && !context.signal.aborted) {
          markTerminal(context, "error", "scrcpy control socket closed");
        }
      });
    }
  };

  const activateContext = (context: DeviceContext) => {
    const recovery = createRecovery(context);
    recoveries.set(context, recovery);
    context.registerCleanup(() => recovery.stop());
    startFramePump(context);
    attachSessionHandlers(context);
    recovery.start();
  };

  return {
    activate: activateContext,
    join,
    enqueueVideoReset,
    recovery: (context: DeviceContext) => recoveries.get(context),
  };
}
