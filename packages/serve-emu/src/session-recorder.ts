import { BoundedHistory } from "./shared/bounded-history.ts";
import { isRecord } from "./shared/validate.ts";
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
  if (!isRecord(value)) {
    throw new SessionReplayValidationError(
      "session replay payload must be an object",
    );
  }
  const raw = value.multiplier;
  if (raw !== undefined && typeof raw !== "number") {
    throw new SessionReplayValidationError("multiplier must be a number");
  }
  const multiplier = raw ?? 1;
  validateMultiplier(multiplier);
  return multiplier;
}

type ActiveReplay = {
  controller: AbortController;
  completion: Promise<SessionSnapshot>;
};

const EMPTY_ARRAY_BYTES = 2;

// A retained event has no delay once its predecessor is evicted.
// Replace it because a recovered session can share the original event.
function firstEvent(event: RecordedEvent, bytes: number): [RecordedEvent, number] {
  if (!event.delayMs) return [event, bytes];
  return [{ ...event, delayMs: 0 }, bytes - (String(event.delayMs).length - 1)];
}

function cloneGesture(gesture: Gesture): Gesture {
  return gesture.type === "text"
    ? { type: "text", text: normalizeTextForControl(gesture.text) }
    : { ...gesture };
}

function cloneEvent(event: RecordedEvent): RecordedEvent {
  if (event.kind === "gesture") {
    return { ...event, gesture: { ...event.gesture } };
  }
  if (event.kind === "location") {
    return { ...event, location: { ...event.location } };
  }
  return { ...event };
}

export function abortReason(signal: AbortSignal): Error {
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

function replayClock(options: SessionRecorderOptions): SessionReplayClock {
  if (options.clock) return options.clock;
  if (!options.now && !options.sleep) return SYSTEM_REPLAY_CLOCK;
  return {
    now: options.now ?? Date.now,
    delay: async (ms, signal) => {
      if (signal.aborted) throw abortReason(signal);
      await (options.sleep ?? ((value) => abortableDelay(value, signal)))(ms);
      if (signal.aborted) throw abortReason(signal);
    },
  };
}

function validateMultiplier(multiplier: number): void {
  if (!Number.isFinite(multiplier) || multiplier <= 0 || multiplier > 100) {
    throw new SessionReplayValidationError(
      "multiplier must be between 0 and 100",
    );
  }
}

export class SessionRecorder {
  #events: BoundedHistory<RecordedEvent>;
  #droppedEvents = 0;
  #nextId = 1;
  #lastEventMs: number | null = null;
  #replayStatus: SessionSnapshot["replayStatus"] = "idle";
  #replayStartedAt: string | null = null;
  #replayCompletedAt: string | null = null;
  #replayCancelledAt: string | null = null;
  #lastError: string | null = null;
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
    this.#clock = replayClock(options);
    const maxEvents = options.maxEvents ?? DEFAULT_MAX_SESSION_EVENTS;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_SESSION_BYTES;
    if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0) {
      throw new Error("maxEvents must be a positive safe integer");
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 2) {
      throw new Error("maxBytes must be a safe integer of at least 2");
    }
    this.#events = new BoundedHistory(maxEvents, maxBytes - EMPTY_ARRAY_BYTES, 1, firstEvent);
  }

  get isReplaying(): boolean {
    return this.#activeReplay !== null;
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
    this.#events.clear();
    this.#droppedEvents = 0;
    this.#lastEventMs = null;
    this.#replayStatus = "idle";
    this.#replayStartedAt = null;
    this.#replayCompletedAt = null;
    this.#replayCancelledAt = null;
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
    return this.#cancelActiveReplay();
  }

  async #cancelActiveReplay(): Promise<SessionSnapshot> {
    const replay = this.#activeReplay;
    if (!replay) return this.snapshot();
    replay.controller.abort();
    await replay.completion;
    return this.snapshot();
  }

  #copyEvents(start = 0, end = this.#events.length): RecordedEvent[] {
    const events = new Array<RecordedEvent>(end - start);
    for (let i = start; i < end; i++) events[i - start] = cloneEvent(this.#events.at(i)!);
    return events;
  }

  snapshot(): SessionSnapshot {
    return {
      events: this.#copyEvents(),
      recording: !this.#closed,
      replaying: this.isReplaying,
      replayStatus: this.#replayStatus,
      replayStartedAt: this.#replayStartedAt,
      replayCompletedAt: this.#replayCompletedAt,
      replayCancelledAt: this.#replayCancelledAt,
      lastError: this.#lastError,
    };
  }

  summary(): SessionSummary {
    const events = this.#events;
    const oldest = events.at(0);
    const newest = events.at(events.length - 1);
    return {
      eventCount: events.length,
      retainedBytes: events.bytes + EMPTY_ARRAY_BYTES,
      limits: { maxEvents: events.capacity, maxBytes: events.maxBytes + EMPTY_ARRAY_BYTES },
      droppedEvents: this.#droppedEvents,
      oldestEventId: oldest?.id ?? null,
      newestEventId: newest?.id ?? null,
      oldestEventAt: oldest?.at ?? null,
      newestEventAt: newest?.at ?? null,
      recording: !this.#closed,
      replaying: this.isReplaying,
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
    // IDs are increasing, but rejected events can leave gaps.
    let end = this.#events.length;
    if (before !== undefined) {
      let low = 0;
      while (low < end) {
        const mid = Math.floor((low + end) / 2);
        if (this.#events.at(mid)!.id < before) low = mid + 1;
        else end = mid;
      }
    }
    const events = this.#copyEvents(Math.max(0, end - limit), end);
    const hasMore = end > limit;
    return {
      session: this.summary(),
      events,
      nextBefore: hasMore ? events[0]?.id ?? null : null,
      hasMore,
    };
  }

  export(): SessionExport {
    return { session: this.summary(), events: this.#copyEvents() };
  }

  /** Carry history across a transport failure without resuming replay. */
  copyHistory(): SessionRecorder {
    const recorder = new SessionRecorder({ clock: this.#clock });
    recorder.#events = this.#events.copy();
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
    if (this.#events.length === 0) {
      throw new SessionReplayValidationError(
        "session has no recorded events",
      );
    }
    validateMultiplier(multiplier);
    if (!handlers.setPosture) {
      for (let i = 0; i < this.#events.length; i++) {
        if (this.#events.at(i)!.kind === "posture") {
          throw new SessionReplayValidationError("posture replay is not supported for this device");
        }
      }
    }

    const replay: ActiveReplay = {
      controller: new AbortController(),
      completion: Promise.resolve().then(() => this.#executeReplay(replay, handlers, multiplier)),
    };
    this.#activeReplay = replay;
    this.#replayStatus = "running";
    this.#replayStartedAt = new Date(this.#clock.now()).toISOString();
    this.#replayCompletedAt = null;
    this.#replayCancelledAt = null;
    this.#lastError = null;
    return { snapshot: this.snapshot(), completion: replay.completion };
  }

  async #executeReplay(
    replay: ActiveReplay,
    handlers: ReplayHandlers,
    multiplier: number,
  ): Promise<SessionSnapshot> {
    let outcome: "completed" | "cancelled" | "error" = "completed";
    let targetMs = this.#clock.now();
    // Skip moves and releases whose down is missing from the retained history.
    const pressed = new Map<string, HeldGesture>();
    try {
      // Recording and clearing are blocked during replay. Copy only the data
      // handed to a handler, which can modify its arguments.
      const { signal } = replay.controller;
      for (let i = 0; i < this.#events.length; i++) {
        const event = this.#events.at(i)!;
        this.#assertReplayActive(replay);
        targetMs += event.delayMs / multiplier;
        await this.#clock.delay(Math.max(0, targetMs - this.#clock.now()), signal);
        this.#assertReplayActive(replay);
        if (event.kind === "gesture") {
          const gesture = { ...event.gesture };
          if (gesture.type === "touch" || (gesture.type === "key" && gesture.action !== undefined)) {
            const id = gesture.type === "touch"
              ? `touch:${gesture.pointerId ?? 0}`
              : `key:${gesture.keycode}`;
            if (gesture.action !== "down" && !pressed.has(id)) continue;
            // Marked before dispatch: a down interrupted mid-dispatch may
            // already be on the device.
            if (gesture.action !== "up") pressed.set(id, gesture);
            await handlers.dispatchGesture(gesture, signal);
            if (gesture.action === "up") pressed.delete(id);
          } else {
            await handlers.dispatchGesture(gesture, signal);
          }
        } else if (event.kind === "location") {
          await handlers.setLocation({ ...event.location }, signal);
        } else {
          await handlers.setPosture!(event.posture, signal);
        }
        this.#assertReplayActive(replay);
      }
    } catch (err) {
      if (
        replay.controller.signal.aborted ||
        this.#activeReplay !== replay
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
      if (this.#activeReplay === replay) {
        const finishedAt = new Date(this.#clock.now()).toISOString();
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
      this.#activeReplay !== replay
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
    if (this.#closed || this.isReplaying) return;
    const now = this.#clock.now();
    const delayMs =
      this.#lastEventMs !== null
        ? Math.max(0, now - this.#lastEventMs)
        : 0;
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
    this.#droppedEvents += this.#events.push(recorded, bytes);
    if (this.#events.at(this.#events.length - 1)?.id === recorded.id) this.#lastEventMs = now;
  }
}
