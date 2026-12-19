import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { startServer } from "../src/server.ts";
import { parseApiResponse, type AgentObservation } from "../src/shared/api-contracts.ts";

// Use the same fresh endpoint and the same device for both sources. Each run
// gets a clean server. Never write screen text, serials, or tokens to the log.
const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    serial: { type: "string", short: "s" },
    samples: { type: "string", default: "20" },
    jar: { type: "string", default: resolve(import.meta.dir, "../dist/serve-emu-observer.jar") },
  },
});
const samples = Number(values.samples);
if (!values.serial || !Number.isInteger(samples) || samples < 1 || samples > 500) {
  throw new Error("Usage: bench:agent --serial <serial> [--samples 20] [--jar path]");
}
if (!(await Bun.file(values.jar).exists())) throw new Error("Run bun run build:observer first.");
const serial = values.serial;
const round = (n: number) => Math.round(n * 10) / 10;
const percentile = (sorted: number[], fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1]!;
const stop = new AbortController();
for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, () => stop.abort());

let reference: string | undefined;
function content(view: AgentObservation) {
  return JSON.stringify([view.packageName, view.truncated, view.elements]);
}

async function measure(agentBridge?: string) {
  const token = crypto.randomUUID();
  const server = await startServer({
    serial, port: 0, token, agentBridge, signal: stop.signal, refuseSharedDevice: true,
  }, { log: () => {} });
  try {
    const read = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${server.server.port}${path}`, {
        headers: { authorization: `Bearer ${token}` }, signal: stop.signal,
      });
      if (!response.ok) throw new Error(`${path} failed with HTTP ${response.status}`);
      return response.text();
    };
    const times: number[] = [];
    let different = 0;
    let firstMs = 0;
    let bytes = 0;
    let count = 0;
    for (let i = 0; i <= samples; i++) {
      const start = performance.now();
      const raw = await read("/api/agent/observe");
      const ms = performance.now() - start;
      const view = parseApiResponse("/api/agent/observe", "GET", JSON.parse(raw));
      if (!view.ok || view.source !== (agentBridge ? "observer" : "uiautomator")) {
        throw new Error("Unexpected observation source");
      }
      if (i === 0) firstMs = ms;
      else times.push(ms);
      reference ??= content(view);
      if (content(view) !== reference) different++;
      bytes = Buffer.byteLength(raw);
      count = view.elements.length;
    }
    const full = await read("/api/accessibility");
    const nodes = JSON.parse(full).nodes.length;
    times.sort((a, b) => a - b);
    return {
      firstMs: round(firstMs), p50Ms: round(percentile(times, 0.5)),
      p95Ms: round(percentile(times, 0.95)), different, nodes,
      elements: count, compactBytes: bytes, fullBytes: Buffer.byteLength(full),
    };
  } finally {
    await server.stop();
  }
}

const uiautomator = await measure();
const observer = await measure(resolve(values.jar));
const same = !uiautomator.different && !observer.different;
console.log(JSON.stringify({
  samplesPerSource: samples, separateFirstRead: true, uiautomator, observer,
  ...(same ? { medianReadSpeedup: round(uiautomator.p50Ms / observer.p50Ms) }
    : { warning: "The visible elements changed. Repeat on a static screen." }),
}, null, 2));
