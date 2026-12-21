import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import {
  findAccessibilityNode, matchesSelector,
  type AccessibilityNode, type AccessibilitySelector, type AccessibilitySnapshot,
} from "./accessibility.ts";
import { ApiError } from "./api/api-error.ts";
import { CommandFailureError } from "./command-failure.ts";
import type { ControlInputHandle } from "./control-input-queue.ts";
import type { Gesture, Screen } from "./input.ts";
import type { DeviceContext } from "./server/types.ts";
import type {
  AgentActionRequest, AgentActionResult, AgentObservation, AgentWait, AgentWaitResult,
} from "./shared/api-contracts.ts";

const SNAPSHOT_LIFETIME_MS = 60_000;
const MAX_ELEMENTS = 200;
const POLL_MS = 100;

type Capture = AccessibilitySnapshot & Partial<Screen> & { windowId?: number };
type View = {
  revision: number;
  issued: number;
  capture: Capture;
  observation: AgentObservation;
  targets: Map<string, AccessibilityNode>;
};

function stale(): ApiError {
  return new ApiError(409, "conflict", "The screen changed. Read it again before you act.", {
    reason: "stale-snapshot",
  });
}

function sameScreen(a: Capture, b: Capture): boolean {
  return a.width === b.width && a.height === b.height && a.windowId === b.windowId &&
    isDeepStrictEqual(a.nodes, b.nodes);
}

// Android can retain the content frame and navigation background on a blank
// screen. Keep their IDs for selector matching, but require more for a change.
function hasScreenContent(capture: Capture): boolean {
  return capture.nodes.some((node) =>
    node.text.trim() || node.contentDescription.trim() || node.clickable ||
    node.focused || node.checked !== undefined || node.selected,
  );
}

function matchesResult(capture: Capture, previous?: Capture, selector?: AgentWait["waitFor"]): boolean {
  if (selector) return capture.nodes.some((node) => matchesSelector(node, selector));
  return !!previous && hasScreenContent(capture) && !sameScreen(capture, previous);
}

function stableResult(before: Capture, first: Capture, next: Capture, selector?: AgentWait["waitFor"]): boolean {
  if (first.windowId !== next.windowId || first.width !== next.width || first.height !== next.height ||
      first.nodes[0]?.packageName !== next.nodes[0]?.packageName) return false;
  if (!selector && sameScreen(first, next)) return true;
  return next.nodes.some((node, index) => {
    const prior = first.nodes[index];
    if (!prior) return false;
    if (selector) {
      return matchesSelector(node, selector) && matchesSelector(prior, selector) &&
        node.resourceId === prior.resourceId && node.className === prior.className &&
        node.packageName === prior.packageName && isDeepStrictEqual(node.bounds, prior.bounds);
    }
    return isDeepStrictEqual(node, prior) && !isDeepStrictEqual(node, before.nodes[index]);
  });
}

/** The caller sees short references. Only this device session retains the coordinates. */
function compact(context: DeviceContext, capture: Capture): View {
  const targets = new Map<string, AccessibilityNode>();
  const elements: AgentObservation["elements"] = [];
  const shorten = (text: string) => {
    if (text.length <= 160) return text;
    return text.slice(0, 159).replace(/[\uD800-\uDBFF]$/, "") + "…";
  };
  const packageName = shorten(capture.nodes[0]?.packageName ?? "");
  let truncated = packageName !== capture.nodes[0]?.packageName;
  for (const node of capture.nodes) {
    const name = node.text.trim() || node.contentDescription.trim();
    if (!name && !node.resourceId && !node.clickable && !node.focused && node.checked === undefined) continue;
    if (elements.length === MAX_ELEMENTS) {
      truncated = true;
      break;
    }
    const ref = `@${elements.length + 1}`;
    targets.set(ref, node);
    const role = node.className.slice(node.className.lastIndexOf(".") + 1) || "View";
    elements.push({
      ref,
      name: shorten(name),
      role: shorten(role),
      ...([name, role, node.resourceId].some((value) => value.length > 160) && { shortened: true }),
      ...(node.resourceId && { resourceId: shorten(node.resourceId) }),
      ...(node.clickable && { clickable: true }),
      ...(!node.enabled && { disabled: true }),
      ...(node.checked !== undefined && { checked: node.checked }),
      ...(node.focused && { focused: true }),
      ...(node.selected && { selected: true }),
    });
  }
  return {
    revision: context.screenRevision,
    issued: performance.now(),
    capture,
    targets,
    observation: {
      ok: true, serial: context.serial, generation: context.generation,
      snapshot: crypto.randomUUID(), capturedAt: capture.capturedAt,
      source: capture.width === undefined ? "uiautomator" : "observer",
      packageName, truncated, elements,
    },
  };
}

function tap(view: View, node: AccessibilityNode | undefined, screen: Screen, natural?: Screen | null): Gesture {
  if (!node) throw new ApiError(400, "invalid_request", "Unknown element reference");
  if (!node.enabled) {
    throw new ApiError(409, "conflict", "The element is disabled", { reason: "element-disabled" });
  }
  const { capture } = view;
  let { width, height } = capture;
  if (natural === null || (natural && (!natural.width || !natural.height))) {
    throw new ApiError(503, "service_unavailable", "Android did not report the display size", {
      reason: "screen-size-unavailable",
    });
  }
  // A window can be smaller than the display. ADB returns the dimensions
  // at rotation zero, so orient them like the current video.
  if (natural) {
    const rotated = (natural.width > natural.height) !== (screen.width > screen.height);
    width = rotated ? natural.height : natural.width;
    height = rotated ? natural.width : natural.height;
  }
  // Captures from custom providers may only include the accessibility tree.
  if (!width || !height) {
    width = screen.width;
    height = screen.height;
    for (const entry of capture.nodes) {
      width = Math.max(width, entry.bounds.right);
      height = Math.max(height, entry.bounds.bottom);
    }
  }
  const left = Math.max(0, node.bounds.left);
  const top = Math.max(0, node.bounds.top);
  const right = Math.min(width, node.bounds.right);
  const bottom = Math.min(height, node.bounds.bottom);
  const scale = width / screen.width;
  if (Math.abs(height / scale - screen.height) > 16 ||
      left >= right || top >= bottom) {
    throw new ApiError(409, "conflict", "The screen and the video dimensions disagree", {
      reason: "screen-size-changed",
    });
  }
  return {
    type: "tap",
    x: Math.min((left + right) / 2 / width, (screen.width - 1) / screen.width),
    y: Math.min((top + bottom) / 2 / height, (screen.height - 1) / screen.height),
  };
}

/** A waiter can leave without cancelling another caller's shared Android read. */
async function interruptible<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export class AgentSession {
  #view?: View;
  #acting = false;

  constructor(
    private readonly context: DeviceContext,
    private readonly read: (afterPending: boolean, waiter: AbortSignal) => Promise<Capture>,
    private readonly dispatch: (gesture: Gesture, record: boolean, source: string) => ControlInputHandle,
    private readonly nativeSize?: (signal: AbortSignal) => Promise<Screen | null>,
  ) {}

  async observe(signal: AbortSignal): Promise<AgentObservation> {
    const view = await this.#initialRead(signal);
    return view.observation;
  }

  /** The original selector endpoint uses the same fresh read and display scale. */
  async tapSelector(selector: AccessibilitySelector, record: boolean, signal: AbortSignal) {
    this.#assertIdle();
    this.#acting = true;
    try {
      const [view, size] = await Promise.all([this.#initialRead(signal, true), this.#tapSize(signal)]);
      if (signal.aborted || view.revision !== this.context.screenRevision) throw stale();
      const node = findAccessibilityNode(view.capture.nodes, selector);
      const gesture = tap(view, node, this.context.screen, size);
      this.#assertInputIdle();
      this.#view = undefined;
      const { status } = await this.dispatch(gesture, record, "accessibility:tap").completion;
      return { ok: true, status, node, capturedAt: view.capture.capturedAt };
    } finally {
      this.#acting = false;
    }
  }

  async wait(request: AgentWait, signal: AbortSignal): Promise<AgentWaitResult> {
    const start = performance.now();
    const result = await this.#verify(request, signal, this.context.screenRevision);
    return {
      ok: true, elapsedMs: Math.round(performance.now() - start),
      verification: result.verification === "matched" ? "matched" : "timeout",
      observation: result.observation,
    };
  }

  async act(request: AgentActionRequest, signal: AbortSignal): Promise<AgentActionResult> {
    const start = performance.now();
    const before = this.#view;
    if (!before || before.observation.snapshot !== request.snapshot ||
        before.revision !== this.context.screenRevision ||
        start - before.issued >= SNAPSHOT_LIFETIME_MS) throw stale();
    this.#assertIdle();
    const { action } = request;
    this.#acting = true;
    try {
      const check = AbortSignal.any([signal, this.context.signal]);
      // Do not trust a cached tree or a read that started before this action.
      const [fresh, size] = await Promise.all([
        this.#initialRead(signal, true),
        action.type === "tap" ? this.#tapSize(signal) : undefined,
      ]);
      if (fresh.observation.snapshot !== request.snapshot || check.aborted ||
          before.revision !== this.context.screenRevision) throw stale();
      const expected = request.waitFor;
      if (expected && fresh.capture.nodes.some((node) => matchesSelector(node, expected))) {
        throw new ApiError(409, "conflict", "The expected result is already visible. No input was sent.", {
          reason: "already-matched",
        });
      }
      this.#assertInputIdle();
      const gesture = action.type === "tap"
        ? tap(fresh, fresh.targets.get(action.ref), this.context.screen, size)
        : action;
      // No await between the last check and admission. Consuming the reference
      // here also covers a partial write or a lost response.
      this.#view = undefined;
      const accepted = this.dispatch(gesture, request.record ?? false, "agent");
      const revision = this.context.screenRevision;
      await accepted.completion;
      const result = await this.#verify(request, signal, revision, before.capture)
        .catch(() => ({
          verification: check.aborted || revision !== this.context.screenRevision
            ? "interrupted" as const : "unavailable" as const,
          observation: null,
        }));
      return {
        ok: true, dispatched: true, elapsedMs: Math.round(performance.now() - start), ...result,
      };
    } finally {
      this.#acting = false;
    }
  }

  #tapSize(signal: AbortSignal) {
    // Preserve the capture error when the device cannot answer either
    // query. A failed size query alone still prevents the tap.
    return this.nativeSize?.(AbortSignal.any([signal, this.context.signal])).catch(() => null);
  }

  async #initialRead(signal: AbortSignal, afterPending = false): Promise<View> {
    const deadline = AbortSignal.timeout(15_000);
    try {
      return await this.#capture(AbortSignal.any([signal, this.context.signal, deadline]), afterPending);
    } catch (error) {
      this.context.assertUsable();
      if (deadline.aborted) {
        throw new ApiError(504, "downstream_timeout", "The screen read timed out", { reason: "screen-timeout" });
      }
      if (signal.aborted) throw new ApiError(409, "conflict", "The screen read stopped", { reason: "read-cancelled" });
      throw error;
    }
  }

  #assertIdle(): void {
    if (this.#acting) {
      throw new ApiError(409, "conflict", "An agent action is in progress", { reason: "agent-busy" });
    }
    this.#assertInputIdle();
  }

  #assertInputIdle(): void {
    const input = this.context.inputQueue.snapshot();
    if (input.depth || input.reservedReleases || this.context.recorder.isReplaying) {
      throw new ApiError(409, "conflict", "Device input is in progress", { reason: "input-busy" });
    }
  }

  async #capture(signal: AbortSignal, afterPending = false): Promise<View> {
    signal.throwIfAborted();
    const revision = this.context.screenRevision;
    const capture = await interruptible(this.read(afterPending, signal), signal);
    signal.throwIfAborted();
    if (revision !== this.context.screenRevision) throw stale();
    if (!capture.nodes.length) {
      this.#view = undefined;
      throw new CommandFailureError("adb-device-unavailable", "No active Android screen is available");
    }
    const current = this.#view;
    if (current && current.revision === revision &&
        performance.now() - current.issued < SNAPSHOT_LIFETIME_MS &&
        sameScreen(capture, current.capture)) {
      return this.#view = {
        ...current, capture,
        observation: { ...current.observation, capturedAt: capture.capturedAt },
      };
    }
    return this.#view = compact(this.context, capture);
  }

  async #pollScreen(signal: AbortSignal, afterPending: boolean): Promise<View | undefined> {
    try {
      return await this.#capture(signal, afterPending);
    } catch (error) {
      // The active window can disappear briefly during navigation.
      if (error instanceof CommandFailureError && error.code === "adb-device-unavailable") return;
      throw error;
    }
  }

  async #verify(
    { waitFor, timeoutMs = 5_000 }: Partial<AgentWait>,
    requestSignal: AbortSignal,
    revision: number,
    previous?: Capture,
  ): Promise<Pick<AgentActionResult, "verification" | "observation">> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([requestSignal, this.context.signal, deadline]);
    let observation: AgentObservation | null = null;
    let candidate: Capture | undefined;
    let afterPending = previous !== undefined;
    try {
      while (true) {
        if (revision !== this.context.screenRevision) throw stale();
        const next = await this.#pollScreen(signal, afterPending);
        if (revision !== this.context.screenRevision) throw stale();
        afterPending = false;
        if (next) observation = next.observation;
        if (!next || !matchesResult(next.capture, previous, waitFor)) {
          candidate = undefined;
        } else if (!previous || next.observation.source !== "observer" ||
                   (candidate && stableResult(previous, candidate, next.capture, waitFor))) {
          return { verification: waitFor ? "matched" : "changed", observation };
        } else {
          // Observer actions need two consecutive reads of the same result.
          candidate = next.capture;
        }
        await sleep(POLL_MS, undefined, { signal });
      }
    } catch (error) {
      this.context.assertUsable();
      if (requestSignal.aborted || revision !== this.context.screenRevision) {
        throw stale();
      }
      if (!deadline.aborted) throw error;
      return { verification: "timeout", observation };
    }
  }
}
