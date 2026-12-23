import { describe, expect, it } from "vitest";
import page from "../public/privacy/index.html?raw";
import viteConfig from "../vite.config.ts?raw";

describe("the privacy page", () => {
  const text = page.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  it("says what the account covers, what syncs, and what never does", () => {
    expect(text).toContain("Planner, Choptima, and Blender");
    expect(text).toContain("cylinders, saved plans, and unit settings");
    expect(text).toContain("It is never synced or sent.");
    expect(text).toContain("Sync is not a backup.");
    expect(text).toContain("deletes the account for all three apps");
  });
  it("holds no dash and no address of a person, and needs nothing the site's policy blocks", () => {
    expect(text).not.toMatch(/[\u2013\u2014]/);
    expect(page).not.toContain("mailto:");
    expect(page).not.toMatch(/<script|<style|style=/);
  });
  it("is never answered with the app by the service worker", () => {
    expect(viteConfig).toContain("/^\\/(api|privacy)(\\/|$)/");
  });
});
