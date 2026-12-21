import { describe, expect, test } from "bun:test";
import { actionRequest, parseAgentFlow } from "../src/agent-input.ts";
import { runAgentFlow } from "../src/agent-run.ts";
import { runCli } from "../src/cli.ts";
import { portableStep, resolveStep } from "../src/shared/agent-flow.ts";
import type { AgentObservation } from "../src/shared/api-contracts.ts";
import { createHarness, response } from "./helpers/server-harness.ts";

const observation: AgentObservation = {
  ok: true, serial: "A", generation: 1, snapshot: "opaque", capturedAt: "2026-01-01",
  packageName: "example", source: "observer", truncated: false,
  elements: [{ ref: "@7", name: "Continue", role: "Button", resourceId: "app:id/go" }],
};
const step = portableStep(observation, { type: "tap", ref: "@7" }, { text: "Details" });
const flow = { version: 1, steps: [step] };
const url = "http://127.0.0.1:33040";

test("portable taps find a fresh reference and never persist a screen ID or coordinates", () => {
  expect(step).toEqual({
    packageName: "example",
    action: { type: "tap", name: "Continue", role: "Button", resourceId: "app:id/go" },
    waitFor: { text: "Details" },
  });
  expect(resolveStep({ ...observation, elements: [{ ...observation.elements[0]!, ref: "@3" }] }, step))
    .toEqual({ type: "tap", ref: "@3" });
});

test("flow steps and API requests use the same swipe and wait rules", () => {
  const action = { type: "swipe" as const, x1: 0, y1: 1, x2: 1, y2: 0, durationMs: 300 };
  for (const wait of [{ timeoutMs: 500 }, { waitFor: { text: "Done" }, timeoutMs: 500 }]) {
    const input = { action, ...wait };
    const request = { snapshot: "opaque", ...input };
    const flow = { version: 1 as const, steps: [{ packageName: "example", ...input }] };
    expect(actionRequest(request)).toEqual(request);
    expect(parseAgentFlow(flow)).toEqual(flow);
  }
});

describe("flow runner", () => {
  test("runs the browser example on a pinned, authenticated server and reuses verified screens", async () => {
    const steps = await Bun.file(new URL("../docs/examples/settings-apps.json", import.meta.url)).json();
    const serial = "example:5555";
    let opened = false;
    const h = await createHarness({ token: "agent-secret", serials: ["A", serial] }, {
      loadAccessibility: async () => {
        const sent = h.sessions.get(serial)!.fakeControlSocket.writes;
        const last = sent.at(-1);
        if (last && last[1] === 1) opened = last[0] === 2;
        return {
          ok: true, capturedAt: "2026-01-01",
          nodes: (opened ? ["Default apps"] : ["Network & internet", "Apps"]).map((text, index) => ({
            text, id: String(index), className: "android.widget.TextView", resourceId: "android:id/title",
            packageName: "com.android.settings", contentDescription: "", enabled: true, clickable: false,
            bounds: { left: 0, top: index * 50, right: 500, bottom: index * 50 + 50 },
          })),
        };
      },
    });
    const paths: string[] = [];
    const result = await runAgentFlow(steps, {
      url, serial, token: "agent-secret",
      fetcher: (address, init) => {
        const path = new URL(address).pathname;
        paths.push(path);
        expect(init.redirect).toBe("error");
        return response(h.request(path, init));
      },
    });
    expect(result.steps.map((step) => step.verification)).toEqual(["matched", "matched"]);
    expect(paths).toEqual(["observe", "act", "act"].map((action) => "/d/example%3A5555/api/agent/" + action));
    expect(h.sessions.get("A")!.fakeControlSocket.writes).toEqual([]);
    expect(h.sessions.get(serial)!.fakeControlSocket.writes.map((p) => p[0])).toEqual([2, 2, 4, 4]);
    expect(JSON.stringify(result)).not.toContain("agent-secret");
  });

  test.each([
    { packageName: "other" }, { truncated: true }, { elements: [] },
    { elements: [observation.elements[0], observation.elements[0]] },
    { elements: [{ ...observation.elements[0], disabled: true }] },
  ])("avoids input for an unsafe target %j", async (patch) => {
    let calls = 0;
    await expect(runAgentFlow(flow, {
      url, fetcher: async () => {
        calls++;
        return Response.json({ ...observation, ...patch });
      },
    })).rejects.toThrow("sent no input");
    expect(calls).toBe(1);
  });

  test("a verification timeout stops the entire flow after one dispatch", async () => {
    const methods: string[] = [];
    await expect(runAgentFlow({ version: 1, steps: [step, step] }, {
      url, fetcher: async (_url, init) => {
        methods.push(init.method!);
        return Response.json(init.method === "GET" ? observation : {
          ok: true, verification: "timeout", dispatched: true, elapsedMs: 20, observation,
        });
      },
    })).rejects.toThrow("Verification returned timeout");
    expect(methods).toEqual(["GET", "POST"]);
  });

  test("reports recognized failure reasons without echoing server content", async () => {
    const fetcher = async () => Response.json({
      ok: false, error: { code: "conflict", message: "secret device text", reason: "stale-snapshot" },
    }, { status: 409 });
    await expect(runAgentFlow(flow, { url, fetcher })).rejects.toThrow(
      /^The server returned HTTP 409 \(stale-snapshot\)\.$/,
    );
  });

  test("a stale snapshot reports no input and does not select a replacement automatically", async () => {
    const methods: string[] = [];
    await expect(runAgentFlow(flow, {
      url, fetcher: async (_, init) => {
        methods.push(init.method!);
        if (init.method === "GET") return Response.json(observation);
        return Response.json({
          ok: false, error: { code: "conflict", message: "changed", reason: "stale-snapshot" },
        }, { status: 409 });
      },
    })).rejects.toThrow("The runner sent no input");
    expect(methods).toEqual(["GET", "POST"]);
  });

  test("a lost response or changed generation stops the flow", async () => {
    for (const lost of [false, true]) {
      let calls = 0;
      await expect(runAgentFlow({ version: 1, steps: [step, step] }, {
        url, fetcher: async () => {
          if (++calls === 1) return Response.json(observation);
          if (lost) throw new TypeError("Network disconnected");
          return Response.json({
            ok: true, verification: "matched", dispatched: true, elapsedMs: 20,
            observation: { ...observation, generation: 2 },
          });
        },
      })).rejects.toThrow("Check the screen before repeating the step");
      expect(calls).toBe(2);
    }
  });

  test("checks every step before the first request", async () => {
    let calls = 0;
    const fetcher = async () => { calls++; return Response.json(observation); };
    for (const invalid of [
      { ...step, action: { type: "tap", ref: "@1" } },
      { ...step, action: { type: "tap", role: "Button" } },
      { ...step, action: { type: "tap", name: "" } },
      { ...step, action: { type: "text", text: "x".repeat(301) } },
      { ...step, waitFor: { id: "0" } }, { ...step, timeoutMs: 0 },
      { ...step, packageName: "" }, { ...step, snapshot: "saved" },
    ]) {
      await expect(runAgentFlow({ version: 1, steps: [step, invalid] }, { url, fetcher }))
        .rejects.toThrow("Step 2 is invalid");
    }
    for (const invalid of [null, {}, { version: 2 }, { version: 1, steps: [] },
      { version: 1, steps: Array(101).fill(step) }]) {
      expect(() => parseAgentFlow(invalid)).toThrow();
    }
    expect(calls).toBe(0);
  });

  test("does not send a token to a URL with credentials or a path", async () => {
    for (const address of ["ftp://host", "https://test:pass@host/", url + "/api", url + "?token=secret"]) {
      await expect(runAgentFlow(flow, { url: address })).rejects.toThrow("origin");
    }
    for (const serial of [".", "..", "a/b", " "]) {
      await expect(runAgentFlow(flow, { url, serial })).rejects.toThrow("Invalid device serial");
    }
  });

  test("CLI checks files before starting a server or contacting adb", async () => {
    await expect(runCli(["run"])).rejects.toThrow("Usage: serve-emu run");
    await expect(runCli(["run", "missing-file.json"])).rejects.toThrow("Cannot find the flow file");
    await expect(runCli(["--agent-bridge", "missing-observer.jar"])).rejects.toThrow("observer JAR");
  });
});
