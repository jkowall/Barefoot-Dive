import type { Page } from "@playwright/test";

/** What the app has stored in its database: each record's values by field name, in no order. */
export async function storedRecords(page: Page, kind: "cylinder" | "savedPlan" | "savedPlanState"): Promise<{ readonly id: string; readonly values: Record<string, unknown> }[]> {
  const rows = await page.evaluate(() => new Promise<unknown>((resolve, reject) => {
    const open = indexedDB.open("barefoot-planner-records");
    open.onerror = () => reject(new Error("no database"));
    open.onsuccess = () => {
      const all = open.result.transaction("rows").objectStore("rows").getAll();
      all.onsuccess = () => { open.result.close(); resolve(all.result); };
    };
  })) as { kind: string; id: string; deleted?: string; fields: Record<string, { x: unknown }> }[];
  return rows
    .filter((row) => row.kind === kind && row.deleted === undefined)
    .map((row) => ({ id: row.id, values: Object.fromEntries(Object.entries(row.fields).map(([name, field]) => [name, field.x])) }));
}

/**
 * Opens the app again in a browser that has no database, where it keeps the records in
 * localStorage as it always did and reads them each time. Only there can a test damage them while
 * the app runs.
 */
export async function withoutDatabase(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", { value: undefined });
    // The page opened before this had a database, and moved the (no) records there.
    localStorage.removeItem("barefoot-dive:records-moved");
  });
  await page.reload();
}
