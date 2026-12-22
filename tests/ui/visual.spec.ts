import { expect, test, type Page } from "@playwright/test";
import { moreAction, openRows } from "./choose";

async function prepareLongCapture(page: Page) {
  const mobileStyles = (page.viewportSize()?.width ?? 900) < 900
    ? ".bf-nav--bottom { position: static !important; } .bf-content, .bf-app-footer { padding-bottom: 1.5rem !important; }"
    : "";
  await page.addStyleTag({ content: `
    .bf-topbar { position: static !important; }
    .bf-plan-context { position: static !important; }
    ${mobileStyles}
  ` });
  await page.evaluate(() => window.scrollTo(0, 0));
}

test("plan workspace visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Plan", exact: true })).toBeVisible();
  await prepareLongCapture(page);
  await expect(page).toHaveScreenshot(`plan-${testInfo.project.name}.png`, { fullPage: true });
});

test("calculated plan output visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Calculate plan" }).click();
  const results = page.getByRole("region", { name: "Calculated plan" });
  await expect(results).toBeVisible();
  await prepareLongCapture(page);
  await expect(results).toHaveScreenshot(`plan-results-${testInfo.project.name}.png`);
});

test("selected profile scrubber visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Calculate plan" }).click();
  const graph = page.getByRole("slider", { name: "Primary profile timeline" });
  await expect(graph).toBeVisible();
  await prepareLongCapture(page);
  await graph.scrollIntoViewIfNeeded();
  const bounds = await graph.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(bounds!.x + bounds!.width * .68, bounds!.y + bounds!.height * .5);
  await expect.poll(async () => Number(await graph.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
  const panel = graph.locator("xpath=ancestor::section[contains(@class, 'bf-panel')][1]");
  await expect(panel).toHaveScreenshot(`profile-selected-${testInfo.project.name}.png`);
});

test("unavailable Tank Bank source visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await page.getByRole("button", { name: "Use", exact: true }).click();
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await moreAction(page, "Archive");
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  const editor = page.locator(".bf-gas-editor").filter({ has: page.getByRole("alert") });
  await expect(editor).toBeVisible();
  await prepareLongCapture(page);
  await expect(editor).toHaveScreenshot(`plan-source-unavailable-${testInfo.project.name}.png`);
});

test("Tank Bank cylinder shared by two Plan gases visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await openRows(page);
  await page.getByLabel("Oxygen cylinder source", { exact: true }).selectOption({ label: "New cylinder · Air" });
  const includeOxygen = page.getByRole("checkbox", { name: "Include Air in plan" });
  await includeOxygen.uncheck();
  const bottomSource = page.getByLabel("Tx18/45 cylinder source", { exact: true });
  await bottomSource.selectOption({ label: "New cylinder · Air" });
  await includeOxygen.check();
  await expect(page.getByRole("status").filter({ hasText: /^Cylinder shared$/ })).toBeVisible();
  const editor = page.locator(".bf-gas-editor").filter({ has: bottomSource });
  await prepareLongCapture(page);
  // Keep the pointer off the editor so no field is captured in its hover state.
  await page.mouse.move(0, 0);
  await expect(editor).toHaveScreenshot(`plan-source-shared-${testInfo.project.name}.png`);
});

test("cave workspace visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Cave", exact: true })).toBeVisible();
  await prepareLongCapture(page);
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(`cave-${testInfo.project.name}.png`, { fullPage: true });
});

test("shared Tank Bank cylinder on a Cave route leg visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await openRows(page);
  const leg = page.locator(".bf-route-editor").first();
  // A record another active gas uses is not offered, so the oxygen gas takes it first and is switched off
  // while the bottom gas takes it too.
  await page.getByLabel("Oxygen cylinder source").selectOption({ label: "New cylinder · Air" });
  await leg.getByRole("checkbox", { name: "New cylinder", exact: true }).uncheck();
  const includeOxygen = page.getByRole("checkbox", { name: "Include Air in plan" });
  await includeOxygen.uncheck();
  await page.getByLabel("Tx18/45 cylinder source").selectOption({ label: "New cylinder · Air" });
  await includeOxygen.check();
  await expect(leg.getByRole("checkbox", { name: "New cylinder", exact: true })).toBeChecked({ indeterminate: true });
  await expect(leg.getByRole("checkbox", { name: "New cylinder", exact: true })).toBeDisabled();
  await prepareLongCapture(page);
  // Keep the pointer off the leg so no field is captured in its hover state.
  await page.mouse.move(0, 0);
  await expect(leg).toHaveScreenshot(`cave-route-shared-${testInfo.project.name}.png`);
});

test("calculated cave output visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await page.getByRole("button", { name: "Calculate cave plan" }).click();
  const results = page.getByRole("region", { name: "Calculated cave plan" });
  await expect(results).toBeVisible();
  await prepareLongCapture(page);
  await page.mouse.move(0, 0);
  await expect(results).toHaveScreenshot(`cave-results-${testInfo.project.name}.png`);
});

test("gas not set on an edited Cave route leg visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await openRows(page);
  const leg = page.locator(".bf-route-editor").first();
  await leg.getByRole("checkbox", { name: "Oxygen cylinder", exact: true }).uncheck();
  await page.getByRole("button", { name: "Add deco gas" }).click();
  await expect(leg.getByRole("button", { name: "Keep not carried" })).toBeVisible();
  await prepareLongCapture(page);
  // Keep the pointer off the leg so no field is captured in its hover state.
  await page.mouse.move(0, 0);
  await expect(leg).toHaveScreenshot(`cave-route-unset-${testInfo.project.name}.png`);
});

test("Tools library visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Tools", exact: true })).toBeVisible();
  await prepareLongCapture(page);
  await expect(page).toHaveScreenshot(`tools-library-${testInfo.project.name}.png`, { fullPage: true });
});

test("Tools simple result visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await page.getByRole("button", { name: /^MOD/ }).click();
  await expect(page.getByRole("heading", { name: "Result", exact: true })).toBeVisible();
  await prepareLongCapture(page);
  await expect(page).toHaveScreenshot(`tools-result-${testInfo.project.name}.png`, { fullPage: true });
});

test("Tools emergency result visual baseline", async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await page.getByRole("button", { name: /^Emergency Gas/ }).click();
  await expect(page.getByText("Live result", { exact: true })).toBeVisible();
  await expect(page.getByText("Required gas", { exact: true })).toBeVisible();
  await prepareLongCapture(page);
  await expect(page).toHaveScreenshot(`tools-emergency-${testInfo.project.name}.png`, { fullPage: true });
});
