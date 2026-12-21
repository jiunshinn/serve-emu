import { parseArgs } from "node:util";
import { parseAgentFlow } from "./agent-input.ts";
import { rejectedBeforeInput, resolveStep } from "./shared/agent-flow.ts";
import { parseApiFailure, parseApiResponse, type AgentActionRequest } from "./shared/api-contracts.ts";

const HELP = `Usage: serve-emu run <flow.json> [-s <serial>] [--url <origin>]

Run a version 1 flow against an existing server (default http://127.0.0.1:3300).
Use SERVE_EMU_TOKEN for a server that requires authentication.
Each step checks the active app, sends one action, and checks the result.
The runner stops on the first failure. It never retries an action.`;

type RunOptions = {
  url: string;
  serial?: string;
  token?: string;
  fetcher?: (url: string, init: RequestInit) => Promise<Response>;
};

// Report only recognized reasons. Never print a server's raw body or labels.
const STOP_REASONS = new Set([
  "stale-snapshot", "agent-busy", "input-busy", "already-matched", "element-disabled",
  "session_changed", "screen-size-changed", "screen-size-unavailable", "screen-timeout",
  "control-writer-error", "adb-device-unavailable", "adb-timeout", "adb-output-limit",
]);

class InputRejected extends Error {}

function serverBase({ url, serial }: RunOptions): string {
  const origin = new URL(url);
  if (!["http:", "https:"].includes(origin.protocol) || origin.pathname !== "/" ||
      origin.username || origin.password || origin.search || origin.hash) {
    throw new Error("Use an HTTP or HTTPS origin for --url.");
  }
  if (serial === undefined) return origin.origin;
  if (!serial.trim() || serial === "." || serial === ".." || serial.includes("/")) {
    throw new Error("Invalid device serial.");
  }
  return `${origin.origin}/d/${encodeURIComponent(serial)}`;
}

export async function runAgentFlow(value: unknown, options: RunOptions) {
  const flow = parseAgentFlow(value);
  const base = serverBase(options);
  const request = async (body?: AgentActionRequest) => {
    const response = await (options.fetcher ?? fetch)(base + (body ? "/api/agent/act" : "/api/agent/observe"), {
      method: body ? "POST" : "GET",
      headers: {
        ...(options.token && { authorization: `Bearer ${options.token}` }),
        ...(body && { "content-type": "application/json" }),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(55_000),
    });
    if (!response.ok) {
      const error = await response.json().then(parseApiFailure).catch(() => null);
      const reason = error?.error.reason;
      const detail = reason && STOP_REASONS.has(reason) ? ` (${reason})` : "";
      const message = `The server returned HTTP ${response.status}${detail}.`;
      if (error && rejectedBeforeInput(response.status, error.error)) throw new InputRejected(message);
      throw new Error(message);
    }
    return response.json();
  };
  const initial = parseApiResponse("/api/agent/observe", "GET", await request());
  if (!initial.ok || (options.serial !== undefined && initial.serial !== options.serial)) {
    throw new Error("Cannot confirm the selected device.");
  }
  let screen = initial;
  const results = [];
  for (const [index, step] of flow.steps.entries()) {
    let sent = false;
    try {
      const action = resolveStep(screen, step);
      sent = true;
      const result = parseApiResponse("/api/agent/act", "POST", await request({
        snapshot: screen.snapshot, action, waitFor: step.waitFor, timeoutMs: step.timeoutMs,
      }));
      if (!result.ok) throw new Error("The server rejected the action.");
      const expected = step.waitFor ? "matched" : "changed";
      if (result.verification !== expected || !result.observation) {
        throw new Error(`The server sent the action. Verification returned ${result.verification}.`);
      }
      screen = result.observation;
      if (screen.serial !== initial.serial || screen.generation !== initial.generation) {
        throw new Error("The device session changed.");
      }
      results.push({ step: index + 1, action: action.type, verification: result.verification, elapsedMs: result.elapsedMs });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Could not run the step.";
      const advice = sent && !(error instanceof InputRejected) ? " Check the screen before repeating the step." : " The runner sent no input for this step.";
      throw new Error(`Step ${index + 1} stopped. ${detail}${advice}`);
    }
  }
  return { ok: true, steps: results };
}

export async function runAgentCommand(args: string[]): Promise<void> {
  const { positionals, values } = parseArgs({
    args,
    options: {
      url: { type: "string", default: "http://127.0.0.1:3300" },
      serial: { type: "string", short: "s" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(HELP);
    return;
  }
  if (positionals.length !== 1) throw new Error(HELP.split("\n")[0]);
  const file = Bun.file(positionals[0]!);
  if (!await file.exists()) throw new Error("Cannot find the flow file.");
  if (file.size > 1024 * 1024) throw new Error("Use a flow file of at most 1 MiB.");
  const value = await file.json().catch(() => { throw new Error("The flow must contain valid JSON."); });
  const result = await runAgentFlow(value, {
    url: values.url, serial: values.serial, token: process.env.SERVE_EMU_TOKEN,
  });
  console.log(JSON.stringify(result));
}
