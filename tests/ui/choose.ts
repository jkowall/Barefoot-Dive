import type { Locator, Page } from "@playwright/test";

/** Clicks the visible option. The shared design's radio input is a 1 px box behind its label, so clicking the input itself can land on either. */
export function choose(scope: Page | Locator, name: string): Promise<void> {
  const page = "page" in scope ? scope.page() : scope;
  return scope.locator("label").filter({ has: page.getByRole("radio", { name, exact: true }) }).click();
}

/** Settings opens from the profile menu, on the button with the initials. */
export async function openSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^Menu/ }).click();
  await page.getByRole("dialog", { name: "Menu" }).getByRole("button", { name: "Settings", exact: true }).click();
}
