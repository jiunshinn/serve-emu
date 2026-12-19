import { parseAccessibilitySelector } from "./accessibility.ts";
import { MAX_TEXT_BYTES, parseGesture } from "./input.ts";
import type { AgentAction, AgentActionRequest, AgentWait } from "./shared/api-contracts.ts";
import { MAX_AGENT_STEPS, type AgentFlow, type AgentStep } from "./shared/agent-flow.ts";
import { ApiError } from "./api/api-error.ts";

function invalid(message: string): never {
  throw new ApiError(400, "invalid_request", message);
}

function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((field) => !allowed.includes(field))) invalid("Unexpected agent field");
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") invalid(`${name} must be an object`);
  return value as Record<string, unknown>;
}

function timeout(value: unknown): number | undefined {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 15_000) {
    invalid("timeoutMs must be an integer from 1 to 15000");
  }
  return value;
}

export function parseWait(body: Record<string, unknown>): AgentWait {
  fields(body, ["waitFor", "timeoutMs"]);
  const { waitFor } = body;
  const selector = parseAccessibilitySelector(waitFor);
  if (selector.index !== undefined || selector.id !== undefined ||
      Object.keys(waitFor as object).length !== Object.keys(selector).length) {
    invalid("Use only accessibility matchers in waitFor. Node IDs and indexes change between screens.");
  }
  return { waitFor: selector, timeoutMs: timeout(body.timeoutMs) };
}

function optionalWait({ waitFor, timeoutMs }: Record<string, unknown>): Partial<AgentWait> {
  return waitFor === undefined ? { timeoutMs: timeout(timeoutMs) } : parseWait({ waitFor, timeoutMs });
}

function parseAction(value: unknown): AgentAction {
  const action = object(value, "action");
  if (action.type !== "tap") return parseNonTap(action);
  fields(action, ["type", "ref"]);
  if (typeof action.ref !== "string" || !/^@[1-9]\d{0,2}$/.test(action.ref)) {
    invalid("Use a reference from the observation");
  }
  return { type: "tap", ref: action.ref };
}

function parseNonTap(action: Record<string, unknown>): Exclude<AgentAction, { type: "tap" }> {
  switch (action.type) {
    case "text":
      fields(action, ["type", "text"]);
      if (typeof action.text !== "string" || !action.text || Buffer.byteLength(action.text) > MAX_TEXT_BYTES) {
        invalid(`Text must contain 1 to ${MAX_TEXT_BYTES} UTF-8 bytes`);
      }
      return { type: "text", text: action.text };
    case "swipe": {
      fields(action, ["type", "x1", "x2", "y1", "y2", "durationMs"]);
      const swipe = parseGesture(action);
      if (swipe.type === "swipe") return swipe;
      return invalid("Invalid swipe");
    }
    case "back":
    case "home":
    case "recents":
      fields(action, ["type"]);
      return { type: action.type };
    default:
      return invalid("Use tap, text, swipe, back, home, or recents");
  }
}

export function actionRequest(body: Record<string, unknown>): AgentActionRequest {
  fields(body, ["snapshot", "action", "waitFor", "timeoutMs", "record"]);
  const { snapshot, record } = body;
  if (typeof snapshot !== "string" || !snapshot || snapshot.length > 128) invalid("A snapshot is required");
  if (record !== undefined && typeof record !== "boolean") invalid("record must be a boolean");
  return { snapshot, action: parseAction(body.action), record, ...optionalWait(body) };
}

function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 160) invalid("Expected a short, nonempty label");
  return value;
}

function parseStep(value: unknown): AgentStep {
  const step = object(value, "step");
  fields(step, ["packageName", "action", "waitFor", "timeoutMs"]);
  const packageName = label(step.packageName);
  const input = object(step.action, "action");
  const check = optionalWait(step);
  if (input.type !== "tap") return { packageName, action: parseNonTap(input), ...check };
  fields(input, ["type", "name", "resourceId", "role"]);
  if (input.name === undefined && input.resourceId === undefined) invalid("A tap needs a name or resourceId");
  return {
    packageName, ...check,
    action: {
      type: "tap",
      ...(input.name !== undefined && { name: label(input.name) }),
      ...(input.resourceId !== undefined && { resourceId: label(input.resourceId) }),
      ...(input.role !== undefined && { role: label(input.role) }),
    },
  };
}

/** Validate the entire file before any step can control a device. */
export function parseAgentFlow(value: unknown): AgentFlow {
  const flow = object(value, "flow");
  fields(flow, ["version", "steps"]);
  if (flow.version !== 1) invalid("Expected flow version 1");
  if (!Array.isArray(flow.steps) || !flow.steps.length || flow.steps.length > MAX_AGENT_STEPS) {
    invalid(`A flow needs 1 to ${MAX_AGENT_STEPS} steps`);
  }
  return { version: 1, steps: flow.steps.map((step, index) => {
    try {
      return parseStep(step);
    } catch (error) {
      throw new Error(`Step ${index + 1} is invalid. ${error instanceof Error ? error.message : "Check the step."}`);
    }
  }) };
}
