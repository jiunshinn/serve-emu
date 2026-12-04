import { publicErrorMessage } from "./command-failure.ts";
import { normalizeTextForControl, type Gesture } from "./input.ts";
import type { GeoFix } from "./location.ts";
import type { FoldPosture } from "./shared/foldable-contracts.ts";

// Wire shapes live in the shared contract so the UI parser and the server
// cannot drift apart.
export type {
  SessionEvent as RecordedEvent,
  SessionPage,
  SessionSnapshot,
  SessionSummary,
} from "./shared/api-contracts.ts";
import type {
  SessionEvent as RecordedEvent,
  SessionExport,
  SessionPage,
  SessionSnapshot,
  SessionSummary,
} from "./shared/api-contracts.ts";

export type SessionRecorderOptions = {
  maxEvents?: number;
  maxBytes?: number;
  clock?: SessionReplayClock;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

type HeldGesture = Extract<Gesture, { type: "touch" | "key" }>;

export const DEFAULT_MAX_SESSION_EVENTS = 2_000;
export const DEFAULT_MAX_SESSION_BYTES = 1024 * 1024;

export type ReplayHandlers = {
  dispatchGesture: (
    gesture: Gesture,
    signal: AbortSignal,
  ) => Promise<void> | void;
  setLocation: (fix: GeoFix, signal: AbortSignal) => Promise<void> | void;
  setPosture?: (posture: FoldPosture, signal: AbortSignal) => Promise<void> | void;
};

export type SessionReplayClock = {
  now: () => number;
  delay: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type SessionReplayRun = {
  snapshot: SessionSnapshot;
  completion: Promise<SessionSnapshot>;
};

export class SessionReplayValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionReplayValidationError";
  }
}

export class SessionReplayConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionReplayConflictError";
  }
}

export function parseSessionReplayMultiplier(value: unknown): number {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SessionReplayValidationError(
      "session replay payload must be an object",
    );
  }
  const raw = (value as Record<string, unknown>).multiplier;
  if (raw !== undefined && typeof raw !== "number") {
    throw new SessionReplayValidationError("multiplier must be a number");
  }
  const multiplier = raw ?? 1;
  validateMultiplier(multiplier);
  return multiplier;
}

type ActiveReplay = {
  id: number;
  controller: AbortController;
  completion: Promise<SessionSnapshot>;
};

const EMPTY_ARRAY_BYTES = 2;

function cloneGesture(gesture: Gesture): Gesture {
  return gesture.type === "text"
    ? { type: "text", text: normalizeTextForControl(gesture.text) }
    : { ...gesture };
}

function cloneEvent(event: RecordedEvent): RecordedEvent {
  if (event.kind === "gesture") {
    return { ...event, gesture: cloneGesture(event.gesture) };
  }
  if (event.kind === "location") {
    return { ...event, location: { ...event.location } };
  }
  return { ...event };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("session replay cancelled", "AbortError");
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(abortReason(signal)));
    const timeout = setTimeout(() => finish(resolve), Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const SYSTEM_REPLAY_CLOCK: SessionReplayClock = {
  now: Date.now,
  delay: abortableDelay,
};

function validateMultiplier(multiplier: number): void {
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) {
    throw new SessionReplayValidationError(
      "multiplier must be between 0 and 100",
    );
  }
}

export class SessionRecorder {
  #events: RecordedEvent[] = [];
  #eventBytes: number[] = [];
  #head = 0;
  #retainedBytes = EMPTY_ARRAY_BYTES;
  #droppedEvents = 0;
  #maxEvents: number;
  #maxBytes: number;
  #nextId = 1;
  #lastEventMs: number | null = null;
  #recording = true;
  #replaying = false;
  #replayStatus: SessionSnapshot["replayStatus"] = "idle";
  #replayStartedAt: string | null = null;
  #replayCompletedAt: string | null = null;
  #replayCancelledAt: string | null = null;
  #lastError: string | null = null;
  #nextReplayId = 1;
  #activeReplay: ActiveReplay | null = null;
  #closed = false;
  #admissionEpoch = 0;
  #clock: SessionReplayClock;

  constructor(
    clockOrOptions: SessionReplayClock | SessionRecorderOptions =
      SYSTEM_REPLAY_CLOCK,
  ) {
    const options =
      "delay" in clockOrOptions
        ? { clock: clockOrOptions }
        : clockOrOptions;
    this.#clock =
      options.clock ??
      (options.now || options.sleep
        ? {
            now: options.now ?? Date.now,
            delay: async (ms, signal) => {
              if (signal.aborted) throw abortReason(signal);
              await (options.sleep ?? ((value) => abortableDelay(value, signal)))(ms);
              if (signal.aborted) throw abortReason(signal);
            },
          }
        : SYSTEM_REPLAY_CLOCK);
    this.#maxEvents = options.maxEvents ?? DEFAULT_MAX_SESSION_EVENTS;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_SESSION_BYTES;
    if (!Number.isSafeInteger(this.#maxEvents) || this.#maxEvents <= 0) {
      throw new Error("maxEvents must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes < 2) {
      throw new Error("maxBytes must be a safe integer of at least 2");
    }
  }

  get isReplaying(): boolean {
    return this.#replaying;
  }

  get replayAdmissionEpoch(): number {
    return this.#admissionEpoch;
  }

  recordGesture(gesture: Gesture, source: string): void {
    this.#record({ kind: "gesture", gesture, source });
  }

  recordLocation(location: GeoFix, source: string): void {
    this.#record({ kind: "location", location, source });
  }

  recordPosture(posture: FoldPosture, source: string): void {
    this.#record({ kind: "posture", posture, source });
  }

  clear(): SessionSummary {
    if (this.#closed) {
      throw new SessionReplayConflictError("session recorder is closed");
    }
    if (this.#activeReplay) {
      throw new SessionReplayConflictError(
        "cannot clear session while replay is running",
      );
    }
    this.#admissionEpoch++;
    this.#events = [];
    this.#eventBytes = [];
    this.#head = 0;
    this.#retainedBytes = EMPTY_ARRAY_BYTES;
    this.#droppedEvents = 0;
    this.#lastEventMs = null;
    if (!this.#replaying) {
      this.#replayStatus = "idle";
      this.#replayStartedAt = null;
      this.#replayCompletedAt = null;
      this.#replayCancelledAt = null;
    }
    this.#lastError = null;
    return this.summary();
  }

  async cancelAndWait(): Promise<SessionSnapshot> {
    this.#admissionEpoch++;
    return this.#cancelActiveReplay();
  }

  async dispose(): Promise<SessionSnapshot> {
    this.#admissionEpoch++;
    this.#closed = true;
    this.#recording = false;
    return this.#cancelActiveReplay();
  }

  async #cancelActiveReplay(): Promise<SessionSnapshot> {
    const replay = this.#activeReplay;
    if (!replay) return this.snapshot();
    replay.controller.abort();
    await replay.completion;
    return this.snapshot();
  }

  #cloneActiveEvents(): RecordedEvent[] {
    const count = this.#events.length - this.#head;
    const out = new Array<RecordedEvent>(count);
    for (let i = 0; i < count; i++) {
      out[i] = cloneEvent(this.#events[this.#head + i]!);
    }
    return out;
  }

  snapshot(): SessionSnapshot {
    return {
      events: this.#cloneActiveEvents(),
      recording: this.#recording,
      replaying: this.#replaying,
      replayStatus: this.#replayStatus,
      replayStartedAt: this.#replayStartedAt,
      replayCompletedAt: this.#replayCompletedAt,
      replayCancelledAt: this.#replayCancelledAt,
      lastError: this.#lastError,
    };
  }

  summary(): SessionSummary {
    const count = this.#events.length - this.#head;
    const oldest = count > 0 ? this.#events[this.#head]! : null;
    const newest = count > 0 ? this.#events[this.#events.length - 1]! : null;
    return {
      eventCount: count,
      retainedBytes: this.#retainedBytes,
      limits: { maxEvents: this.#maxEvents, maxBytes: this.#maxBytes },
      droppedEvents: this.#droppedEvents,
      oldestEventId: oldest?.id ?? null,
      newestEventId: newest?.id ?? null,
      oldestEventAt: oldest?.at ?? null,
      newestEventAt: newest?.at ?? null,
      recording: this.#recording,
      replaying: this.#replaying,
      replayStartedAt: this.#replayStartedAt,
      replayCompletedAt: this.#replayCompletedAt,
      lastError: this.#lastError,
    };
  }

  page({ limit, before }: { limit: number; before?: number }): SessionPage {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error("limit must be a positive safe integer");
    }
    if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0)) {
      throw new Error("before must be a positive safe integer");
    }
    let end = this.#events.length;
    if (before !== undefined) {
      let lo = this.#head;
      let hi = end;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.#events[mid]!.id < before) lo = mid + 1;
        else hi = mid;
      }
      end = lo;
    }
    const start = Math.max(this.#head, end - limit);
    const events = new Array<RecordedEvent>(end - start);
    for (let i = start; i < end; i++) {
      events[i - start] = cloneEvent(this.#events[i]!);
    }
    const hasMore = start > this.#head;
    return {
      session: this.summary(),
      events,
      nextBefore: hasMore ? events[0]?.id ?? null : null,
      hasMore,
    };
  }

  export(): SessionExport {
    return { session: this.summary(), events: this.#cloneActiveEvents() };
  }

  /** Carries history across a transport failure without resuming an active replay. */
  copyHistory(): SessionRecorder {
    const recorder = new SessionRecorder({
      maxEvents: this.#maxEvents,
      maxBytes: this.#maxBytes,
      clock: this.#clock,
    });
    recorder.#events = this.#events.slice(this.#head);
    recorder.#eventBytes = this.#eventBytes.slice(this.#head);
    recorder.#retainedBytes = this.#retainedBytes;
    recorder.#droppedEvents = this.#droppedEvents;
    recorder.#nextId = this.#nextId;
    recorder.#lastEventMs = this.#lastEventMs;
    return recorder;
  }

  startReplay(handlers: ReplayHandlers, multiplier = 1): SessionReplayRun {
    if (this.#closed) {
      throw new SessionReplayConflictError("session recorder is closed");
    }
    if (this.#activeReplay) {
      throw new SessionReplayConflictError(
        "session replay is already running",
      );
    }
    if (this.#events.length - this.#head === 0) {
      throw new SessionReplayValidationError(
        "session has no recorded events",
      );
    }
    validateMultiplier(multiplier);
    if (!handlers.setPosture) {
      for (let i = this.#head; i < this.#events.length; i++) {
        if (this.#events[i]!.kind === "posture") {
          throw new SessionReplayValidationError(
            "posture replay is not supported for this device",
          );
        }
      }
    }

    const events = this.#cloneActiveEvents();
    const replay: ActiveReplay = {
      id: this.#nextReplayId++,
      controller: new AbortController(),
      completion: null!,
    };
    this.#activeReplay = replay;
    this.#replaying = true;
    this.#replayStatus = "running";
    this.#replayStartedAt = new Date(this.#clock.now()).toISOString();
    this.#replayCompletedAt = null;
    this.#replayCancelledAt = null;
    this.#lastError = null;
    replay.completion = Promise.resolve().then(() =>
      this.#executeReplay(replay, events, handlers, multiplier),
    );
    return { snapshot: this.snapshot(), completion: replay.completion };
  }

  async #executeReplay(
    replay: ActiveReplay,
    events: RecordedEvent[],
    handlers: ReplayHandlers,
    multiplier: number,
  ): Promise<SessionSnapshot> {
    let outcome: "completed" | "cancelled" | "error" = "completed";
    let targetMs = this.#clock.now();
    // Skip moves and releases whose down is missing from the retained history.
    const pressed = new Map<string, HeldGesture>();
    try {
      for (const event of events) {
        this.#assertReplayActive(replay);
        targetMs += event.delayMs / multiplier;
        await this.#clock.delay(
          Math.max(0, targetMs - this.#clock.now()),
          replay.controller.signal,
        );
        this.#assertReplayActive(replay);
        if (event.kind === "gesture") {
          const gesture = event.gesture;
          if (gesture.type === "touch" || (gesture.type === "key" && gesture.action !== undefined)) {
            const id = gesture.type === "touch"
              ? `touch:${gesture.pointerId ?? 0}`
              : `key:${gesture.keycode}`;
            if (gesture.action !== "down" && !pressed.has(id)) continue;
            // Marked before dispatch: a down interrupted mid-dispatch may
            // already be on the device.
            if (gesture.action !== "up") pressed.set(id, gesture);
            await handlers.dispatchGesture(gesture, replay.controller.signal);
            if (gesture.action === "up") pressed.delete(id);
          } else {
            await handlers.dispatchGesture(gesture, replay.controller.signal);
          }
        } else if (event.kind === "location") {
          await handlers.setLocation(
            event.location,
            replay.controller.signal,
          );
        } else {
          await handlers.setPosture!(event.posture, replay.controller.signal);
        }
        this.#assertReplayActive(replay);
      }
    } catch (err) {
      if (
        replay.controller.signal.aborted ||
        this.#activeReplay?.id !== replay.id
      ) {
        outcome = "cancelled";
      } else {
        outcome = "error";
        this.#lastError = publicErrorMessage(err);
        // The replay runs after its API response; `lastError` keeps only the
        // public message, so the detail is logged here.
        console.error("[session] replay failed:", err);
      }
    } finally {
      await this.#releaseInputs(pressed, handlers);
      if (this.#activeReplay?.id === replay.id) {
        const finishedAt = new Date(this.#clock.now()).toISOString();
        this.#replaying = false;
        this.#replayStatus = outcome;
        this.#replayCompletedAt =
          outcome === "completed" ? finishedAt : null;
        this.#replayCancelledAt =
          outcome === "cancelled" ? finishedAt : null;
        this.#activeReplay = null;
      }
    }
    return this.snapshot();
  }

  async #releaseInputs(
    pressed: Map<string, HeldGesture>,
    handlers: ReplayHandlers,
  ): Promise<void> {
    if (pressed.size === 0) return;
    // Runs after cancellation too, so it needs its own (never aborted) signal;
    // the handlers still refuse to touch a different device session.
    const signal = new AbortController().signal;
    const held = Array.from(pressed.values());
    pressed.clear();
    await Promise.all(
      held.map(async (gesture) => {
        try {
          await handlers.dispatchGesture({ ...gesture, action: "up" }, signal);
        } catch {
          // The session ended or changed; its input state went with it.
        }
      }),
    );
  }

  #assertReplayActive(replay: ActiveReplay): void {
    if (
      replay.controller.signal.aborted ||
      this.#activeReplay?.id !== replay.id
    ) {
      throw abortReason(replay.controller.signal);
    }
  }

  #record(
    event:
      | { kind: "gesture"; gesture: Gesture; source: string }
      | { kind: "location"; location: GeoFix; source: string }
      | { kind: "posture"; posture: FoldPosture; source: string },
  ): void {
    if (this.#closed || !this.#recording || this.#replaying) return;
    const now = this.#clock.now();
    const delayMs =
      this.#lastEventMs !== null
        ? Math.max(0, now - this.#lastEventMs)
        : 0;
    this.#lastEventMs = now;
    const base = {
      id: this.#nextId++,
      at: new Date(now).toISOString(),
      delayMs,
      source: event.source,
    };
    const recorded: RecordedEvent =
      event.kind === "gesture"
        ? { ...base, kind: "gesture", gesture: cloneGesture(event.gesture) }
        : event.kind === "location"
          ? { ...base, kind: "location", location: { ...event.location } }
          : { ...base, kind: "posture", posture: event.posture };
    const bytes = Buffer.byteLength(JSON.stringify(recorded), "utf8");
    if (EMPTY_ARRAY_BYTES + bytes > this.#maxBytes) {
      this.#droppedEvents++;
      return;
    }
    this.#events.push(recorded);
    this.#eventBytes.push(bytes);
    const activeCount = this.#events.length - this.#head;
    this.#retainedBytes += bytes + (activeCount > 1 ? 1 : 0);
    while (
      this.#events.length - this.#head > this.#maxEvents ||
      this.#retainedBytes > this.#maxBytes
    ) {
      const removedBytes = this.#eventBytes[this.#head]!;
      this.#events[this.#head] = undefined as unknown as RecordedEvent;
      this.#head++;
      this.#retainedBytes -=
        removedBytes + (this.#events.length - this.#head > 0 ? 1 : 0);
      this.#droppedEvents++;
    }
    if (this.#head >= 64 && this.#head * 2 >= this.#events.length) {
      this.#events = this.#events.slice(this.#head);
      this.#eventBytes = this.#eventBytes.slice(this.#head);
      this.#head = 0;
    }
  }
}
