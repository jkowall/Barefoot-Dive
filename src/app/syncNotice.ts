/**
 * Whether the diver was shown what syncing does, before they signed in on this device. Only then does
 * sync start by itself. Somebody signed in already reads it first, beside a button that starts it.
 */
const NOTICE_KEY = "barefoot-planner:sync-notice-shown";

export function hasSeenSyncNotice(): boolean {
  try {
    return localStorage.getItem(NOTICE_KEY) === "true";
  } catch {
    return false;
  }
}

export function storeSyncNoticeSeen(): void {
  try {
    localStorage.setItem(NOTICE_KEY, "true");
  } catch {
    // The diver is asked to start it then.
  }
}
