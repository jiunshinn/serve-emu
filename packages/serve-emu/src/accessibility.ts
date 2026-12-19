import { setTimeout as sleepFor } from "node:timers/promises";
import {
  adbCommandFailure,
  adbSucceeded,
  runAdb,
  throwIfAdbAborted,
  type AdbDeps,
} from "./adb-command.ts";
import { CommandFailureError } from "./command-failure.ts";
import type {
  AccessibilityNode,
  AccessibilitySelector,
  AccessibilitySnapshot,
} from "./shared/api-contracts.ts";

export type {
  AccessibilityNode,
  AccessibilitySelector,
  AccessibilitySnapshot,
} from "./shared/api-contracts.ts";

const SELECTOR_STRING_FIELDS = [
  "id",
  "text",
  "textContains",
  "contentDescription",
  "contentDescriptionContains",
  "resourceId",
  "resourceIdContains",
  "className",
  "packageName",
] as const;
const MAX_SELECTOR_TEXT_BYTES = 512;
const DUMP_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function selectorString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${name} cannot be empty`);
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SELECTOR_TEXT_BYTES) {
    throw new Error(`${name} is too long`);
  }
  return trimmed;
}

function selectorBoolean(value: unknown, name: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`);
  return value;
}

function selectorIndex(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error("index must be a non-negative integer");
  }
  return value;
}

export function parseAccessibilitySelector(value: unknown): AccessibilitySelector {
  if (!isRecord(value)) throw new Error("selector must be an object");
  const selector: AccessibilitySelector = {};
  for (const field of SELECTOR_STRING_FIELDS) {
    const fieldValue = selectorString(value[field], field);
    if (fieldValue !== undefined) selector[field] = fieldValue;
  }
  const flags = ["clickable", "enabled", "checked", "focused", "selected"] as const;
  for (const field of flags) {
    const flag = selectorBoolean(value[field], field);
    if (flag !== undefined) selector[field] = flag;
  }
  const index = selectorIndex(value.index);
  if (index !== undefined) selector.index = index;
  const hasMatcher =
    SELECTOR_STRING_FIELDS.some((field) => selector[field] !== undefined) ||
    flags.some((field) => selector[field] !== undefined);
  if (!hasMatcher) throw new Error("selector must include at least one matcher");
  return selector;
}

export function matchesSelector(node: AccessibilityNode, selector: AccessibilitySelector): boolean {
  if (selector.id !== undefined && node.id !== selector.id) return false;
  if (selector.text !== undefined && node.text !== selector.text) return false;
  if (selector.textContains !== undefined && !node.text.includes(selector.textContains)) return false;
  if (
    selector.contentDescription !== undefined &&
    node.contentDescription !== selector.contentDescription
  ) {
    return false;
  }
  if (
    selector.contentDescriptionContains !== undefined &&
    !node.contentDescription.includes(selector.contentDescriptionContains)
  ) {
    return false;
  }
  if (selector.resourceId !== undefined && node.resourceId !== selector.resourceId) return false;
  if (
    selector.resourceIdContains !== undefined &&
    !node.resourceId.includes(selector.resourceIdContains)
  ) {
    return false;
  }
  if (selector.className !== undefined && node.className !== selector.className) return false;
  if (selector.packageName !== undefined && node.packageName !== selector.packageName) return false;
  if (selector.clickable !== undefined && node.clickable !== selector.clickable) return false;
  if (selector.enabled !== undefined && node.enabled !== selector.enabled) return false;
  if (selector.checked !== undefined && node.checked !== selector.checked) return false;
  if (selector.focused !== undefined && (node.focused ?? false) !== selector.focused) return false;
  if (selector.selected !== undefined && (node.selected ?? false) !== selector.selected) return false;
  return true;
}

export function findAccessibilityNode(
  nodes: AccessibilityNode[],
  selector: AccessibilitySelector,
): AccessibilityNode {
  const index = selector.index;
  let count = 0;
  let target: AccessibilityNode | undefined;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (!matchesSelector(node, selector)) continue;
    if (index !== undefined) {
      if (count === index) return node;
    } else if (count === 0) {
      target = node;
    }
    count++;
  }
  if (count === 0) throw new Error("no accessibility node matched selector");
  if (index !== undefined) {
    throw new Error(`selector matched ${count} nodes, index is out of range`);
  }
  if (count > 1) {
    throw new Error(`selector matched ${count} nodes; provide index to disambiguate`);
  }
  return target!;
}

function decodeXml(value: string): string {
  if (value.indexOf("&") === -1) return value;
  return value
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export type AccessibilityDependencies = AdbDeps & {
  /** Rejects when the signal aborts; the dump then rethrows the signal's reason. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

const CLEANUP_TIMEOUT_MS = 2_000;

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  sleepFor(ms, undefined, { signal });

async function dumpXml(
  serial: string,
  dependencies: AccessibilityDependencies,
): Promise<string> {
  const { signal, execText } = dependencies;
  const sleep = dependencies.sleep ?? abortableSleep;
  const throwIfAborted = () =>
    throwIfAdbAborted(signal, "accessibility request aborted");
  throwIfAborted();
  const stamp = Date.now();
  // uiautomator's output can carry device paths and stack traces: it stays in
  // the error's message for the server log, never in the public message.
  let lastError: CommandFailureError | undefined;
  for (let attempt = 1; attempt <= DUMP_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      try {
        await sleep(150 * (attempt - 1), signal);
      } catch (error) {
        throwIfAborted();
        throw error;
      }
      throwIfAborted();
    }
    // One path per attempt, so this attempt's cleanup cannot race the next
    // attempt's dump.
    const path = `/sdcard/window-${stamp}-${attempt}.xml`;
    try {
      const dump = await runAdb(serial, ["shell", "uiautomator", "dump", path], {
        timeout: 8_000,
        signal,
        lane: "interactive",
        execText,
      });
      throwIfAborted();
      if (!adbSucceeded(dump)) {
        lastError = adbCommandFailure("uiautomator dump", dump);
        continue;
      }
      const result = await runAdb(serial, ["shell", "cat", path], {
        maxBuffer: 64 * 1024 * 1024,
        timeout: 8_000,
        signal,
        lane: "interactive",
        execText,
      });
      throwIfAborted();
      if (adbSucceeded(result)) return result.stdout;
      lastError = adbCommandFailure("uiautomator dump read", result);
    } finally {
      // The dump holds on-screen text in shared storage. Remove it on every
      // exit, including an abort (so no session signal here); the device
      // session's drain waits for this before shutdown.
      await runAdb(serial, ["shell", "rm", "-f", path], {
        timeout: CLEANUP_TIMEOUT_MS,
        lane: "interactive",
        execText,
      }).catch(() => {});
    }
  }
  throw lastError ?? new CommandFailureError("adb-failed", "uiautomator dump failed");
}

export async function getAccessibilitySnapshot(
  serial: string,
  dependencies: AccessibilityDependencies = {},
): Promise<AccessibilitySnapshot> {
  const xml = await dumpXml(serial, dependencies);
  return {
    ok: true,
    capturedAt: new Date().toISOString(),
    nodes: parseAccessibilityXml(xml),
  };
}

const NODE_TAG_RE = /<node\b[^>]*>/g;
const NODE_ATTR_RE = /([^\s=]+)="([^"]*)"/g;
const BOUNDS_RE = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/;

function parseDigits(text: string): number {
  let value = 0;
  for (let i = 0; i < text.length; i++) value = value * 10 + (text.charCodeAt(i) - 48);
  return value;
}

function isXmlWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

export function parseAccessibilityXml(xml: string): AccessibilityNode[] {
  const nodes: AccessibilityNode[] = [];
  let index = 0;
  let tag: RegExpExecArray | null;
  while ((tag = NODE_TAG_RE.exec(xml)) !== null) {
    let text = "";
    let contentDescription = "";
    let resourceId = "";
    let className = "";
    let packageName = "";
    let clickable = false;
    let enabled = false;
    let password = false;
    let checkable = false;
    let checked = false;
    let selected = false;
    let focused = false;
    let boundsValue: string | undefined;
    NODE_ATTR_RE.lastIndex = 0;
    let attr: RegExpExecArray | null;
    while ((attr = NODE_ATTR_RE.exec(tag[0])) !== null) {
      // Attributes must follow whitespace; a value glued to the previous one
      // (`text="a"text="b"`) is not a new attribute, so the first one wins.
      if (!isXmlWhitespace(tag[0].charCodeAt(attr.index - 1))) continue;
      const [, name, value] = attr;
      switch (name) {
        case "text":
          text = decodeXml(value);
          break;
        case "bounds":
          boundsValue = value;
          break;
        case "class":
          className = decodeXml(value);
          break;
        case "package":
          packageName = decodeXml(value);
          break;
        case "clickable":
          clickable = value === "true";
          break;
        case "enabled":
          enabled = value === "true";
          break;
        case "password":
          password = value === "true";
          break;
        case "checkable":
          checkable = value === "true";
          break;
        case "checked":
          checked = value === "true";
          break;
        case "selected":
          selected = value === "true";
          break;
        case "focused":
          focused = value === "true";
          break;
        case "resource-id":
          resourceId = decodeXml(value);
          break;
        case "content-desc":
          contentDescription = decodeXml(value);
          break;
      }
    }
    if (boundsValue !== undefined) {
      const bounds = boundsValue.match(BOUNDS_RE);
      if (bounds) {
        const left = parseDigits(bounds[1]!);
        const top = parseDigits(bounds[2]!);
        const right = parseDigits(bounds[3]!);
        const bottom = parseDigits(bounds[4]!);
        if (right > left && bottom > top) {
          nodes.push({
            id: `${index++}`,
            text: password ? "" : text,
            contentDescription: password ? "" : contentDescription,
            resourceId,
            className,
            packageName,
            clickable,
            enabled,
            ...(checkable && { checked }),
            ...(selected && { selected }),
            ...(focused && { focused }),
            bounds: { left, top, right, bottom },
          });
        }
      }
    }
  }
  return nodes;
}
