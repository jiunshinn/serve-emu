import { runAgentFlow } from "../src/agent-run.ts";
import { portableStep } from "../src/shared/agent-flow.ts";
import { describe, expect, test } from "bun:test";
import { parseAccessibilityXml } from "../src/accessibility.ts";
import { CommandFailureError } from "../src/command-failure.ts";
import { ControlInputQueue, SocketControlWriter } from "../src/control-input-queue.ts";
import {
  parseApiResponse, type AccessibilityNode, type AccessibilitySnapshot,
  type AgentObservation,
} from "../src/shared/api-contracts.ts";
import { deferred } from "./helpers/deferred.ts";
import {
  createHarness, fakeScrcpy, json, jsonInit, response, waitFor, type Harness,
} from "./helpers/server-harness.ts";

const baseNode: AccessibilityNode = {
  id: "0", text: "Continue", className: "android.widget.TextView", resourceId: "app:id/next",
  packageName: "app", contentDescription: "", enabled: true, clickable: false,
  bounds: { left: 100, top: 400, right: 300, bottom: 460 },
};

function screen(text = "Continue", extra: Partial<AccessibilityNode> = {}): AccessibilitySnapshot {
  return {
    ok: true, capturedAt: new Date().toISOString(), nodes: [{ ...baseNode, text, ...extra }],
  };
}

async function observe(h: Harness, prefix = ""): Promise<AgentObservation> {
  const result = await json(h, prefix + "/api/agent/observe");
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  const parsed = parseApiResponse("/api/agent/observe", "GET", result.body);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed;
}

const tap = (snapshot: string) => ({ snapshot, action: { type: "tap", ref: "@1" } });
const act = (h: Harness, request: unknown, prefix = "", signal?: AbortSignal) =>
  json(h, prefix + "/api/agent/act", jsonInit(request, { signal }));
const wait = (h: Harness, request: unknown) =>
  json(h, "/api/agent/wait", jsonInit(request));

describe("agent observations", () => {
  test("keeps named children, hides layout-only nodes and bounds, and marks disabled controls", async () => {
    const nodes = [
      { ...baseNode, text: "", resourceId: "", className: "Layout", id: "wrapper" },
      baseNode,
      { ...baseNode, id: "1", text: "", contentDescription: "Subscribe", clickable: true,
        enabled: false, checked: false, selected: true, focused: true },
    ];
    const h = await createHarness({}, { loadAccessibility: async () => ({ ...screen(), nodes }) });
    const first = await observe(h);
    expect(first).toMatchObject({ packageName: "app", generation: 0, source: "uiautomator", truncated: false });
    expect(first.elements).toEqual([
      { ref: "@1", name: "Continue", role: "TextView", resourceId: "app:id/next" },
      { ref: "@2", name: "Subscribe", role: "TextView", resourceId: "app:id/next",
        disabled: true, clickable: true, checked: false, selected: true, focused: true },
    ]);
    expect((await observe(h)).snapshot).toBe(first.snapshot);
    expect((await act(h, { snapshot: first.snapshot, action: { type: "tap", ref: "@2" } })).status).toBe(409);
    expect((await act(h, { snapshot: first.snapshot, action: { type: "tap", ref: "@3" } })).status).toBe(400);
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  });

  test("bounds the compact list and marks omitted text without splitting a character", async () => {
    const nodes = Array.from({ length: 202 }, (_, index) => ({
      ...baseNode, id: String(index), text: "x".repeat(158) + "🙂🙂",
    }));
    const h = await createHarness({}, { loadAccessibility: async () => ({ ...screen(), nodes }) });
    const view = await observe(h);
    expect(view.elements).toHaveLength(200);
    expect(view.elements[0]!.name).toBe("x".repeat(158) + "…");
    expect(view.truncated).toBe(true);
  });

  test("refreshes even inside the legacy cache lifetime and coalesces only concurrent reads", async () => {
    const pending = deferred<AccessibilitySnapshot>();
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ++reads === 1 ? screen("Old") : pending.promise });
    expect((await json(h, "/api/accessibility")).body.nodes[0].text).toBe("Old");
    const a = observe(h);
    const b = observe(h);
    await waitFor(() => reads === 2);
    pending.resolve(screen("New"));
    const [first, second] = await Promise.all([a, b]);
    expect(first.elements[0]!.name).toBe("New");
    expect(second.snapshot).toBe(first.snapshot);
    expect(reads).toBe(2);
  });

  test("masks password labels and captures switch state in XML", () => {
    const nodes = parseAccessibilityXml(
      '<node text="private" content-desc="secret" password="true" bounds="[0,0][9,9]" />' +
      '<node text="Wi-Fi" checkable="true" checked="false" focused="true" selected="true" bounds="[0,0][9,9]" />',
    );
    expect(nodes[0]).toMatchObject({ text: "", contentDescription: "" });
    expect(nodes[1]).toMatchObject({ checked: false, focused: true, selected: true });
  });
});

describe("guarded agent actions", () => {
  test("an existing result cannot pass a new step without an effect", async () => {
    const h = await createHarness({}, { loadAccessibility: async () => screen() });
    const view = await observe(h);
    const check = { waitFor: { text: "Continue" } };
    expect((await act(h, { ...tap(view.snapshot), ...check })).body.error.reason).toBe("already-matched");
    expect((await wait(h, check)).body.verification).toBe("matched");
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  });

  test("a stalled socket retires the session without sending the uncertain input again", async () => {
    const first = fakeScrcpy("A");
    const next = fakeScrcpy("A");
    let writes = 0;
    first.fakeControlSocket.write = () => { writes++; return false; };
    first.controlSocket.destroy = (error) => {
      first.fakeControlSocket.emit("error", error);
      return first.controlSocket;
    };
    let opens = 0;
    const h = await createHarness({ sessions: [first] }, {
      openScrcpy: async () => ++opens === 1 ? first : next,
      waitForDeviceRetry: async () => {},
      loadAccessibility: async () => screen(),
      createInputQueue: (session) => new ControlInputQueue({
        writer: new SocketControlWriter(session.controlSocket, 25),
      }),
    });
    const before = await observe(h);
    const result = await act(h, tap(before.snapshot));
    expect(result.status).toBe(503);
    expect(result.body.error.message).toContain("delivery is uncertain");
    await waitFor(() => h.started.session === next);
    expect(writes).toBe(1);
    expect(first.closeCalls).toBe(1);
    expect((await act(h, tap(before.snapshot))).status).toBe(409);
    expect(next.fakeControlSocket.writes).toHaveLength(0);
  });

  test("sends one tap, verifies a new screen, and consumes the old snapshot", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ++reads <= 2 ? screen() : screen("Welcome") });
    const before = await observe(h);
    const body = { ...tap(before.snapshot), waitFor: { text: "Welcome" } };
    const result = await act(h, body);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(parseApiResponse("/api/agent/act", "POST", result.body)).toMatchObject({
      dispatched: true, verification: "matched", observation: { elements: [{ name: "Welcome" }] },
    });
    expect(result.body.observation.snapshot).not.toBe(before.snapshot);
    expect(reads).toBe(3);
    const packets = h.session.fakeControlSocket.writes;
    expect(packets.map((p) => [p[0], p[1], p.readInt32BE(10), p.readInt32BE(14)]))
      .toEqual([[2, 0, 200, 430], [2, 1, 200, 430]]);
    expect((await act(h, body)).body.error.reason).toBe("stale-snapshot");
    expect(packets).toHaveLength(2);
    expect((await json(h, "/api/session/export")).body.events).toHaveLength(0);
  });

  test("uses native dimensions in a downscaled stream and waits for stable labels", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(++reads <= 2 ? "Continue" : reads === 3 ? "Loading" : "Done"),
      width: 1440, height: 2560, windowId: 4,
    }) });
    const before = await observe(h);
    const result = await act(h, { ...tap(before.snapshot), record: true });
    expect(result.body.verification).toBe("changed");
    expect(result.body.observation.elements[0].name).toBe("Done");
    expect(reads).toBe(5);
    const down = h.session.fakeControlSocket.writes[0]!;
    expect([down.readInt32BE(10), down.readInt32BE(14)]).toEqual([100, 215]);
    expect((await json(h, "/api/session/export")).body.events).toMatchObject([{ source: "agent" }]);
  });

  test.each(["label", "package", "bounds", "state", "window"])("rejects a reused ID after a %s change", async (change) => {
    let fresh = false;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(fresh && change === "label" ? "Delete" : "Continue", {
        ...(fresh && change === "package" && { packageName: "different" }),
        ...(fresh && change === "bounds" && { bounds: { ...baseNode.bounds, top: 401 } }),
        ...(fresh && change === "state" && { checked: true }),
      }),
      windowId: fresh && change === "window" ? 9 : 1,
    }) });
    const before = await observe(h);
    fresh = true;
    expect((await act(h, tap(before.snapshot))).body.error.reason).toBe("stale-snapshot");
    expect(h.session.fakeControlSocket.writes).toEqual([]);
  });

  test("uses one generation and one device per reference", async () => {
    const sessions: ReturnType<typeof fakeScrcpy>[] = [];
    const h = await createHarness({ serials: ["A", "B"] }, {
      openScrcpy: async (serial) => {
        const opened = fakeScrcpy(serial);
        sessions.push(opened);
        return opened;
      },
      loadAccessibility: async () => screen(),
    });
    const a = await observe(h);
    const b = await observe(h, "/d/B");
    expect(b.serial).toBe("B");
    expect((await act(h, tap(a.snapshot), "/d/B")).status).toBe(409);
    expect((await json(h, "/api/stream-quality", jsonInit({ maxSize: 800 }))).status).toBe(200);
    expect((await act(h, tap(a.snapshot))).status).toBe(409);
    expect(sessions.every((s) => !s.fakeControlSocket.writes.length)).toBe(true);
  });

  test("bounds a verification timeout and never retries a completed input", async () => {
    const pending = deferred<AccessibilitySnapshot>();
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ++reads > 2 ? pending.promise : screen() });
    const body = { ...tap((await observe(h)).snapshot), waitFor: { text: "Missing" }, timeoutMs: 25 };
    try {
      const result = await act(h, body);
      expect(result.body).toMatchObject({ dispatched: true, verification: "timeout", observation: null });
      expect((await act(h, body)).status).toBe(409);
      expect(h.session.fakeControlSocket.writes).toHaveLength(2);
    } finally {
      pending.resolve(screen());
    }
  });

  test("reports a post-dispatch capture failure without exposing device output", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => {
      if (++reads <= 2) return screen();
      throw new CommandFailureError("adb-failed", "Capture failed", "private device text");
    } });
    const result = await act(h, tap((await observe(h)).snapshot));
    expect(result.body).toMatchObject({ dispatched: true, verification: "unavailable", observation: null });
    expect(JSON.stringify(result.body)).not.toContain("private");
    expect(h.session.fakeControlSocket.writes).toHaveLength(2);
  });

  test("rejects a competing action during the fresh check", async () => {
    const pending = deferred<AccessibilitySnapshot>();
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () =>
      ++reads === 2 ? pending.promise : screen(reads > 2 ? "New" : "Continue") });
    const body = tap((await observe(h)).snapshot);
    const first = act(h, body);
    await waitFor(() => reads === 2);
    try {
      expect((await act(h, body)).body.error.reason).toBe("agent-busy");
    } finally {
      pending.resolve(screen());
    }
    expect((await first).body.verification).toBe("changed");
    expect(h.session.fakeControlSocket.writes).toHaveLength(2);
  });
});

describe("legacy selector safety", () => {
  const selector = { selector: { text: "Continue" } };

  test.each(["portrait", "landscape"])("scales a cropped XML window in %s", async (orientation) => {
    const session = fakeScrcpy("A", { meta: orientation === "portrait"
      ? { width: 540, height: 960 } : { width: 960, height: 540 } });
    const h = await createHarness({ sessions: [session] }, {
      loadAccessibility: async () => screen(),
      nativeSize: async () => ({ width: 1080, height: 1920 }),
    });
    expect((await json(h, "/api/accessibility/tap", jsonInit(selector))).status).toBe(200);
    const down = session.fakeControlSocket.writes[0]!;
    expect([down.readInt32BE(10), down.readInt32BE(14)]).toEqual([100, 215]);
  });

  test("missing display dimensions stop a tap on an ambiguous cropped screen", async () => {
    const h = await createHarness({}, {
      loadAccessibility: async () => screen(),
      nativeSize: async () => null,
    });
    const view = await observe(h);
    expect((await act(h, tap(view.snapshot))).body.error.reason).toBe("screen-size-unavailable");
    expect(h.session.fakeControlSocket.writes).toEqual([]);
  });

  test("uses fresh bounds and the native display size for a cropped window", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(++reads === 1 ? "Previous" : "Continue"), width: 1440, height: 2560,
    }) });
    await json(h, "/api/accessibility");
    const result = await json(h, "/api/accessibility/tap", jsonInit(selector));
    expect(result.status).toBe(200);
    const down = h.session.fakeControlSocket.writes[0]!;
    expect([down.readInt32BE(10), down.readInt32BE(14)]).toEqual([100, 215]);
    expect((await json(h, "/api/session/export")).body.events[0].source).toBe("accessibility:tap");
  });

  test.each(["input", "cancel"])("rejects a stale selector after %s during a read", async (kind) => {
    const gate = deferred<AccessibilitySnapshot>();
    const controller = new AbortController();
    let started = false;
    const h = await createHarness({}, { loadAccessibility: async () => { started = true; return gate.promise; } });
    const result = json(h, "/api/accessibility/tap", jsonInit(selector, { signal: controller.signal }));
    await waitFor(() => started);
    if (kind === "input") await json(h, "/api/key", jsonInit({ key: "home" }));
    else controller.abort();
    gate.resolve(screen());
    expect((await result).status).toBe(409);
    expect(h.session.fakeControlSocket.writes.filter((p) => p[0] === 2)).toHaveLength(0);
  });
});

describe("agent waits and invalidation", () => {
  test("waits for any matching state and sends no gesture", async () => {
    let count = 0;
    const h = await createHarness({}, { loadAccessibility: async () =>
      screen("Wi-Fi", { checked: ++count === 2 }) });
    const result = await wait(h, { waitFor: { textContains: "Wi", checked: true } });
    expect(parseApiResponse("/api/agent/wait", "POST", result.body)).toMatchObject({
      verification: "matched", observation: { elements: [{ checked: true }] },
    });
    expect(h.session.fakeControlSocket.writes).toEqual([]);
    expect((await wait(h, { waitFor: { text: "Other" }, timeoutMs: 10 })).body)
      .toMatchObject({ verification: "timeout", observation: { elements: [{ name: "Wi-Fi" }] } });
  });

  test("one waiter can time out while another shares the capture", async () => {
    let count = 0;
    const gate = deferred<AccessibilitySnapshot>();
    const h = await createHarness({}, { loadAccessibility: async () => {
      count++;
      return gate.promise;
    } });
    const a = wait(h, { waitFor: { text: "Continue" }, timeoutMs: 20 });
    const b = observe(h);
    try {
      expect((await a).body).toMatchObject({ verification: "timeout", observation: null });
    } finally {
      gate.resolve(screen());
    }
    expect((await b).elements[0]!.name).toBe("Continue");
    expect(count).toBe(1);
  });

  test("an input during a capture invalidates it before the next reader starts", async () => {
    const gate = deferred<AccessibilitySnapshot>();
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ++reads === 1 ? gate.promise : screen("Next") });
    const old = json(h, "/api/agent/observe");
    await waitFor(() => reads === 1);
    await json(h, "/api/key", jsonInit({ key: "back" }));
    const fresh = observe(h);
    const beforeRelease = reads;
    gate.resolve(screen());
    expect((await old).status).toBe(409);
    expect((await fresh).elements[0]!.name).toBe("Next");
    expect([beforeRelease, reads]).toEqual([1, 2]);
  });

  test("a cancelled preflight never sends input or starts a queued read", async () => {
    let reads = 0;
    const gate = deferred<AccessibilitySnapshot>();
    const h = await createHarness({}, { loadAccessibility: async () =>
      ++reads === 2 ? gate.promise : screen() });
    const view = await observe(h);
    const pending = observe(h);
    await waitFor(() => reads === 2);
    const controller = new AbortController();
    const action = act(h, tap(view.snapshot), "", controller.signal);
    await Bun.sleep(1);
    controller.abort();
    try {
      expect((await action).status).toBe(409);
    } finally {
      gate.resolve(screen());
    }
    await pending;
    expect(reads).toBe(2);
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  });

  test("a client input interrupts verification after a successful dispatch", async () => {
    let reads = 0;
    const pending = deferred<AccessibilitySnapshot>();
    const h = await createHarness({}, { loadAccessibility: async () =>
      ++reads === 3 ? pending.promise : screen() });
    const action = act(h, tap((await observe(h)).snapshot));
    await waitFor(() => reads === 3);
    await json(h, "/api/key", jsonInit({ key: "back" }));
    pending.resolve(screen("Done"));
    expect((await action).body).toMatchObject({
      dispatched: true, verification: "interrupted", observation: null,
    });
    expect(h.session.fakeControlSocket.writes).toHaveLength(4);
  });

  test("rejects input from the previous screen after a WebSocket gesture", async () => {
    const h = await createHarness({}, { loadAccessibility: async () => screen() });
    const view = await observe(h);
    const ws = await h.openWebSocket();
    h.handlers.websocket.message(ws, JSON.stringify({ type: "home" }));
    await waitFor(() => h.session.fakeControlSocket.writes.some((packet) => packet[0] === 0));
    expect((await act(h, tap(view.snapshot))).body.error.reason).toBe("stale-snapshot");
    expect(h.session.fakeControlSocket.writes.filter((p) => p[0] === 2)).toHaveLength(0);
  });

  test("rejects invalid requests before capture or input", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => { reads++; return screen(); } });
    for (const body of [
      {}, { waitFor: null }, { waitFor: {} }, { waitFor: { id: "0" } },
      { waitFor: { text: "Hi", index: 1 } }, { waitFor: { text: "Hi", unexpected: true } },
      { waitFor: { checked: "yes" } }, { waitFor: { text: "Hi" }, timeoutMs: 15_001 },
      { waitFor: { text: "Hi" }, timeoutMs: 0 }, { waitFor: { text: "Hi" }, timeoutMs: 60.5 },
    ]) expect((await wait(h, body)).status).toBe(400);
    for (const action of [
      { type: "tap", x: 0, y: 0 }, { type: "tap", ref: "@0" }, { type: "key", keycode: 12 },
      { type: "text", text: "🙂".repeat(76) }, { type: "text", text: "" },
      { type: "swipe", x1: 2, x2: 0, y1: 0, y2: 0 }, { type: "home", typo: true },
    ]) expect((await act(h, { snapshot: "invalid", action })).status).toBe(400);
    expect((await act(h, { ...tap("invalid"), record: "false" })).status).toBe(400);
    expect(reads).toBe(0);
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  });
});

describe("agent target and verification boundaries", () => {
  test("an unnamed resource ID still makes a portable tap ambiguous", async () => {
    const nodes = [baseNode, { ...baseNode, id: "1", text: "" }];
    const h = await createHarness({}, { loadAccessibility: async () => ({ ...screen(), nodes }) });
    const flow = { version: 1, steps: [{ packageName: "app", action: { type: "tap", resourceId: baseNode.resourceId }, timeoutMs: 20 }] };
    await expect(runAgentFlow(flow, {
      url: "http://localhost", fetcher: (url, init) => response(h.request(new URL(url).pathname, init)),
    })).rejects.toThrow("Several elements");
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  });

  test("a shortened description blocks only its own portable tap", async () => {
    const nodes = [baseNode, { ...baseNode, id: "1", text: "x".repeat(200) }];
    const h = await createHarness({}, { loadAccessibility: async () => ({ ...screen(), nodes }) });
    const view = await observe(h);
    expect(portableStep(view, { type: "tap", ref: "@1" }).action).toMatchObject({ name: "Continue" });
    expect(() => portableStep(view, { type: "tap", ref: "@2" })).toThrow("shortened");
  });

  test.each([true, false])("empty XML cannot verify a change, with recovery %s", async (recover) => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () =>
      ++reads <= 2 ? screen() : recover && reads > 3 ? screen("Done") : { ...screen(), nodes: [] } });
    const result = await act(h, { ...tap((await observe(h)).snapshot), timeoutMs: recover ? 1000 : 30 });
    expect(result.body.verification).toBe(recover ? "changed" : "timeout");
    if (recover) expect(result.body.observation.elements[0].name).toBe("Done");
    else expect(result.body.observation).toBeNull();
  });

  test.each([true, false])("observer ignores an unrelated timer during verification, selector %s", async (explicit) => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(), width: 720, height: 1280,
      nodes: [screen(++reads <= 2 ? "Continue" : "Done").nodes[0]!, { ...baseNode, id: "1", text: String(Math.max(2, reads)) }],
    }) });
    const result = await act(h, { ...tap((await observe(h)).snapshot), timeoutMs: 550, ...(explicit && { waitFor: {text: "Done"} }) });
    expect(result.body.verification).toBe(explicit ? "matched" : "changed");
  });

  test("clips XML to the visible portion and rejects an invisible target", async () => {
    const nodes = parseAccessibilityXml('<node text="Visible" enabled="true" bounds="[-40,1200][160,1400]" /><node text="Off" enabled="true" bounds="[0,1280][100,1400]" />');
    const h = await createHarness({}, { loadAccessibility: async () => ({ ...screen(), nodes }), nativeSize: async () => ({width: 720, height: 1280}) });
    const call = (text: string) => json(h, "/api/accessibility/tap", jsonInit({ selector: { text } }));
    expect((await call("Off")).status).toBe(409);
    expect((await call("Visible")).status).toBe(200);
    const packet = h.session.fakeControlSocket.writes[0]!;
    expect([packet.readInt32BE(10), packet.readInt32BE(14)]).toEqual([80, 1240]);
  });

  test("a legacy reader can reuse a fresh agent capture", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => screen(String(++reads)) });
    await observe(h);
    expect((await json(h, "/api/accessibility")).body.nodes[0].text).toBe("1");
    expect((await observe(h)).elements[0]!.name).toBe("2");
  });
});

test.each(["act", "wait"])("a session change during %s preserves the conflict reason", async (method) => {
  const gate = deferred<AccessibilitySnapshot>();
  let reads = 0;
  const h = await createHarness({ serials: ["A", "B"] }, {
    loadAccessibility: async () => ++reads === 1 ? screen() : gate.promise,
  });
  const view = await observe(h);
  const result = method === "act" ? act(h, tap(view.snapshot)) : wait(h, { waitFor: { text: "Done" } });
  await waitFor(() => reads === 2);
  const switching = json(h, "/api/devices/select", jsonInit({ serial: "B" }));
  try {
    await waitFor(() => h.started.deviceSerial === "B");
    expect((await result).body.error.reason).toBe("session_changed");
    expect(h.session.fakeControlSocket.writes).toHaveLength(0);
  } finally {
    gate.resolve(screen());
    await switching;
  }
});

describe("blank Android windows", () => {
  const frame = {
    ...baseNode, text: "", className: "android.widget.FrameLayout", resourceId: "android:id/content",
  };
  const background = {
    ...frame, id: "1", className: "android.view.View", resourceId: "android:id/navigationBarBackground",
  };

  test.each([true, false])("layout-only nodes cannot verify a change (observer %s)", async (observer) => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(), ...(observer && { width: 720, height: 1280 }),
      nodes: ++reads <= 2 ? [baseNode] : [frame, background],
    }) });
    const result = await act(h, { ...tap((await observe(h)).snapshot), timeoutMs: 280 });
    expect(result.body.verification).toBe("timeout");
    expect(h.session.fakeControlSocket.writes).toHaveLength(2);
  });

  test("waits through a blank window until content appears", async () => {
    let reads = 0;
    const h = await createHarness({}, { loadAccessibility: async () => ({
      ...screen(), nodes: ++reads <= 2 ? [baseNode] : reads === 3 ? [frame] : [{ ...baseNode, text: "Loaded" }],
    }) });
    const result = await act(h, tap((await observe(h)).snapshot));
    expect(result.body.verification).toBe("changed");
    expect(result.body.observation.elements[0].name).toBe("Loaded");
  });
});
