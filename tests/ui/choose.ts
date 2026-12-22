import type { Locator, Page } from "@playwright/test";

/** Clicks the visible option. The shared design's radio input is a 1 px box behind its label, so clicking the input itself can land on either. */
export function choose(scope: Page | Locator, name: string): Promise<void> {
  const page = "page" in scope ? scope.page() : scope;
  return scope.locator("label").filter({ has: page.getByRole("radio", { name, exact: true }) }).click();
}
