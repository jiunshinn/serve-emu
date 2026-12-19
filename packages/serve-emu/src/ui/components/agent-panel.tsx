import { useEffect, useRef, useState } from "react";
import { isApiFailure, type AgentObservation, type ApiRequest } from "../../shared/api-contracts";
import { MAX_AGENT_STEPS, portableStep, rejectedBeforeInput, type AgentFlow, type AgentStep } from "../../shared/agent-flow";
import { ApiClientError, apiErrorMessage, apiRequest } from "../lib/api-client";
import { useDeviceSessionSnapshot } from "../lib/device-session-store";
import "./agent-panel.css";

type Action = ApiRequest<"/api/agent/act", "POST">["action"];
export type AgentDraft = { revision: number; steps: AgentStep[]; paused: boolean };
type Props = { draft: AgentDraft | null; onDraft: (draft: AgentDraft | null) => void };

const verificationText = {
  matched: "Found the expected text.",
  changed: "The screen changed.",
  timeout: "Verification timed out.",
  interrupted: "Verification stopped.",
  unavailable: "Verification is unavailable.",
};

export function AgentPanel(props: Props) {
  const session = useDeviceSessionSnapshot();
  if (session.transitioning) return <div className="location-status">Switching devices…</div>;
  return <AgentControls key={session.revision} revision={session.revision} {...props} />;
}

function AgentControls({ revision, draft, onDraft }: Props & { revision: number }) {
  const [screen, setScreen] = useState<AgentObservation | null>(null);
  const [filter, setFilter] = useState("");
  const [target, setTarget] = useState("");
  const [expected, setExpected] = useState("");
  const [status, setStatus] = useState("");
  const [warning, setWarning] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const steps = draft?.steps;
  const paused = draft && (draft.revision !== revision || (draft.paused && !busy));

  function finishFlow() {
    if (steps?.length) {
      const flow: AgentFlow = { version: 1, steps };
      const file = new Blob([JSON.stringify(flow, null, 2) + "\n"], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(file);
      link.download = "agent-flow.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
    }
    onDraft(null);
  }

  useEffect(() => () => request.current?.abort(), []);

  async function run(action?: Action) {
    if (request.current || (action && paused)) return;
    const waitFor = expected.trim() ? { textContains: expected.trim() } : undefined;
    let step: AgentStep | undefined;
    if (action && screen && draft && steps) {
      try {
        if (steps.length >= MAX_AGENT_STEPS) throw new Error("Save this flow before recording more steps.");
        step = portableStep(screen, action, waitFor);
        // If the tool closes or this request loses its response, a later
        // action must not silently follow an omitted step in the saved file.
        onDraft({ ...draft, paused: true });
      } catch (error) {
        setStatus(apiErrorMessage(error));
        setWarning(true);
        return;
      }
    }
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setWarning(false);
    setStatus(action ? "Sending and checking…" : "Reading screen…");
    try {
      if (action && screen) {
        const result = await apiRequest("/api/agent/act", {
          method: "POST",
          signal,
          body: {
            snapshot: screen.snapshot,
            action,
            waitFor,
          },
        });
        setScreen(result.observation);
        const verified = result.verification === "matched" || result.verification === "changed";
        if (step && draft && verified && !signal.aborted) {
          onDraft({ revision, steps: [...draft.steps, step], paused: false });
        }
        setWarning(!verified);
        setStatus(`${action.type === "tap" ? "Tap" : "Back"} sent. ${verificationText[result.verification]} (${result.elapsedMs} ms)`);
        setExpected("");
      } else {
        setScreen(await apiRequest("/api/agent/observe", { method: "GET", cache: "no-store", signal }));
        setStatus("");
      }
    } catch (error) {
      if (signal.aborted) return;
      if (step && draft && error instanceof ApiClientError && isApiFailure(error.payload) &&
          rejectedBeforeInput(error.status, error.payload.error)) {
        onDraft(draft);
      }
      setScreen(null);
      setWarning(true);
      setStatus(apiErrorMessage(error));
    } finally {
      request.current = null;
      setTarget("");
      setFilter("");
      setBusy(false);
    }
  }

  const query = filter.trim().toLowerCase();
  const elements = screen?.elements.filter((item) =>
    [item.name, item.role, item.resourceId, item.ref].some((value) => value?.toLowerCase().includes(query)),
  ) ?? [];

  return (
    <section className="tool-panel agent-panel" aria-label="Agent controls">
      <div className="panel-actions agent-toolbar">
        <button type="button" className={screen ? "" : "primary-action"} disabled={busy} onClick={() => void run()}>
          Read screen
        </button>
        {steps ? (
          <button type="button" onClick={finishFlow} disabled={busy}>
            {steps.length ? `Save flow (${steps.length})` : "Cancel recording"}
          </button>
        ) : (
          <button type="button" onClick={() => onDraft({ revision, steps: [], paused: false })} disabled={busy}>Record flow</button>
        )}
      </div>
      {steps && <div className="agent-recording">{paused
        ? steps.length ? "Recording stopped. Save the verified steps before you continue." : "Recording stopped. Cancel this draft before you continue."
        : "Recording verified steps. The file includes labels and expected text."}</div>}
      <div role="status" className={warning ? "agent-warning" : undefined}>{status}</div>
      {screen && (
        <>
          <div className="agent-summary">
            <strong>{screen.packageName || screen.serial}</strong>
            {screen.source} · {new Date(screen.capturedAt).toLocaleTimeString()} · {elements.length} of {screen.elements.length}
            {screen.truncated && " · Partial list"}
          </div>
          <input
            type="search"
            aria-label="Filter elements"
            placeholder="Filter elements"
            value={filter}
            disabled={busy}
            onChange={(event) => {
              setFilter(event.currentTarget.value);
              setTarget("");
            }}
          />
          <div className="agent-elements" key={screen.snapshot} role="group" aria-label="Screen elements">
            {!elements.length && <p>{query ? "No matching elements" : "No elements found"}</p>}
            {elements.map((item) => (
              <button
                type="button"
                key={item.ref}
                disabled={busy || item.disabled}
                aria-pressed={target === item.ref}
                onClick={() => setTarget(item.ref)}
              >
                <code>{item.ref}</code>
                <span>
                  {item.name || item.resourceId || item.role}
                  <small>
                    {item.role}
                    {item.shortened && " · Shortened"}
                    {item.checked === undefined ? "" : item.checked ? " · On" : " · Off"}
                    {item.focused && " · Focused"}
                    {item.selected && " · Selected"}
                    {item.disabled ? " · Disabled" : item.clickable ? " · Clickable" : ""}
                  </small>
                </span>
              </button>
            ))}
          </div>
          <label className="stacked-field">
            Expected screen text (optional)
            <input
              placeholder="Leave blank to check for a change"
              value={expected}
              disabled={busy}
              onChange={(event) => setExpected(event.currentTarget.value)}
            />
          </label>
          <div className="panel-actions agent-actions">
            <button type="button" className="primary-action" disabled={busy || !!paused || !target}
              onClick={() => void run({ type: "tap", ref: target })}>
              {target ? `Tap ${target}` : "Tap"}
            </button>
            <button type="button" disabled={busy || !!paused} onClick={() => void run({ type: "back" })}>Back</button>
          </div>
        </>
      )}
    </section>
  );
}
