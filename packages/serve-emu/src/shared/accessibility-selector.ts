import type { AccessibilityNode, AccessibilitySelector } from "./api-contracts";

/** The server and the panel must count the same nodes in document order. */
export function matchesSelector(node: AccessibilityNode, s: AccessibilitySelector): boolean {
  return (s.id === undefined || node.id === s.id)
    && (s.text === undefined || node.text === s.text)
    && (s.textContains === undefined || node.text.includes(s.textContains))
    && (s.contentDescription === undefined || node.contentDescription === s.contentDescription)
    && (s.contentDescriptionContains === undefined || node.contentDescription.includes(s.contentDescriptionContains))
    && (s.resourceId === undefined || node.resourceId === s.resourceId)
    && (s.resourceIdContains === undefined || node.resourceId.includes(s.resourceIdContains))
    && (s.className === undefined || node.className === s.className)
    && (s.packageName === undefined || node.packageName === s.packageName)
    && (s.clickable === undefined || node.clickable === s.clickable)
    && (s.enabled === undefined || node.enabled === s.enabled)
    && (s.checked === undefined || node.checked === s.checked)
    && (s.focused === undefined || (node.focused ?? false) === s.focused)
    && (s.selected === undefined || (node.selected ?? false) === s.selected);
}

function preferredSelectorForNode(node: AccessibilityNode): AccessibilitySelector {
  if (node.resourceId) return { resourceId: node.resourceId };
  if (node.contentDescription) return { contentDescription: node.contentDescription };
  if (node.text) return { text: node.text };
  if (node.className || node.packageName) {
    return {
      className: node.className || undefined,
      packageName: node.packageName || undefined,
      clickable: node.clickable,
      enabled: node.enabled,
    };
  }
  return { id: node.id };
}

/** Include an index only when another node matches the selected fields. */
export function selectorForNode(node: AccessibilityNode, nodes: readonly AccessibilityNode[]): AccessibilitySelector {
  const selector = preferredSelectorForNode(node);
  let count = 0;
  let index = -1;
  for (const candidate of nodes) {
    if (!candidate || !matchesSelector(candidate, selector)) continue;
    if (candidate === node && index < 0) index = count;
    if (++count > 1 && index >= 0) break;
  }
  if (count > 1) selector.index = index;
  return selector;
}
