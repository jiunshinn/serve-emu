import { lazy, memo, Suspense, useCallback, useState, type ComponentType } from "react";
import type { AccessibilityNode } from "../../shared/api-contracts";
import type { AgentDraft } from "./agent-panel";
import { CameraTool } from "./camera-panel";
import { FontScalePanel, NetworkPanel, NightModePanel, OrientationPanel } from "./device-panel";
import { ToolSection } from "./tool-section";

const FoldablePanel = lazy(() =>
  import("./foldable-panel").then((mod) => ({ default: mod.FoldablePanel })),
);
const AgentPanel = lazy(() =>
  import("./agent-panel").then((mod) => ({ default: mod.AgentPanel })),
);
const AccessibilityPanel = lazy(() =>
  import("./accessibility-panel").then((mod) => ({ default: mod.AccessibilityPanel })),
);
const LocationPanel = lazy(() =>
  import("./location-panel").then((mod) => ({ default: mod.LocationPanel })),
);
const AppManagementPanel = lazy(() =>
  import("./app-management-panel").then((mod) => ({ default: mod.AppManagementPanel })),
);
const LogcatPanel = lazy(() =>
  import("./logcat-panel").then((mod) => ({ default: mod.LogcatPanel })),
);
const SessionPanel = lazy(() =>
  import("./session-panel").then((mod) => ({ default: mod.SessionPanel })),
);

const EMPTY_NODES: AccessibilityNode[] = [];

/** Keep a draft when the user collapses the tool. No device reads while closed. */
const AgentTool = memo(function AgentTool() {
  const [draft, setDraft] = useState<AgentDraft | null>(null);
  return (
    <ToolSection id="agent-tool" title="Agent">
      <Suspense fallback={null}>
        <AgentPanel draft={draft} onDraft={setDraft} />
      </Suspense>
    </ToolSection>
  );
});

type Props = {
  accessibilityEnabled: boolean;
  accessibilityNodes: AccessibilityNode[];
  highlightedAccessibilityId: string | null;
  onAccessibilityEnabledChange: (enabled: boolean) => void;
  onAccessibilityNodesChange: (nodes: AccessibilityNode[]) => void;
  onAccessibilityHighlight: (id: string | null) => void;
};

type StaticToolProps = {
  id: string;
  title: string;
  panel: ComponentType;
};

const StaticTool = memo(function StaticTool({ id, title, panel: Panel }: StaticToolProps) {
  return (
    <ToolSection id={id} title={title}>
      <Suspense fallback={null}>
        <Panel />
      </Suspense>
    </ToolSection>
  );
});

/**
 * A memoized boundary around every device tool. Stream statistics and other
 * App-level state can update without re-rendering this subtree. Static tools
 * have an additional boundary so accessibility hover only updates the AX tool.
 */
export const SideTools = memo(function SideTools({
  accessibilityEnabled,
  accessibilityNodes,
  highlightedAccessibilityId,
  onAccessibilityEnabledChange,
  onAccessibilityNodesChange,
  onAccessibilityHighlight,
}: Props) {
  const onAccessibilityExpandedChange = useCallback(
    (expanded: boolean) => {
      if (expanded) return;
      onAccessibilityEnabledChange(false);
      onAccessibilityNodesChange(EMPTY_NODES);
      onAccessibilityHighlight(null);
    },
    [onAccessibilityEnabledChange, onAccessibilityNodesChange, onAccessibilityHighlight],
  );

  return (
    <>
      <CameraTool />
      <StaticTool id="foldable-tool" title="Foldable" panel={FoldablePanel} />
      <StaticTool id="network-tool" title="Network" panel={NetworkPanel} />
      <StaticTool id="theme-tool" title="Theme" panel={NightModePanel} />
      <StaticTool id="font-size-tool" title="Font Size" panel={FontScalePanel} />
      <StaticTool id="orientation-tool" title="Orientation" panel={OrientationPanel} />
      <ToolSection
        id="accessibility-tool"
        title="Accessibility"
        onExpandedChange={onAccessibilityExpandedChange}
      >
        <Suspense fallback={null}>
          <AccessibilityPanel
            enabled={accessibilityEnabled}
            nodes={accessibilityNodes}
            highlightedId={highlightedAccessibilityId}
            onEnabledChange={onAccessibilityEnabledChange}
            onNodesChange={onAccessibilityNodesChange}
            onHighlight={onAccessibilityHighlight}
          />
        </Suspense>
      </ToolSection>
      <AgentTool />
      <StaticTool id="location-tool" title="Location" panel={LocationPanel} />
      <StaticTool id="apps-tool" title="Apps" panel={AppManagementPanel} />
      <StaticTool id="logcat-tool" title="Logcat" panel={LogcatPanel} />
      <StaticTool id="session-tool" title="Session" panel={SessionPanel} />
    </>
  );
});
