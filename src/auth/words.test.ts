import { describe, expect, it } from "vitest";
import * as words from "./words";
import { ACCOUNT_OUTCOMES } from "./types";

/** Every string in the Account dialog's words, functions called with a sample argument. */
function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return strings((value as (...args: unknown[]) => unknown)("web"));
  if (Array.isArray(value)) return value.flatMap(strings);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(strings);
  return [];
}

describe("the Account dialog's words", () => {
  const all = strings(words);

  it("hold no em dash or en dash, and no verdict word", () => {
    expect(all.filter((text) => /[\u2013\u2014]/.test(text))).toEqual([]);
    expect(all.filter((text) => /\b(safe|ready|pass(ed)?|good|all clear)\b/i.test(text))).toEqual([]);
  });

  it("never say that signing in backs up or syncs a record", () => {
    // Sync and backup are named only to say signing in does not do them, that records sync when the
    // diver chooses it, and in the delete confirmation, for what the server deletes.
    const mentions = all.filter((text) => /\b(sync|synced|syncs|back(s)? up|backup)\b/i.test(text));
    expect(mentions).toEqual([words.ACCOUNT.holds, words.ACCOUNT.recordsStay, words.ACCOUNT.confirmBody]);
    expect(words.ACCOUNT.recordsStay).toMatch(/^Signing in here does not copy, back up, or sync/);
  });

  it("say in the delete confirmation that it covers all three apps, and that records on this device stay", () => {
    expect(words.ACCOUNT.confirmTitle).toContain("all three apps");
    expect(words.ACCOUNT.confirmBody).toContain("Planner, Choptima, and Blender");
    expect(words.ACCOUNT.confirmBody).toContain("every record that any of the three apps synced");
    expect(words.ACCOUNT.confirmBody).toContain("Records on this device stay");
  });

  it("have one message for every outcome the Worker sends, none of them green", () => {
    for (const outcome of ACCOUNT_OUTCOMES) expect(words.OUTCOME_MESSAGES[outcome].tone).toMatch(/^(info|caution)$/);
  });
});
