import { describe, expect, it } from "vitest";
import * as words from "./syncWords";

function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value === "function") return strings((value as (...args: unknown[]) => unknown)(2, "x", "invalid"));
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(strings) : [];
}

describe("the words about sync", () => {
  const { fullWords, ...rest } = words;
  const all = [...strings(rest), ...[["cylinder"], ["savedPlan"], []].map(fullWords)];
  it("hold no dash and no verdict", () => {
    expect(all.filter((text) => /[\u2013\u2014]/.test(text))).toEqual([]);
    expect(all.filter((text) => /\b(safe|ready|pass(ed)?|good|all clear|secure)\b/i.test(text))).toEqual([]);
  });
  it("name a backup only to say that sync is none", () => {
    expect(all.filter((text) => /back(s|ed)? ?up/i.test(text))).toEqual([words.SYNC.offerDeletes]);
    expect(words.SYNC.offerDeletes).toMatch(/^Sync is not a backup\./);
  });
});
