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
  const strings = {
    id: selectorString(value.id, "id"),
    text: selectorString(value.text, "text"),
    textContains: selectorString(value.textContains, "textContains"),
    contentDescription: selectorString(value.contentDescription, "contentDescription"),
    contentDescriptionContains: selectorString(
      value.contentDescriptionContains,
      "contentDescriptionContains",
    ),
    resourceId: selectorString(value.resourceId, "resourceId"),
    resourceIdContains: selectorString(value.resourceIdContains, "resourceIdContains"),
    className: selectorString(value.className, "className"),
    packageName: selectorString(value.packageName, "packageName"),
  };
  for (const field of SELECTOR_STRING_FIELDS) {
    if (strings[field] !== undefined) selector[field] = strings[field];
  }
  const clickable = selectorBoolean(value.clickable, "clickable");
  const enabled = selectorBoolean(value.enabled, "enabled");
  const index = selectorIndex(value.index);
  if (clickable !== undefined) selector.clickable = clickable;
  if (enabled !== undefined) selector.enabled = enabled;
  if (index !== undefined) selector.index = index;
  const hasMatcher =
    SELECTOR_STRING_FIELDS.some((field) => selector[field] !== undefined) ||
    selector.clickable !== undefined ||
    selector.enabled !== undefined;
  if (!hasMatcher) throw new Error("selector must include at least one matcher");
  return selector;
}

function matchesSelector(node: AccessibilityNode, selector: AccessibilitySelector): boolean {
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

function isXmlWhitespace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isWordChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function parseBoundsRange(xml: string, start: number, end: number) {
  let pos = xml.indexOf("[", start);
  while (pos !== -1 && pos < end) {
    let i = pos + 1;
    let left = 0;
    const d1 = i;
    while (i < end) {
      const c = xml.charCodeAt(i) - 48;
      if (c < 0 || c > 9) break;
      left = left * 10 + c;
      i++;
    }
    if (i > d1 && i < end && xml.charCodeAt(i) === 44) {
      i++;
      let top = 0;
      const d2 = i;
      while (i < end) {
        const c = xml.charCodeAt(i) - 48;
        if (c < 0 || c > 9) break;
        top = top * 10 + c;
        i++;
      }
      if (
        i > d2 &&
        i + 1 < end &&
        xml.charCodeAt(i) === 93 &&
        xml.charCodeAt(i + 1) === 91
      ) {
        i += 2;
        let right = 0;
        const d3 = i;
        while (i < end) {
          const c = xml.charCodeAt(i) - 48;
          if (c < 0 || c > 9) break;
          right = right * 10 + c;
          i++;
        }
        if (i > d3 && i < end && xml.charCodeAt(i) === 44) {
          i++;
          let bottom = 0;
          const d4 = i;
          while (i < end) {
            const c = xml.charCodeAt(i) - 48;
            if (c < 0 || c > 9) break;
            bottom = bottom * 10 + c;
            i++;
          }
          if (i > d4 && i < end && xml.charCodeAt(i) === 93) {
            return { left, top, right, bottom };
          }
        }
      }
    }
    pos = xml.indexOf("[", pos + 1);
  }
  return null;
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

/** Parse a uiautomator XML dump without requiring a live Android device. */
export function parseAccessibilityXml(xml: string): AccessibilityNode[] {
  const nodes: AccessibilityNode[] = [];
  const xmlLen = xml.length;
  let index = 0;
  let pos = xml.indexOf("<node", 0);
  while (pos !== -1) {
    const afterName = pos + 5;
    if (afterName < xmlLen && isWordChar(xml.charCodeAt(afterName))) {
      pos = xml.indexOf("<node", afterName);
      continue;
    }
    const tagEnd = xml.indexOf(">", afterName);
    if (tagEnd === -1) break;

    let text = "";
    let contentDescription = "";
    let resourceId = "";
    let className = "";
    let packageName = "";
    let clickable = false;
    let enabled = false;
    let boundsStart = -1;
    let boundsEnd = -1;

    let p = afterName;
    while (p < tagEnd) {
      const eq = xml.indexOf('="', p);
      if (eq === -1 || eq >= tagEnd) break;
      const valStart = eq + 2;
      const valEnd = xml.indexOf('"', valStart);
      if (valEnd === -1 || valEnd >= tagEnd) break;
      const lastChar = xml.charCodeAt(eq - 1);
      if (lastChar === 116) {
        const s = eq - 4;
        if (s > p && isXmlWhitespace(xml.charCodeAt(s - 1)) && xml.startsWith("text", s)) {
          if (valEnd > valStart) text = decodeXml(xml.slice(valStart, valEnd));
        }
      } else if (lastChar === 115) {
        const s6 = eq - 6;
        if (s6 > p && isXmlWhitespace(xml.charCodeAt(s6 - 1)) && xml.startsWith("bounds", s6)) {
          boundsStart = valStart;
          boundsEnd = valEnd;
        } else {
          const s5 = eq - 5;
          if (s5 > p && isXmlWhitespace(xml.charCodeAt(s5 - 1)) && xml.startsWith("class", s5)) {
            if (valEnd > valStart) className = decodeXml(xml.slice(valStart, valEnd));
          }
        }
      } else if (lastChar === 101) {
        const s7 = eq - 7;
        if (s7 > p && isXmlWhitespace(xml.charCodeAt(s7 - 1)) && xml.startsWith("package", s7)) {
          if (valEnd > valStart) packageName = decodeXml(xml.slice(valStart, valEnd));
        } else {
          const s9 = eq - 9;
          if (s9 > p && isXmlWhitespace(xml.charCodeAt(s9 - 1)) && xml.startsWith("clickable", s9)) {
            clickable = valEnd - valStart === 4 && xml.startsWith("true", valStart);
          }
        }
      } else if (lastChar === 100) {
        const s7 = eq - 7;
        if (s7 > p && isXmlWhitespace(xml.charCodeAt(s7 - 1)) && xml.startsWith("enabled", s7)) {
          enabled = valEnd - valStart === 4 && xml.startsWith("true", valStart);
        } else {
          const s11 = eq - 11;
          if (s11 > p && isXmlWhitespace(xml.charCodeAt(s11 - 1)) && xml.startsWith("resource-id", s11)) {
            if (valEnd > valStart) resourceId = decodeXml(xml.slice(valStart, valEnd));
          }
        }
      } else if (lastChar === 99) {
        const s12 = eq - 12;
        if (s12 > p && isXmlWhitespace(xml.charCodeAt(s12 - 1)) && xml.startsWith("content-desc", s12)) {
          if (valEnd > valStart) contentDescription = decodeXml(xml.slice(valStart, valEnd));
        }
      }
      p = valEnd + 1;
    }

    if (boundsStart !== -1) {
      const bounds = parseBoundsRange(xml, boundsStart, boundsEnd);
      if (bounds && bounds.right > bounds.left && bounds.bottom > bounds.top) {
        nodes.push({
          id: `${index++}`,
          text,
          contentDescription,
          resourceId,
          className,
          packageName,
          clickable,
          enabled,
          bounds,
        });
      }
    }
    pos = xml.indexOf("<node", tagEnd + 1);
  }
  return nodes;
}
