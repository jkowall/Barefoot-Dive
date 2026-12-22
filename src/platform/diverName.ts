/** The optional name in Settings. It stays on this device: it is never synced or sent. */
const NAME_KEY = "barefoot-dive:diver-name";
export const DIVER_NAME_MAX_LENGTH = 80;

export function readDiverName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Throws when local storage refuses the write; the name still applies for this session. */
export function storeDiverName(name: string): void {
  if (name.trim() === "") localStorage.removeItem(NAME_KEY);
  else localStorage.setItem(NAME_KEY, name);
}
