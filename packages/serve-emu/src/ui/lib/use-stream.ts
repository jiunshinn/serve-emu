import { deviceSessionStore, type DeviceSessionHealthRequest } from "./device-session-store";
import { bindPollVisibility, createPollController } from "./polling";
import { parseStreamHealth, type StreamHealth } from "./stream-state";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  deriveStreamDisplayStatus,
  gateStreamEventGeneration,
  isCurrentStreamClientEpoch,
  isStreamFatalStatus,
  reduceStreamLifecycle,
} from "./stream-lifecycle";
import type {
  StreamEventGenerationGate,
  StreamFatalStatus,
  StreamLifecycleState,
} from "./stream-lifecycle";
import type { DeviceSize } from "../../shared/api-contracts";
import type { Gesture } from "../../shared/control-contracts";
import type { WsMessageOptions } from "../../shared/websocket-contracts";
import type {
  StreamStats,
  StreamWorkerEvent,
  WorkerCommand,
} from "../../shared/worker-contracts";

export type { DeviceSize, StreamStats };

export type StreamState = {
  controlError: string | null;
  status: string;
  generation: number;
  lastRenderedAt: number | null;
  fps: number;
  deviceSize: DeviceSize | null;
  stats: StreamStats | null;
  /** Other scrcpy sessions streaming this device, per the server's probe. */
  otherScrcpySessions: number;
};

/** Sends one control gesture; the hook adds `requestId` and `ack`. */
export type Sender = (
  msg: Gesture & Pick<WsMessageOptions, "record">,
  ack?: boolean,
) => void;

/** postMessage, checked against the worker's command contract. */
function postCommand(
  worker: Worker,
  command: WorkerCommand<OffscreenCanvas>,
  transfer: Transferable[] = [],
): void {
  worker.postMessage(command, transfer);
}

// A canvas can transfer control to an OffscreenCanvas only once, so the worker
// that received it must be reused if the effect re-runs for the same element.
type CanvasSession = { worker: Worker; generation: number; clientEpoch: number };
const sessions = new WeakMap<HTMLCanvasElement, CanvasSession>();

const HEALTH_POLL_INTERVAL_MS = 1_500;
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;

export function useStream(canvasRef: RefObject<HTMLCanvasElement>) {
  const [state, setState] = useState<StreamState>({
    status: "connecting…",
    controlError: null,
    generation: 0,
    lastRenderedAt: null,
    fps: 0,
    deviceSize: null,
    stats: null,
    otherScrcpySessions: 0,
  });
  const sessionRef = useRef<CanvasSession | null>(null);
  const requestSequenceRef = useRef(0);
  const clearControlError = useCallback(() => setState((s) => ({ ...s, controlError: null })), []);

  const send = useCallback<Sender>((msg, ack = true) => {
    if (!sessionRef.current) return;
    const { clientEpoch, worker } = sessionRef.current;
    postCommand(worker, {
      type: "send",
      clientEpoch,
      text: JSON.stringify({ ...msg, requestId: `${clientEpoch}:${++requestSequenceRef.current}`, ...(!ack ? { ack: false } : {}) }),
    });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof Worker !== "function" || typeof canvas.transferControlToOffscreen !== "function") {
      setState((s) => ({ ...s, status: "OffscreenCanvas unsupported" }));
      return;
    }

    let cancelled = false;
    let currentLifecycle: StreamLifecycleState | null = null;
    let lastRenderedAt: number | null = null;
    let serverTerminalStatus: string | null = null;
    let workerFatalStatus: StreamFatalStatus | null = null;
    const displayStatus = () => serverTerminalStatus ?? workerFatalStatus ??
      (currentLifecycle ? deriveStreamDisplayStatus(currentLifecycle, Date.now()) : "connecting");

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${proto}//${location.host}/ws?frame-meta=1`;

    const previous = sessions.get(canvas);
    const session = {
      worker: previous?.worker ?? new Worker(new URL("./stream-worker.ts", import.meta.url), {
        type: "module",
        name: "stream-worker",
      }),
      generation: previous?.generation ?? 0,
      clientEpoch: (previous?.clientEpoch ?? 0) + 1,
    };
    sessions.set(canvas, session);
    const { worker, clientEpoch } = session;
    let generationGate: StreamEventGenerationGate = {
      currentGeneration: session.generation,
      awaitingConnectBoundary: !!previous,
    };
    sessionRef.current = session;

    const onMessage = (e: MessageEvent) => {
      if (cancelled) return;
      const msg = e.data as StreamWorkerEvent;
      // A transferred canvas keeps its worker across effect replay. The epoch
      // is the connect-command nonce, so events queued by the prior listener
      // cannot satisfy this setup's generation boundary.
      if (!isCurrentStreamClientEpoch(clientEpoch, msg.clientEpoch)) return;
      if (msg.type === "lifecycle" && msg.state.generation !== msg.generation) return;
      const { gate, disposition } = gateStreamEventGeneration(
        generationGate,
        msg.generation,
        msg.type === "lifecycle" ? msg.state.reason : null,
      );
      if (disposition !== "current" && disposition !== "new-generation") return;
      generationGate = gate;
      const isNewGeneration = disposition === "new-generation";
      if (isNewGeneration) {
        session.generation = gate.currentGeneration;
        currentLifecycle = null;
        lastRenderedAt = null;
        // Terminal health belongs to the previous worker generation. A fresh
        // health response can re-assert it if the server is still terminal.
        serverTerminalStatus = null;
        workerFatalStatus = null;
        healthPoll.restart(gate.currentGeneration);
      }

      if (msg.type === "lifecycle") {
        currentLifecycle = msg.state;
        if (
          msg.state.lastRenderedAt !== null &&
          (lastRenderedAt === null || msg.state.lastRenderedAt > lastRenderedAt)
        ) {
          lastRenderedAt = msg.state.lastRenderedAt;
        }
      } else if (msg.type === "rendered") {
        if (lastRenderedAt === null || msg.at > lastRenderedAt) lastRenderedAt = msg.at;
        if (currentLifecycle) {
          currentLifecycle = reduceStreamLifecycle(currentLifecycle, {
            type: "frame-rendered",
            generation: msg.generation,
            at: msg.at,
          });
        }
      }
      if (msg.type === "status" && isStreamFatalStatus(msg.status)) {
        workerFatalStatus = msg.status;
      }

      setState((prev) => {
        const generation = generationGate.currentGeneration;
        let next = prev;
        // Only a lifecycle snapshot can advance the generation.
        if (isNewGeneration) {
          return { ...prev, generation, lastRenderedAt, status: displayStatus(), fps: 0, stats: null };
        }
        if (prev.generation !== generation || prev.lastRenderedAt !== lastRenderedAt) {
          next = { ...prev, generation, lastRenderedAt };
        }

        if (msg.type === "control-error") {
          next = { ...next, controlError: msg.error };
        } else if (msg.type === "control-dropped") {
          next = { ...next, controlError: "Connection unavailable. Input was not sent." };
        } else if (msg.type === "lifecycle" || msg.type === "rendered") {
          const status = displayStatus();
          if (next.status !== status) next = { ...next, status };
        } else if (msg.type === "status") {
          const status = msg.status === "streaming" && lastRenderedAt === null
            ? displayStatus()
            : serverTerminalStatus ?? workerFatalStatus ?? msg.status;
          if (next.status !== status) next = { ...next, status };
        } else if (msg.type === "session") {
          next = { ...next, deviceSize: msg.size };
        } else if (msg.type === "stats") {
          next = { ...next, fps: msg.stats.fps, stats: msg.stats };
        }

        return next;
      });
    };
    worker.addEventListener("message", onMessage);

    // Listen before init/connect: a reused worker can publish its clean
    // generation boundary synchronously with the command.
    if (!previous) {
      const offscreen = canvas.transferControlToOffscreen();
      postCommand(
        worker,
        { type: "init", clientEpoch, canvas: offscreen, url },
        [offscreen],
      );
    } else {
      setState((prev) => ({
        ...prev,
        status: "connecting",
        lastRenderedAt: null,
        fps: 0,
        stats: null,
      }));
      postCommand(worker, { type: "connect", clientEpoch });
    }

    const lifecycleTimer = setInterval(() => {
      if (cancelled || !currentLifecycle) return;
      const status = displayStatus();
      setState((prev) => (prev.status === status ? prev : { ...prev, status }));
    }, 1_000);

    const applyServerStatus = (d: StreamHealth) => {
      serverTerminalStatus =
        d.status && d.status !== "streaming" ? d.lastError || d.status : null;
      setState((prev) => ({
        ...prev,
        deviceSize: d.size,
        otherScrcpySessions: d.otherScrcpySessions ?? 0,
        ...(serverTerminalStatus ? { status: serverTerminalStatus } : {}),
      }));
    };

    type HealthPollResult = {
      data: StreamHealth;
      sessionRequest: DeviceSessionHealthRequest;
    };
    // Keyed by the stream generation: a new generation restarts the poll so
    // metadata refreshes at once, and a response for an older generation is
    // inert. Polling pauses while the tab is hidden and resumes immediately.
    const healthPoll = createPollController<HealthPollResult, number>({
      intervalMs: HEALTH_POLL_INTERVAL_MS,
      task: async ({ signal }) => {
        const sessionRequest = deviceSessionStore.beginHealthRequest();
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal.addEventListener("abort", abort, { once: true });
        const requestTimeout = setTimeout(abort, HEALTH_REQUEST_TIMEOUT_MS);
        try {
          const response = await fetch("/health", { signal: controller.signal });
          return { data: parseStreamHealth(await response.json()), sessionRequest };
        } finally {
          clearTimeout(requestTimeout);
          signal.removeEventListener("abort", abort);
        }
      },
      onResult: ({ data, sessionRequest }, { key: requestGeneration }) => {
        if (cancelled || requestGeneration !== generationGate.currentGeneration) return;
        if (!deviceSessionStore.applyHealth(data, sessionRequest)) return;
        applyServerStatus(data);
      },
      // The stream lifecycle remains authoritative when metadata is
      // temporarily unavailable.
      onError: () => {},
    });
    const unbindHealthVisibility = bindPollVisibility(healthPoll, document);

    healthPoll.start(generationGate.currentGeneration);

    return () => {
      cancelled = true;
      unbindHealthVisibility();
      healthPoll.stop();
      clearInterval(lifecycleTimer);
      worker.removeEventListener("message", onMessage);
      postCommand(worker, { type: "stop", clientEpoch });
      sessionRef.current = null;
    };
  }, [canvasRef]);

  return { state, send, clearControlError };
}
