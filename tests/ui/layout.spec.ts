import { expect, test, type Page } from "@playwright/test";
import { choose, openRows, openSettings } from "./choose";
import { withoutDatabase } from "./records";

const phone = { width: 390, height: 844 };
const desktop = { width: 1280, height: 900 };

async function open(page: Page, viewport = desktop) {
  await page.setViewportSize(viewport);
  await page.addInitScript(() => localStorage.setItem("barefoot-dive:safety-acknowledged", "true"));
  await page.goto("/");
}
const row = (page: Page, name: string) => page.locator(".bf-fold", { hasText: name });
const planBar = (page: Page) => page.locator(".bf-plan-context");

test("shows one navigation: across the top on wide screens, at the bottom on phones", async ({ page }) => {
  await open(page);
  const nav = page.getByRole("navigation", { name: "Primary navigation" });
  await expect(nav).toHaveCount(1);
  expect((await nav.boundingBox())!.y).toBeLessThan(80);
  await page.setViewportSize(phone);
  await expect(nav).toHaveCount(1);
  const box = (await nav.boundingBox())!;
  expect(box.y + box.height).toBe(phone.height);
  await expect(page.getByRole("button", { name: "Menu", exact: true })).toBeVisible();
});

for (const width of [320, 390, 768, 1280]) {
  test(`fits every page across ${width} px`, async ({ page }) => {
    await open(page, { width, height: 844 });
    for (const name of ["Plan", "Cave", "Tools", "Tank bank", "Saved plans"]) {
      await page.getByRole("button", { name: new RegExp(`^${name}`) }).first().click();
      await openRows(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth), name).toBeLessThanOrEqual(width);
    }
  });
}

test("folds a gas row without losing its values, and works from the keyboard", async ({ page }) => {
  await open(page);
  const ean50 = row(page, "EAN50");
  await expect(ean50).toHaveAttribute("aria-expanded", "false");
  await ean50.focus();
  await page.keyboard.press("Enter");
  await expect(ean50).toHaveAttribute("aria-expanded", "true");
  const oxygen = page.getByRole("spinbutton", { name: "O₂ (%)" }).nth(1);
  await oxygen.fill("49");
  await ean50.click();
  await expect(ean50).toHaveAttribute("aria-expanded", "false");
  await ean50.click();
  await expect(oxygen).toHaveValue("49");
  // Review and back keeps the row open.
  await page.getByRole("button", { name: "Calculate plan" }).click();
  await choose(page.getByRole("group", { name: "Plan workspace" }), "Setup");
  await expect(oxygen).toHaveValue("49");
});

test("does not hide a gas whose cylinder needs an answer", async ({ page }) => {
  await open(page);
  await withoutDatabase(page);
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await row(page, "Oxygen").click();
  await page.getByLabel("Oxygen cylinder source", { exact: true }).selectOption({ label: "New cylinder · Air" });
  await page.locator(".bf-fold[aria-expanded=true]").last().click();
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem("barefoot-dive:tank-bank")!) as { records: unknown[] };
    localStorage.setItem("barefoot-dive:tank-bank", JSON.stringify({ ...stored, records: [] }));
  });
  await page.getByRole("button", { name: "Tools", exact: true }).first().click();
  await page.getByRole("button", { name: "Plan", exact: true }).first().click();
  await expect(page.getByRole("alert").filter({ hasText: "Tank Bank source unavailable." })).toBeVisible();
});

test("offers saving first for a plan with nothing unsafe, and editing first otherwise", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Calculate plan" }).click();
  const results = page.getByRole("region", { name: "Calculated plan" });
  await expect(results).toBeVisible();
  await expect(planBar(page).getByRole("button", { name: "Save snapshot" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Save snapshot" })).toHaveCount(1);
  await choose(page.getByRole("group", { name: "Plan workspace" }), "Setup");
  // A nearly empty cylinder cannot cover the plan.
  await page.getByRole("spinbutton", { name: "Starting pressure (psi)" }).first().fill("600");
  await page.getByRole("button", { name: /^(Update|Review|Calculate) plan$/ }).click();
  await choose(page.getByRole("group", { name: "Plan workspace" }), "Review");
  await expect(planBar(page).getByRole("button", { name: "Edit inputs" })).toBeVisible();
  await expect(results.getByRole("button", { name: "Save snapshot" })).toBeVisible();
});

test("puts a cylinder's other actions behind one button that gives the focus back", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
  await page.getByRole("button", { name: "Add cylinder" }).click();
  await page.getByRole("button", { name: "Save cylinder" }).click();
  const more = page.getByRole("button", { name: "More actions for New cylinder" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
});

test("sets result tiles two across on a phone in both themes", async ({ page }) => {
  await open(page, phone);
  await page.getByRole("button", { name: "Calculate plan" }).click();
  const tiles = page.getByRole("region", { name: "Calculated plan" }).locator(".bf-metric");
  const [a, b, c] = await Promise.all([0, 1, 2].map(async (n) => (await tiles.nth(n).boundingBox())!));
  expect(b!.y).toBe(a!.y);
  expect(c!.y).toBeGreaterThan(a!.y);
  await openSettings(page);
  await choose(page.getByRole("group", { name: "Display" }), "Sunlight");
  await page.getByRole("button", { name: "Done" }).click();
  expect((await tiles.nth(1).boundingBox())!.x).toBe(b!.x);
});

test("keeps the gas switches in place when one changes the plan above them", async ({ page }) => {
  await open(page, phone);
  await page.getByRole("button", { name: "Calculate plan" }).click();
  const include = page.getByRole("region", { name: "Calculated plan" }).getByRole("checkbox", { name: /Oxygen/ });
  await include.scrollIntoViewIfNeeded();
  const before = (await include.boundingBox())!.y;
  await include.uncheck();
  await expect(page.getByRole("status").filter({ hasText: /^Current$/ })).toBeVisible();
  await expect.poll(async () => Math.abs((await include.boundingBox())!.y - before)).toBeLessThan(4);
});

for (const [size, viewport] of [["phone", phone], ["desktop", desktop]] as const) {
  test(`leaves space above a notice that comes before the page title on a ${size}`, async ({ page }) => {
    await open(page, viewport);
    await page.getByRole("button", { name: "Tank bank", exact: true }).first().click();
    await page.getByRole("button", { name: "Add cylinder" }).click();
    await page.getByRole("button", { name: "Save cylinder" }).click();
    await page.getByRole("button", { name: "Use", exact: true }).click();
    const notice = page.getByRole("status").filter({ hasText: "Plan started" });
    await page.evaluate(() => scrollTo(0, 0));
    const box = (await notice.boundingBox())!;
    const topRow = await page.locator(".bf-topbar").boundingBox();
    expect(box.y - (topRow ? topRow.y + topRow.height : 0)).toBeGreaterThanOrEqual(8);
    const title = (await page.getByRole("heading", { name: "Plan", exact: true }).boundingBox())!;
    expect(title.y - box.y - box.height).toBeGreaterThanOrEqual(8);
  });
}
