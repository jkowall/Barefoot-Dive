import { expect, test, type Locator, type Page } from "@playwright/test";
import { moreAction, openRows } from "./choose";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
});

const metric = (scope: Page | Locator, label: string) =>
  scope.locator(".bf-metric").filter({ has: scope.getByText(label, { exact: true }) });

const textColor = (page: Page) => page.evaluate(() => getComputedStyle(document.body).color);

test("a high PPO₂ result is neutral, not green", async ({ page }) => {
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await page.getByRole("button", { name: /^PPO₂/ }).click();
  await page.getByRole("spinbutton", { name: "Depth (ft)" }).fill("300");
  const value = metric(page, "Oxygen partial pressure");
  await expect(value).toHaveAttribute("data-tone", "default");
  await expect(page.locator(".bf-tool-status")).toHaveText("Live result");
  await expect(page.locator(".bf-tool-status")).toHaveCSS("color", await textColor(page));
});

test("Emergency Gas is neutral when sufficient and red when short", async ({ page }) => {
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await page.getByRole("button", { name: /^Emergency Gas/ }).click();
  await expect(metric(page, "Cylinder check")).toContainText("Sufficient");
  await expect(metric(page, "Cylinder check")).toHaveAttribute("data-tone", "default");
  await expect(metric(page, "Margin")).toHaveAttribute("data-tone", "default");
  await page.getByRole("spinbutton", { name: "Starting pressure (psi)" }).fill("600");
  await expect(metric(page, "Cylinder check")).toContainText("Insufficient");
  await expect(metric(page, "Cylinder check")).toHaveAttribute("data-tone", "danger");
  await expect(metric(page, "Margin")).toHaveAttribute("data-tone", "danger");
});

test("Plan Review shows the reserve margin in neutral text", async ({ page }) => {
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(metric(page, "Safety status")).toHaveAttribute("data-tone", "default");
  const neutral = await textColor(page);
  await expect(page.locator(".bf-plan-status")).toHaveText("Current");
  await expect(page.locator(".bf-plan-status")).toHaveCSS("color", neutral);
  const backGas = page.locator(".bf-ledger tbody tr").first().locator("td").nth(1);
  await expect(backGas).toHaveText("49.3 ft³ above reserve");
  await expect(backGas).toHaveCSS("color", neutral);
});

test("a cylinder that runs into its reserve keeps its red status and no margin", async ({ page }) => {
  await page.getByRole("spinbutton", { name: "Time at target depth (min)" }).fill("45");
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(metric(page, "Safety status")).toHaveAttribute("data-tone", "danger");
  const backGas = page.locator('.bf-ledger tr[data-status="short"]').first().locator("td").nth(1);
  await expect(backGas).toHaveText("Short");
  await expect(backGas).not.toHaveCSS("color", await textColor(page));
});

test("Cave Review statuses are neutral when no error is present", async ({ page }) => {
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await page.getByRole("button", { name: "Calculate cave plan" }).click();
  for (const label of ["Aggregate cave status", "Reserve margin", "Scenario status"]) {
    await expect(metric(page, label)).toHaveAttribute("data-tone", "default");
  }
});

test("delete and remove buttons are neutral with a bin icon", async ({ page }) => {
  await openRows(page);
  const remove = page.getByRole("button", { name: "Remove", exact: true }).first();
  const neutral = await textColor(page);
  await expect(remove).toHaveCSS("color", neutral);
  await expect(remove.locator("svg")).toBeVisible();

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await moreAction(page, "Delete");
  const dialog = page.getByRole("dialog", { name: "Delete this cylinder?" });
  const confirm = dialog.getByRole("button", { name: "Delete cylinder" });
  await expect(confirm).toHaveCSS("color", neutral);
  await expect(confirm.locator("svg")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
});
