/**
 * The letters on the menu button: the first of the first name and of the last, as they were
 * typed in Settings. Nothing for a name that is empty. A letter here is what a reader sees
 * as one, so an accent or a flag is never cut in half.
 */
export function initialsOf(name: string | undefined): string {
  const words = (name ?? "").trim().split(/\s+/u).filter((word) => word !== "");
  const ends = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return ends.map((word) => firstCharacter(word ?? "").toLocaleUpperCase()).join("");
}

function firstCharacter(word: string): string {
  // A browser without a segmenter takes the first code point.
  if (typeof Intl.Segmenter !== "function") return [...word][0] ?? "";
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(word)) return segment;
  return "";
}
