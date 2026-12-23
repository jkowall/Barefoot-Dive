/**
 * Whether the diver was shown what syncing does before the sign-in this tab comes back from. Only then
 * does sync start by itself. It counts for that sign-in alone, since somebody else may be next on
 * this browser. Anyone else signed in reads it first, beside a button that starts it.
 */
const NOTICE_KEY = "barefoot-planner:sync-notice-shown";

/** Called as the page is left for the provider, and not before: until then the diver can still stay. */
export function keepSyncNotice(shown: boolean): void {
  try {
    if (shown) sessionStorage.setItem(NOTICE_KEY, "true");
    else sessionStorage.removeItem(NOTICE_KEY);
  } catch {
    // The diver is asked to start it then.
  }
}

/** Answers once: the next sign-in shows the notice again. */
export function takeSyncNoticeSeen(): boolean {
  try {
    const seen = sessionStorage.getItem(NOTICE_KEY) === "true";
    sessionStorage.removeItem(NOTICE_KEY);
    return seen;
  } catch {
    return false;
  }
}
