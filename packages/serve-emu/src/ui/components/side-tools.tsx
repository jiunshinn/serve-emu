import { FoldablePanel } from "./foldable-panel";
import { memo } from "react";
import type { AccessibilityNode } from "../../shared/api-contracts";
import { AccessibilityPanel } from "./accessibility-panel";
import { AppManagementPanel } from "./app-management-panel";
import { FontScalePanel, NetworkPanel, NightModePanel, OrientationPanel } from "./device-panel";
import { LocationPanel } from "./location-panel";
import { LogcatPanel } from "./logcat-panel";
import { SessionPanel } from "./session-panel";
import { ToolSection } from "./tool-section";

type Props = {
  accessibilityEnabled: boolean;
  accessibilityNodes: AccessibilityNode[];
  highlightedAccessibilityId: string | null;
  onAccessibilityEnabledChange: (enabled: boolean) => void;
  onAccessibilityNodesChange: (nodes: AccessibilityNode[]) => void;
  onAccessibilityHighlight: (id: string | null) => void;
};

// Reuse these elements when accessibility hover changes. ToolSection
// mounts each panel only while expanded, and owns its disclosure state.
const deviceTools = (
  <>
    <ToolSection id="foldable-tool" title="Foldable"><FoldablePanel /></ToolSection>
    <ToolSection id="network-tool" title="Network"><NetworkPanel /></ToolSection>
    <ToolSection id="theme-tool" title="Theme"><NightModePanel /></ToolSection>
    <ToolSection id="font-size-tool" title="Font Size"><FontScalePanel /></ToolSection>
    <ToolSection id="orientation-tool" title="Orientation"><OrientationPanel /></ToolSection>
  </>
);

const otherTools = (
  <>
    <ToolSection id="location-tool" title="Location"><LocationPanel /></ToolSection>
    <ToolSection id="apps-tool" title="Apps"><AppManagementPanel /></ToolSection>
    <ToolSection id="logcat-tool" title="Logcat"><LogcatPanel /></ToolSection>
    <ToolSection id="session-tool" title="Session"><SessionPanel /></ToolSection>
  </>
);

export const SideTools = memo(function SideTools({
  accessibilityEnabled,
  accessibilityNodes,
  highlightedAccessibilityId,
  onAccessibilityEnabledChange,
  onAccessibilityNodesChange,
  onAccessibilityHighlight,
}: Props) {
  const accessibility = (
    <ToolSection
      id="accessibility-tool"
      title="Accessibility"
      onExpandedChange={(expanded) => {
        if (expanded) return;
        onAccessibilityEnabledChange(false);
        onAccessibilityNodesChange([]);
        onAccessibilityHighlight(null);
      }}
    >
      <AccessibilityPanel
        enabled={accessibilityEnabled}
        nodes={accessibilityNodes}
        highlightedId={highlightedAccessibilityId}
        onEnabledChange={onAccessibilityEnabledChange}
        onNodesChange={onAccessibilityNodesChange}
        onHighlight={onAccessibilityHighlight}
      />
    </ToolSection>
  );
  return <>{deviceTools}{accessibility}{otherTools}</>;
});
