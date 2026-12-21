import { useCallback, useEffect, useState } from "react";
import type { AccessibilityNode } from "../../shared/api-contracts";
import { selectorForNode } from "../../shared/accessibility-selector";
import { apiErrorMessage, apiRequest } from "../lib/api-client";
import { useDevicePoll } from "../lib/use-poll";
import { AccessibilityNodeList } from "./accessibility-node-list";
import { PanelHeading } from "./panel-fields";

type Props = {
  enabled: boolean;
  nodes: AccessibilityNode[];
  highlightedId: string | null;
  onEnabledChange: (enabled: boolean) => void;
  onNodesChange: (nodes: AccessibilityNode[]) => void;
  onHighlight: (id: string | null) => void;
};

export function AccessibilityPanel({
  enabled,
  nodes,
  highlightedId,
  onEnabledChange,
  onNodesChange,
  onHighlight,
}: Props) {
  const [status, setStatus] = useState("AX off");

  const { refresh, session: deviceSession } = useDevicePoll({
    enabled,
    task: ({ signal }) => {
      setStatus("Reading...");
      return apiRequest("/api/accessibility", { method: "GET", cache: "no-store", signal });
    },
    onResult: (snapshot) => {
      onNodesChange(snapshot.nodes);
      setStatus(`${snapshot.nodes.length} nodes`);
    },
    onError: (error) => setStatus(apiErrorMessage(error)),
    intervalMs: 3000,
  });

  useEffect(() => {
    if (enabled && !deviceSession.transitioning) return;
    onNodesChange([]);
    onHighlight(null);
    setStatus(enabled ? "Switching device..." : "AX off");
  }, [deviceSession.transitioning, enabled, onHighlight, onNodesChange]);

  const tapNode = useCallback(async (node: AccessibilityNode) => {
    setStatus("Tapping...");
    try {
      await apiRequest("/api/accessibility/tap", {
        method: "POST",
        body: { selector: selectorForNode(node, nodes) },
      });
      setStatus("Tapped");
      refresh();
    } catch (err) {
      setStatus(apiErrorMessage(err));
    }
  }, [nodes, refresh]);

  return (
    <section className="tool-panel accessibility-panel">
      <PanelHeading title="Accessibility">{status}</PanelHeading>
      <div className="panel-actions ax-actions">
        <button onClick={() => onEnabledChange(!enabled)}>{enabled ? "Hide" : "Show"}</button>
        <button onClick={() => void refresh()} disabled={!enabled}>
          Refresh
        </button>
      </div>
      {enabled ? (
        <AccessibilityNodeList
          nodes={nodes}
          highlightedId={highlightedId}
          onHighlight={onHighlight}
          onTapNode={tapNode}
        />
      ) : null}
    </section>
  );
}
