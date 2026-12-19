import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";

test("Agent verifies a tap and discards the selected target on device switch", async ({ page, request }) => {
  await request.post("/__test/control", { data: { clear: true } });
  const { serial } = await (await request.get("/health")).json();
  const other = serial === "device-a" ? "device-b" : "device-a";
  await page.goto("/");
  await expect(page.locator("header .meta")).toContainText("streaming");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agent controls" });
  const read = panel.getByRole("button", { name: "Read screen" });
  const filter = panel.getByRole("searchbox", { name: "Filter elements" });
  const tap = panel.getByRole("button", { name: "Tap @2", exact: true });

  await expect(filter).toHaveCount(0);
  await panel.getByRole("button", { name: "Record flow" }).click();
  await read.click();
  await expect(panel.getByRole("button", { name: /Orders/ })).toBeVisible();
  await filter.fill("open");
  await expect(panel.getByRole("button", { name: /Orders/ })).toHaveCount(0);
  await panel.getByRole("button", { name: /Open order/ }).click();
  await panel.getByLabel("Expected screen text").fill("Orders");
  await tap.click();
  await expect(panel.getByRole("status")).toContainText("already visible");
  await expect(panel.getByText(/Recording stopped/)).toHaveCount(0);
  await read.click();
  await panel.getByRole("button", { name: /Open order/ }).click();
  await panel.getByLabel("Expected screen text").fill("Order details");
  await tap.click();
  await expect(panel.getByRole("status")).toContainText("Found the expected text.");
  await expect(panel.getByRole("button", { name: /Order details/ })).toBeVisible();
  const toggle = page.getByRole("button", { name: "Agent", exact: true });
  await toggle.click();
  await toggle.click();
  await expect(panel.getByRole("button", { name: "Save flow (1)" })).toBeVisible();
  await read.click();
  await panel.getByRole("button", { name: /Close order/ }).click();
  await expect(tap).toBeEnabled();

  await page.locator(".device-row").filter({ hasText: other }).locator(".device-row-main").click();
  await expect(page.locator(".device-row.current")).toContainText(other);
  await expect(read).toBeVisible();
  await expect(tap).toHaveCount(0);
  await expect(filter).toHaveCount(0);
  await expect(panel.getByText(/Recording stopped/)).toBeVisible();
  const download = page.waitForEvent("download");
  await panel.getByRole("button", { name: "Save flow (1)" }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe("agent-flow.json");
  expect(JSON.parse(await readFile(await saved.path(), "utf8"))).toEqual({
    version: 1,
    steps: [{
      packageName: "com.example.orders", action: { type: "tap", role: "Button", name: "Open order" },
      waitFor: { textContains: "Order details" },
    }],
  });
});

test("Agent keeps an uncertain action out of the flow and pauses recording", async ({ page, request }) => {
  await request.post("/__test/control", { data: { clear: true } });
  await page.goto("/");
  await expect(page.locator("header .meta")).toContainText("streaming");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agent controls" });
  await panel.getByRole("button", { name: "Record flow" }).click();
  await panel.getByRole("button", { name: "Read screen" }).click();
  await panel.getByRole("button", { name: /Open order/ }).click();
  await panel.getByRole("button", { name: "Tap @2" }).click();
  await expect(panel.getByRole("status")).toContainText("The screen changed.");
  await page.route("**/api/agent/act", (route) => route.fulfill({
    json: { ok: true, dispatched: true, verification: "timeout", elapsedMs: 10, observation: null },
  }));
  await panel.getByRole("button", { name: "Back", exact: true }).click();
  await expect(panel.getByRole("status")).toContainText("Verification timed out.");
  await expect(panel.getByText(/Recording stopped/)).toBeVisible();
  await panel.getByRole("button", { name: "Read screen" }).click();
  await expect(panel.getByRole("button", { name: "Back", exact: true })).toBeDisabled();
  await expect(panel.getByRole("button", { name: "Save flow (1)" })).toBeEnabled();
});
