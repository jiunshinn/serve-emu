import type { AgentAction, AgentObservation, AgentWait, ApiErrorDetail } from "./api-contracts";

type TapTarget = { type: "tap"; name?: string; role?: string; resourceId?: string };

/** A flow never stores coordinates for a tap or a session-specific reference. */
export type AgentStep = Partial<AgentWait> & {
  packageName: string;
  action: TapTarget | Exclude<AgentAction, { type: "tap" }>;
};
export type AgentFlow = { version: 1; steps: AgentStep[] };
export const MAX_AGENT_STEPS = 100;

/** Match against the current screen, including disabled elements in the count. */
export function resolveStep(screen: AgentObservation, step: AgentStep): AgentAction {
  if (!step.packageName || screen.packageName !== step.packageName) {
    throw new Error("The active app does not match the step.");
  }
  const { action } = step;
  if (action.type !== "tap") return action;
  if (screen.truncated) throw new Error("The element list is incomplete.");
  const matches = screen.elements.filter((node) =>
    (action.name === undefined || action.name === node.name) &&
    (action.resourceId === undefined || action.resourceId === node.resourceId) &&
    (action.role === undefined || action.role === node.role));
  if (!matches.length) throw new Error("The target is missing.");
  if (matches.length !== 1) throw new Error("Several elements match the target.");
  const node = matches[0]!;
  if (node.shortened) throw new Error("The target has a shortened label or identifier.");
  if (node.disabled) throw new Error("The target is disabled.");
  return { type: "tap", ref: node.ref };
}

/** Verify that a recorded step selects exactly the element the person chose. */
export function portableStep(
  screen: AgentObservation, input: AgentAction, waitFor?: AgentWait["waitFor"],
): AgentStep {
  let action: AgentStep["action"];
  if (input.type === "tap") {
    const item = screen.elements.find(({ ref }) => ref === input.ref);
    if (!item || (!item.name && !item.resourceId)) {
      throw new Error("Select a named element to record this tap.");
    }
    action = {
      type: "tap", role: item.role,
      ...(item.name && { name: item.name }),
      ...(item.resourceId && { resourceId: item.resourceId }),
    };
  } else {
    action = input;
  }
  const step: AgentStep = { packageName: screen.packageName, action, ...(waitFor && { waitFor }) };
  resolveStep(screen, step);
  return step;
}

// These errors guarantee that the server rejected the action before admission.
// Session changes and ambiguous transport failures must stop a recording.
export function rejectedBeforeInput(status: number, error: ApiErrorDetail): boolean {
  if (status === 400 && error.code === "invalid_request") return true;
  return status === 409 && error.code === "conflict" && [
    "stale-snapshot", "already-matched", "input-busy", "agent-busy",
    "element-disabled", "screen-size-changed",
  ].includes(error.reason ?? "");
}
