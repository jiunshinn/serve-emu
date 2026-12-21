import type { AccessibilitySnapshot } from "./accessibility.ts";
import { ControlInputQueue } from "./control-input-queue.ts";
import { FrameStatWindow } from "./frame-stat-window.ts";
import type { Screen } from "./input.ts";
import type { GeoFix } from "./location.ts";
import { LogcatHub } from "./logcat.ts";
import { RoutePlayback } from "./route-playback.ts";
import type { StreamSession } from "./apksim.ts";
import { TreeReader } from "./tree-reader.ts";
import { closeScrcpySession } from "./scrcpy.ts";
import { SessionRecorder } from "./session-recorder.ts";
import type { SessionStatus } from "./session-status.ts";

const FRAME_STAT_WINDOW = 240;
// Reset times kept for the recent rate in /health. The watchdog's 500 ms
// cooldown allows at most 120 resets a minute, so this never drops one
// that is still inside the window.
const MAX_RECENT_VIDEO_RESETS = 128;
const VIDEO_RESET_RATE_WINDOW_MS = 60_000;

export class SessionChangedError extends Error {
  readonly code = "session_changed";

  constructor(
    readonly expectedGeneration: number,
    readonly activeGeneration: number | null,
  ) {
    super(
      activeGeneration === null
        ? `device session ${expectedGeneration} is no longer active`
        : `device session changed from generation ${expectedGeneration} to ${activeGeneration}`,
    );
    this.name = "SessionChangedError";
  }
}

export type SessionClient = {
  ws: { close(code?: number, reason?: string): void };
};

type Cleanup = () => void | Promise<void>;

type ActiveDeviceSessionOpts<TClient extends SessionClient> = {
  serial: string;
  generation: number;
  scrcpy: StreamSession;
  fastAccessibility?: boolean;
  fastInspection?: boolean;
  applyLocation: (serial: string, fix: GeoFix, signal: AbortSignal) => Promise<void>;
  closeClient?: (client: TClient, code: number, reason: string) => void;
  inputQueue?: ControlInputQueue;
  recorder?: SessionRecorder;
  now?: () => number;
};

export type DisposeDeviceSessionOpts = {
  status?: Exclude<SessionStatus, "streaming">;
  clientCode?: number;
  /** A client stopped this device on purpose (POST /api/avds/stop). */
  byClient?: boolean;
};

/**
 * Everything whose lifetime is tied to one selected Android device.
 *
 * A context is never reused. Device switches publish a newly prepared context
 * and then dispose the previous generation. Async work may finish late, but it
 * can only see this context's state and its aborted signal, never the next one.
 */
export class ActiveDeviceSession<
  TClient extends SessionClient = SessionClient,
> {
  readonly serial: string;
  readonly generation: number;
  readonly scrcpy: StreamSession;
  readonly treeReader?: TreeReader;
  readonly screen: Screen;
  readonly recorder: SessionRecorder;
  readonly logcat: LogcatHub;
  readonly inputQueue: ControlInputQueue;
  readonly route: RoutePlayback;
  readonly clients = new Set<TClient>();
  readonly abortController = new AbortController();
  readonly frameStats = new FrameStatWindow(FRAME_STAT_WINDOW);

  status: SessionStatus = "streaming";
  terminalTransitionStarted = false;
  startedMs: number;
  startedAt: string;
  stoppedAt: string | null = null;
  lastError: string | null = null;
  lastErrorCode: string | null = null;
  lastErrorMeta: Record<string, string | number> | null = null;
  frameCount = 0;
  configPacketCount = 0;
  totalDroppedFrames = 0;
  totalBackpressureEvents = 0;
  videoResetRequests = 0;
  lastVideoResetAt: string | null = null;
  lastVideoResetReason: string | null = null;
  lastVideoResetMs = 0;
  /** See {@link DisposeDeviceSessionOpts.byClient}. */
  stoppedByClient = false;
  /** Video resets by reason; reasons are a small fixed set. */
  readonly videoResetsByReason: Record<string, number> = {};
  /**
   * Other scrcpy sessions on this device (another server, a desktop scrcpy),
   * from the latest background probe; null until the first probe answers.
   */
  contention: { otherScrcpySessions: number; checkedAt: string } | null = null;
  #recentVideoResetMs: number[] = [];
  lastLocation: (GeoFix & { appliedAt: string }) | null = null;
  cachedConfig: Buffer | null = null;

  #accessibilitySnapshotCache: {
    snapshot: AccessibilitySnapshot;
    loadedMs: number;
  } | null = null;
  #accessibilitySnapshotInFlight: Promise<AccessibilitySnapshot> | null = null;
  #captureRevision = 0;
  #screenRevision = 0;
  #closeClient: (client: TClient, code: number, reason: string) => void;
  #cleanup = new Set<Cleanup>();
  #cleanupTasks = new Set<Promise<unknown>>();
  #drains = new Set<Promise<unknown>>();
  #disposeTask: Promise<void> | null = null;
  #now: () => number;

  constructor(opts: ActiveDeviceSessionOpts<TClient>) {
    this.serial = opts.serial;
    this.recorder = opts.recorder ?? new SessionRecorder();
    this.logcat = new LogcatHub(opts.serial);
    this.generation = opts.generation;
    this.scrcpy = opts.scrcpy;
    if ((opts.fastAccessibility || opts.fastInspection) && opts.scrcpy.transport === "scrcpy") {
      const reader = new TreeReader(opts.serial, opts.fastInspection);
      this.treeReader = reader;
      this.registerCleanup(() => reader.close());
    }
    this.screen = {
      width: opts.scrcpy.meta.width,
      height: opts.scrcpy.meta.height,
    };
    this.#now = opts.now ?? Date.now;
    this.startedMs = this.#now();
    this.startedAt = new Date(this.startedMs).toISOString();
    this.#closeClient =
      opts.closeClient ??
      ((client, code, reason) => {
        client.ws.close(code, reason);
      });
    this.inputQueue =
      opts.inputQueue ??
      (opts.scrcpy.controlSocket
        ? new ControlInputQueue({ socket: opts.scrcpy.controlSocket })
        : new ControlInputQueue({
            writer: {
              async write() {
                throw new Error("scrcpy control socket is unavailable");
              },
            },
          }));
    this.route = new RoutePlayback({
      applyLocation: async (fix, signal) => {
        this.assertUsable();
        await opts.applyLocation(this.serial, fix, signal);
        this.assertUsable();
      },
      onLocation: (fix) => {
        if (!this.signal.aborted) this.lastLocation = fix;
      },
    });
  }

  noteVideoReset(reason: string, nowMs: number): void {
    this.videoResetRequests++;
    this.lastVideoResetMs = nowMs;
    this.lastVideoResetAt = new Date(nowMs).toISOString();
    this.lastVideoResetReason = reason;
    this.videoResetsByReason[reason] = (this.videoResetsByReason[reason] ?? 0) + 1;
    this.#recentVideoResetMs.push(nowMs);
    if (this.#recentVideoResetMs.length > MAX_RECENT_VIDEO_RESETS) {
      this.#recentVideoResetMs.shift();
    }
  }

  recentVideoResets(nowMs: number): number {
    const since = nowMs - VIDEO_RESET_RATE_WINDOW_MS;
    return this.#recentVideoResetMs.filter((at) => at > since).length;
  }

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get disposed(): boolean {
    return this.#disposeTask !== null;
  }

  get accessibilitySnapshotInFlight(): boolean {
    return this.#accessibilitySnapshotInFlight !== null;
  }

  get screenRevision(): number {
    return this.#screenRevision;
  }

  invalidateScreen(): void {
    this.#screenRevision++;
    this.invalidateAccessibilitySnapshot();
  }

  invalidateAccessibilitySnapshot(): void {
    this.#captureRevision = -1;
    this.#accessibilitySnapshotCache = null;
  }

  assertUsable(activeGeneration: number | null = this.generation): void {
    if (this.signal.aborted || activeGeneration !== this.generation) {
      throw new SessionChangedError(this.generation, activeGeneration);
    }
  }

  readAccessibilitySnapshot(
    load: (serial: string, signal: AbortSignal) => Promise<AccessibilitySnapshot>,
    cacheMs = 2_500,
    afterPending = false,
    waiter?: AbortSignal,
  ): Promise<AccessibilitySnapshot> {
    this.assertUsable();
    waiter?.throwIfAborted();
    const cached = this.#accessibilitySnapshotCache;
    if (cached) {
      const age = this.#now() - cached.loadedMs;
      if (age >= 0 && age < cacheMs) {
        return Promise.resolve(cached.snapshot);
      }
    }
    if (this.#accessibilitySnapshotInFlight) {
      if (!afterPending && this.#captureRevision === this.#screenRevision) {
        return this.#accessibilitySnapshotInFlight;
      }
      // Android permits only one UI automation reader at a time. Wait for the
      // previous read to drain, then share the next read with other callers.
      const retry = () => this.readAccessibilitySnapshot(load, cacheMs, false, waiter);
      return this.#accessibilitySnapshotInFlight.then(retry, retry);
    }

    this.#captureRevision = this.#screenRevision;
    const request = load(this.serial, this.signal)
      .then((snapshot) => {
        this.assertUsable();
        if (this.#captureRevision === this.#screenRevision) {
          this.#accessibilitySnapshotCache = { snapshot, loadedMs: this.#now() };
        }
        return snapshot;
      })
      .finally(() => {
        if (this.#accessibilitySnapshotInFlight === request) {
          this.#accessibilitySnapshotInFlight = null;
        }
      });
    this.#accessibilitySnapshotInFlight = this.trackDrain(request);
    return this.#accessibilitySnapshotInFlight;
  }

  registerCleanup(cleanup: Cleanup): () => void {
    if (this.signal.aborted) {
      this.#startCleanup(cleanup);
      return () => {};
    }
    this.#cleanup.add(cleanup);
    return () => this.#cleanup.delete(cleanup);
  }

  trackDrain<T>(task: Promise<T>): Promise<T> {
    this.assertUsable();
    this.#drains.add(task);
    void task.finally(() => this.#drains.delete(task)).catch(() => {});
    return task;
  }

  closeClients(code: number, reason: string): void {
    for (const client of this.clients) {
      try {
        this.#closeClient(client, code, reason);
      } catch {}
    }
    this.clients.clear();
  }

  /** Idempotent; every owner receives the exact same cleanup promise. */
  dispose(reason: string, opts: DisposeDeviceSessionOpts = {}): Promise<void> {
    // Recorded even on a session that already ended: the client still chose
    // to stop the device, so the CLI keeps serving when its emulator exits.
    if (opts.byClient) this.stoppedByClient = true;
    if (this.#disposeTask) return this.#disposeTask;

    let finishDispose!: () => void;
    // Publish the shared promise before aborting or closing resources: either
    // action may synchronously invoke a listener that calls dispose() again.
    this.#disposeTask = new Promise<void>((resolve) => {
      finishDispose = resolve;
    });

    const nextStatus = opts.status ?? "stopped";
    this.status = nextStatus;
    this.lastError = reason;
    this.stoppedAt = new Date(this.#now()).toISOString();
    this.abortController.abort(new SessionChangedError(this.generation, null));
    this.inputQueue.close(new Error(reason));
    this.logcat.close(reason);
    // Stop route playback before cancelling replay, which awaits its task.
    this.route.stop();
    this.route.close();
    const replayDisposed = this.recorder.dispose();
    this.closeClients(opts.clientCode ?? (nextStatus === "error" ? 1011 : 1000), reason);

    const cleanups = Array.from(this.#cleanup);
    this.#cleanup.clear();
    const drains = Array.from(this.#drains);

    void (async () => {
      for (const cleanup of cleanups) this.#startCleanup(cleanup);
      await replayDisposed;
      // Closing the sockets ends the drains; the rest of scrcpy's cleanup
      // (process reap, adb forward removal) settles before dispose resolves so
      // shutdown cannot exit with a forward still installed.
      const scrcpyClosed = closeScrcpySession(this.scrcpy);
      await Promise.allSettled(drains);
      await this.#drainCleanups();
      await scrcpyClosed;
      // A route start that was awaiting its initial location can otherwise
      // create a timer after the first close(). Close again after draining it.
      this.route.stop();
      this.route.close();
    })().then(finishDispose, finishDispose);
    return this.#disposeTask;
  }

  #startCleanup(cleanup: Cleanup): void {
    const task = Promise.resolve().then(cleanup);
    this.#cleanupTasks.add(task);
    void task.finally(() => this.#cleanupTasks.delete(task)).catch(() => {});
  }

  async #drainCleanups(): Promise<void> {
    while (this.#cleanupTasks.size > 0) {
      await Promise.allSettled(Array.from(this.#cleanupTasks));
    }
  }
}

export type ManagedDeviceSession = {
  readonly serial: string;
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly stoppedByClient?: boolean;
  dispose(reason: string, opts?: DisposeDeviceSessionOpts): Promise<void>;
};

/** Serializes every transition and owns the single published active context. */
export class DeviceSessionManager<TContext extends ManagedDeviceSession> {
  #current: TContext;
  // The last generation handed to a candidate. Numbers are never reused: a
  // candidate that failed may already have been disposed, and its cleanup
  // marked its generation cancelled (for uploads), so the next candidate
  // must not inherit that number (#167).
  #lastGeneration: number;
  #tail: Promise<void> = Promise.resolve();
  #transitionController: AbortController | null = null;
  #recoveryController: AbortController | null = null;
  #closing = false;
  #closed = false;
  #allocateGeneration: () => number;

  /**
   * `allocateGeneration` lets managers that share an upload service draw
   * from one sequence, so a generation never names two sessions.
   */
  constructor(initial: TContext, allocateGeneration?: () => number) {
    this.#current = initial;
    this.#lastGeneration = initial.generation;
    this.#allocateGeneration =
      allocateGeneration ?? (() => ++this.#lastGeneration);
  }

  get current(): TContext {
    return this.#current;
  }

  isCurrent(context: TContext): boolean {
    return this.#current === context && !context.signal.aborted;
  }

  isPublished(context: TContext): boolean {
    return this.#current === context;
  }

  assertCurrent(context: TContext): void {
    if (!this.isCurrent(context)) {
      throw new SessionChangedError(
        context.generation,
        this.#closed ||
          (this.#current === context && context.signal.aborted)
          ? null
          : this.#current.generation,
      );
    }
  }

  assertPublished(context: TContext): void {
    if (this.#closing || !this.isPublished(context)) {
      throw new SessionChangedError(
        context.generation,
        this.#closing ? null : this.#current.generation,
      );
    }
  }

  switch(
    serial: string,
    prepare: (
      serial: string,
      generation: number,
      signal: AbortSignal,
    ) => Promise<TContext>,
    activate?: (context: TContext) => void,
    recover?: TContext,
    /** Reopen this context's device if needed; fails once the context is replaced. */
    restart?: { context: TContext; when: () => boolean },
  ): Promise<TContext> {
    // Explicit selection or stop takes precedence over an automatic reopen,
    // even if scrcpy is still preparing the replacement.
    this.#cancelRecovery();
    const recovery = recover ? new AbortController() : null;
    if (recovery) this.#recoveryController = recovery;
    const operation = this.#enqueue(async () => {
      if (this.#closing) throw new Error("device session manager is closed");
      const previous = this.#current;
      recovery?.signal.throwIfAborted();
      if (recover && (previous !== recover || recover.stoppedByClient)) {
        throw new SessionChangedError(recover.generation, previous.generation);
      }
      if (restart && previous !== restart.context) {
        throw new SessionChangedError(restart.context.generation, previous.generation);
      }
      if (previous.serial === serial && !previous.signal.aborted && !restart?.when()) {
        return previous;
      }

      // Candidate startup happens while the old context remains published. A
      // failed preparation therefore leaves the working device untouched.
      const transition = recovery ?? new AbortController();
      this.#transitionController = transition;
      let next: TContext;
      try {
        next = await prepare(serial, this.#allocateGeneration(), transition.signal);
      } finally {
        if (this.#transitionController === transition) {
          this.#transitionController = null;
        }
      }
      if (this.#closing) {
        await next.dispose("server stopped during device switch");
        throw new Error("device session manager is closed");
      }
      if (recovery?.signal.aborted) {
        await next.dispose("automatic recovery superseded");
        recovery.signal.throwIfAborted();
      }

      // Publication is one synchronous assignment. From here on every health
      // and request capture observes the complete next generation.
      this.#current = next;
      try {
        activate?.(next);
      } catch (err) {
        this.#current = previous;
        await next.dispose("device session activation failed");
        throw err;
      }
      await previous.dispose("device switched", { clientCode: 1012 });
      return next;
    });
    return recovery
      ? operation.finally(() => {
          if (this.#recoveryController === recovery) this.#recoveryController = null;
        })
      : operation;
  }

  stop(
    context: TContext,
    reason: string,
    opts: DisposeDeviceSessionOpts = {},
  ): Promise<void> {
    if (this.isPublished(context)) this.#cancelRecovery();
    return this.#enqueue(async () => {
      this.assertPublished(context);
      await context.dispose(reason, opts);
    });
  }

  close(reason: string): Promise<void> {
    this.#closing = true;
    this.#cancelRecovery();
    this.#transitionController?.abort(
      new SessionChangedError(this.#current.generation, null),
    );
    const activeAtClose = this.#current;
    const immediateDispose = activeAtClose.dispose(reason, {
      clientCode: 1001,
    });
    return this.#enqueue(async () => {
      if (this.#closed) {
        await immediateDispose;
        return;
      }
      this.#closed = true;
      await immediateDispose;
      if (this.#current !== activeAtClose) {
        await this.#current.dispose(reason, { clientCode: 1001 });
      }
    });
  }

  #cancelRecovery(): void {
    this.#recoveryController?.abort(
      new SessionChangedError(this.#current.generation, null),
    );
    this.#recoveryController = null;
  }

  #enqueue<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
}
