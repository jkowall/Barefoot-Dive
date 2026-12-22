import { expect, test, type Page } from "@playwright/test";
import { choose } from "./choose";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
});

const token = (page: Page, name: string) => page.evaluate((property) => {
  const probe = document.body.appendChild(document.createElement("i"));
  probe.style.color = `var(${property})`;
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color;
}, name);

test("remembers the Sunlight display and keeps the entered plan", async ({ page }) => {
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-theme", "dark");
  await page.getByRole("spinbutton", { name: "Time at target depth (min)" }).fill("31");
  await page.getByRole("button", { name: "Open settings" }).first().click();
  await choose(page.getByRole("group", { name: "Display", exact: true }), "Sunlight");
  await expect(root).toHaveAttribute("data-theme", "light-hc");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("spinbutton", { name: "Time at target depth (min)" })).toHaveValue("31");
  await page.reload();
  await expect(root).toHaveAttribute("data-theme", "light-hc");
});

test("draws planned stops in the planned color and the ceiling in the text color", async ({ page }) => {
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await expect(page.locator(".bf-profile").first()).toBeVisible();
  await expect(page.locator(".bf-profile__legend-block--deco").first()).toHaveCSS("background-color", await token(page, "--bf-planned"));
  await expect(page.locator(".bf-profile__legend-marker--ceiling").first()).toHaveCSS("background-color", await token(page, "--bf-text"));
});
