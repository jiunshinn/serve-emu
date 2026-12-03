import { describe, expect, test } from "bun:test";
import {
  isAbnormalExit,
  procExitDetail,
  terminalTransitionAllowed,
} from "../src/session-status.ts";

describe("terminalTransitionAllowed", () => {
  test.each([
    ["streaming", "stopped", true],
    ["streaming", "error", true],
    ["stopped", "error", true],
    ["stopped", "stopped", false],
    ["error", "error", false],
    ["error", "stopped", false],
  ] as const)("%s → %s = %s", (current, next, allowed) => {
    expect(terminalTransitionAllowed(current, next)).toBe(allowed);
  });
});

describe("isAbnormalExit", () => {
  test.each([
    [null, "SIGKILL", true],
    [null, "SIGSEGV", true],
    [0, "SIGTERM", true],
    [1, null, true],
    [139, null, true],
    [0, null, false],
    [null, null, false],
  ] as const)("code %s signal %s = %s", (code, signal, abnormal) => {
    expect(isAbnormalExit(code, signal)).toBe(abnormal);
  });
});

describe("procExitDetail", () => {
  test.each([
    [null, "SIGKILL", "scrcpy exited with code null signal SIGKILL", { signal: "SIGKILL" }],
    [139, null, "scrcpy exited with code 139 signal null", { exitCode: 139 }],
    [137, "SIGKILL", "scrcpy exited with code 137 signal SIGKILL", { exitCode: 137, signal: "SIGKILL" }],
  ] as const)("code %s signal %s", (code, signal, reason, meta) => {
    const d = procExitDetail(code, signal);
    expect(d.code).toBe("process-exit");
    expect(d.reason).toBe(reason);
    expect(d.meta).toEqual(meta);
  });
});
