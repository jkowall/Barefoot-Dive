import { expect, test, type Page } from "@playwright/test";
import { choose, editInputs, openRows, openSettings } from "./choose";

async function acceptSafety(page: Page) {
  await page.getByRole("button", { name: /understand and accept/i }).click();
}

async function useFeet(page: Page) {
  await openSettings(page);
  await choose(page.getByRole("group", { name: "Depth and distance" }), "Feet");
  await page.getByRole("button", { name: "Done" }).click();
}

async function createOxygenDecoWithSwitch20ft(page: Page) {
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("textbox", { name: "Cylinder name" }).fill("Oxygen stage");
  await page.getByRole("textbox", { name: "Gas name" }).fill("Oxygen");
  await page.getByRole("spinbutton", { name: "O₂ (%)" }).fill("100");
  await page.getByRole("spinbutton", { name: "He (%)" }).fill("0");
  await page.getByRole("spinbutton", { name: "Maximum PPO₂ (bar)" }).fill("1.6");
  await page.getByLabel("Cylinder role").selectOption("deco");
  const switchDepth = page.getByRole("spinbutton", { name: /Switch depth/ });
  await expect(switchDepth).toBeVisible();
  await switchDepth.fill("20");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.getByRole("heading", { name: "Oxygen stage" })).toBeVisible();
  await expect(page.getByText(/Switch 20 ft/)).toBeVisible();
}

function oxygenSwitchDepth(page: Page) {
  return page
    .locator(".bf-gas-editor")
    .filter({ has: page.getByLabel("Oxygen cylinder source", { exact: true }) })
    .getByRole("spinbutton", { name: /Switch depth/ });
}

test("choosing an Oxygen Tank Bank cylinder fills Plan deco switch depth at 20 ft", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await createOxygenDecoWithSwitch20ft(page);
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await openRows(page);
  const switchDepth = oxygenSwitchDepth(page);
  // Default oxygen is already 20 ft; move it away so the Tank Bank copy is observable.
  await switchDepth.fill("70");
  await expect(switchDepth).toHaveValue("70");
  await page.getByLabel("Oxygen cylinder source", { exact: true }).selectOption({ label: "Oxygen stage · Oxygen" });
  await expect(switchDepth).toHaveValue("20");

  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Current$/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Calculation diagnostics" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Calculated plan" })).toBeVisible();
});

test("choosing the same cylinder for a Cave deco gas fills 20 ft", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await createOxygenDecoWithSwitch20ft(page);
  await page.getByRole("button", { name: "Cave", exact: true }).first().click();
  await openRows(page);
  const switchDepth = oxygenSwitchDepth(page);
  await switchDepth.fill("70");
  await page.getByLabel("Oxygen cylinder source", { exact: true }).selectOption({ label: "Oxygen stage · Oxygen" });
  await expect(switchDepth).toHaveValue("20");
});

test("editing Tank Bank switch depth prompts Update plan and leaves the plan value", async ({ page }) => {
  await page.clock.install();
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await createOxygenDecoWithSwitch20ft(page);
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await openRows(page);
  const switchDepth = oxygenSwitchDepth(page);
  await switchDepth.fill("70");
  await page.getByLabel("Oxygen cylinder source", { exact: true }).selectOption({ label: "Oxygen stage · Oxygen" });
  await expect(switchDepth).toHaveValue("20");
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(page.getByRole("status").filter({ hasText: /^Current$/ })).toBeVisible();
  await editInputs(page);

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("spinbutton", { name: /Switch depth/ }).fill("10");
  await page.getByRole("button", { name: "Save cylinder" }).click();

  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await expect(page.getByRole("status").filter({ hasText: /^Source changed$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Update plan" })).toBeVisible();
  await openRows(page);
  await expect(switchDepth).toHaveValue("20");
  await page.clock.fastForward(1_000);
  await expect(page.getByRole("status").filter({ hasText: /^Source changed$/ })).toBeVisible();
  await expect(switchDepth).toHaveValue("20");
});

test("a switch depth deeper than the MOD shows a form error", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("textbox", { name: "Gas name" }).fill("Oxygen");
  await page.getByRole("spinbutton", { name: "O₂ (%)" }).fill("100");
  await page.getByRole("spinbutton", { name: "Maximum PPO₂ (bar)" }).fill("1.6");
  await page.getByLabel("Cylinder role").selectOption("deco");
  await page.getByRole("spinbutton", { name: /Switch depth/ }).fill("70");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.getByRole("listitem").filter({
    hasText: "Switch depth must not be deeper than the MOD at this maximum PPO₂.",
  })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Oxygen stage" })).toHaveCount(0);
});

test("clearing an invalid Tank Bank switch depth removes its stale error before save", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("spinbutton", { name: "O₂ (%)" }).fill("100");
  await page.getByRole("spinbutton", { name: "Maximum PPO₂ (bar)" }).fill("1.6");
  await page.getByLabel("Cylinder role").selectOption("deco");
  const switchDepth = page.getByRole("spinbutton", { name: /Switch depth/ });
  await switchDepth.fill("70");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  const error = page.getByRole("listitem").filter({
    hasText: "Switch depth must not be deeper than the MOD at this maximum PPO₂.",
  });
  await expect(error).toBeVisible();

  await switchDepth.fill("");
  await expect(error).toHaveCount(0);
});

test("choosing an EAN50 bailout Tank Bank cylinder fills the CCR bailout switch depth", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("textbox", { name: "Cylinder name" }).fill("Bailout 50 stage");
  await page.getByRole("textbox", { name: "Gas name" }).fill("EAN50 bailout");
  await page.getByRole("spinbutton", { name: "O₂ (%)" }).fill("50");
  await page.getByRole("spinbutton", { name: "He (%)" }).fill("0");
  await page.getByRole("spinbutton", { name: "Maximum PPO₂ (bar)" }).fill("1.6");
  await page.getByLabel("Cylinder role").selectOption("bailout");
  await page.getByRole("spinbutton", { name: /Switch depth/ }).fill("40");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.getByRole("heading", { name: "Bailout 50 stage" })).toBeVisible();
  await expect(page.getByText(/Switch 40 ft/)).toBeVisible();

  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await choose(page.getByRole("group", { name: "Mode" }), "CCR");
  await openRows(page);

  const switchDepth = page
    .locator(".bf-gas-editor")
    .filter({ has: page.getByLabel("EAN50 bailout cylinder source", { exact: true }) })
    .getByRole("spinbutton", { name: /Switch depth/ });
  // Default EAN50 bailout switch is 70 ft; move it so the Tank Bank copy is observable.
  await switchDepth.fill("70");
  await expect(switchDepth).toHaveValue("70");
  await page.getByLabel("EAN50 bailout cylinder source", { exact: true }).selectOption({
    label: "Bailout 50 stage · EAN50 bailout",
  });
  await expect(switchDepth).toHaveValue("40");
});

test("a switch depth with an uncalculable MOD shows a form error", async ({ page }) => {
  await page.goto("/");
  await acceptSafety(page);
  await useFeet(page);

  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("textbox", { name: "Gas name" }).fill("Air bailout");
  await page.getByRole("spinbutton", { name: "O₂ (%)" }).fill("21");
  await page.getByRole("spinbutton", { name: "Maximum PPO₂ (bar)" }).fill("0.1");
  await page.getByLabel("Cylinder role").selectOption("bailout");
  await page.getByRole("spinbutton", { name: /Switch depth/ }).fill("20");
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await expect(page.getByRole("listitem").filter({
    hasText: "Switch depth cannot be validated without a calculable MOD at this maximum PPO₂.",
  })).toBeVisible();
  await expect(page.getByRole("heading", { name: /bailout/i })).toHaveCount(0);
});
