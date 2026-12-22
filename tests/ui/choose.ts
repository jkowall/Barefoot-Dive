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

/** Opens every folded row on the page, those inside an opened section included. */
export async function openRows(page: Page): Promise<void> {
  // The app draws once its database is open, which can be after the page has loaded.
  await page.getByRole("main").waitFor();
  const closed = page.locator("[data-fold=closed] .bf-fold");
  while (await closed.count() > 0) await closed.first().click();
}

/** Back from Review to Setup, which every plan can do from the switch in the plan bar. */
export function editInputs(page: Page): Promise<void> {
  return choose(page.getByRole("group", { name: / workspace$/ }), "Setup");
}

/** Presses one of a record's less common actions, behind its "More actions" button. */
export async function moreAction(scope: Page | Locator, name: string): Promise<void> {
  await scope.getByRole("button", { name: /^More actions for/ }).click();
  await scope.getByRole("button", { name, exact: true }).click();
}
