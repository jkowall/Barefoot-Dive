import { expect, test, type Page } from "@playwright/test";
import { openSettings } from "./choose";

const menu = (page: Page) => page.getByRole("dialog", { name: "Menu" });
const menuButton = (page: Page) => page.getByRole("button", { name: /^Menu/ });

for (const [size, viewport] of [["phone", { width: 375, height: 812 }], ["tablet", { width: 768, height: 1024 }], ["desktop", { width: 1440, height: 900 }]] as const) {
  test.describe(size, () => {
    test.use({ viewport });
    test.beforeEach(async ({ page }) => {
      await page.goto("/");
      await page.getByRole("button", { name: /understand and accept/i }).click();
    });

    test("takes an optional name, shows its initials, and keeps it on the device", async ({ page }) => {
      await expect(page.getByRole("button", { name: "Menu", exact: true })).toHaveText("");
      await menuButton(page).click();
      await menu(page).getByRole("button", { name: "Add your name" }).click();
      await expect(menu(page)).toBeHidden();
      const name = page.getByRole("dialog", { name: "Settings" }).getByLabel("Your name");
      await expect(name).toBeFocused();
      await expect(page.getByText("It stays on this device and is never synced or sent.")).toBeVisible();
      await name.fill("Sam de la Rivera");
      await page.getByRole("button", { name: "Done" }).click();
      await expect(menuButton(page)).toBeFocused();
      await expect(page.getByRole("button", { name: "Menu, Sam de la Rivera" })).toHaveText("SR");
      await page.reload();
      await expect(menuButton(page)).toHaveText("SR");
      await openSettings(page);
      // On a phone Done is below the fold, so Settings opens at its start with the focus on its title.
      const settings = page.getByRole("dialog", { name: "Settings" });
      await expect(size === "phone" ? settings.getByRole("heading", { name: "Settings" }) : settings.getByRole("button", { name: "Done" })).toBeFocused();
      expect(await settings.evaluate((dialog) => dialog.scrollTop)).toBe(0);
      await name.fill("");
      await page.getByRole("button", { name: "Done" }).click();
      await expect(menuButton(page)).toHaveText("");
      expect(await page.evaluate(() => localStorage.getItem("barefoot-dive:diver-name"))).toBeNull();
    });

    test("closes three ways, gives the focus back, and makes no request", async ({ page }) => {
      await page.evaluate(async () => { await navigator.serviceWorker.ready; });
      await page.waitForLoadState("networkidle");
      const requests: string[] = [];
      page.on("request", (request) => { if (!new URL(request.url()).pathname.endsWith(".webp")) requests.push(request.url()); });
      await menuButton(page).click();
      await page.keyboard.press("Escape");
      await expect(menu(page)).toBeHidden();
      await expect(menuButton(page)).toBeFocused();
      await menuButton(page).click();
      await menu(page).getByRole("button", { name: "Close" }).click();
      await expect(menuButton(page)).toBeFocused();
      await menuButton(page).click();
      await page.mouse.click(viewport.width / 2, 8);
      await expect(menu(page)).toBeHidden();
      await expect(menuButton(page)).toBeFocused();
      expect(requests).toEqual([]);
    });

    test("fits the screen and links to support and the other Barefoot apps", async ({ page }) => {
      await menuButton(page).click();
      await expect(menu(page).getByRole("link", { name: "Report an issue (opens in a new tab)" })).toHaveAttribute("rel", "noopener noreferrer");
      let apps = menu(page);
      if (size === "desktop") {
        await expect(menu(page).getByRole("link", { name: /^Barefoot/ })).toHaveCount(0);
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Barefoot apps" }).click();
        apps = page.getByRole("dialog", { name: "Barefoot apps" });
      } else await expect(page.getByRole("button", { name: "Barefoot apps" })).toHaveCount(0);
      const box = (await apps.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      await expect(apps.getByText("This app")).toBeVisible();
      for (const [name, href] of [["Barefoot Choptima", "https://choptima.barefootdive.app/"], ["Barefoot Blender", "https://trimix-blender.com/"]] as const) {
        const link = apps.getByRole("link", { name: `${name} (opens in a new tab)` });
        await expect(link).toHaveAttribute("href", href);
        await expect(link).toHaveAttribute("rel", "noopener noreferrer");
        await expect(link).toHaveAttribute("target", "_blank");
      }
      await expect(apps.getByRole("link", { name: /Barefoot Planner/ })).toHaveCount(0);
    });
  });
}

test("the app badges show offline", async ({ page, context }) => {
  await page.goto("/");
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.reload();
  await context.setOffline(true);
  await page.reload();
  await page.getByRole("button", { name: /understand and accept/i }).click();
  await page.getByRole("button", { name: "Barefoot apps" }).click();
  await expect.poll(() => page.getByRole("dialog", { name: "Barefoot apps" }).locator("img").evaluateAll((images) => images.map((image) => (image as HTMLImageElement).naturalWidth > 0))).toEqual([true, true, true]);
});
