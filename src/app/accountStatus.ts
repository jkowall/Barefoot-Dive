import { useCallback, useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { ACCOUNT, createAccountClient } from "../auth";

/** What the profile menu knows of the account: nothing at all while accounts are off. */
export type AccountStatus = "off" | "unknown" | "signed-in" | "signed-out";

/** Says that this device has heard accounts are on, so that the menu's row is there offline too. */
const SEEN_KEY = "barefoot-dive:accounts-on";

export function hasSeenAccounts(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "true";
  } catch {
    return false;
  }
}

function storeSeen(seen: boolean): void {
  try {
    if (seen) localStorage.setItem(SEEN_KEY, "true");
    else localStorage.removeItem(SEEN_KEY);
  } catch {
    // Only the row's place while offline is lost.
  }
}

/** The row's second line. Nothing while the state is not known. */
export function accountRowValue(status: AccountStatus): string | undefined {
  return status === "signed-in" ? ACCOUNT.valueSignedIn : status === "signed-out" ? ACCOUNT.valueSignedOut : undefined;
}

/**
 * Asks the server once, as the website opens, whether accounts are on, and only then who is signed
 * in. Opening the menu asks nothing. The Account dialog reports what it reads through the second
 * value; when it is open from the start, `dialogAsks`, nothing is asked twice. The native apps have
 * no accounts, so they never ask.
 */
export function useAccountStatus(dialogAsks: boolean): readonly [AccountStatus, (status: AccountStatus) => void] {
  const [status, setStatus] = useState<AccountStatus>(() => (!Capacitor.isNativePlatform() && hasSeenAccounts() ? "unknown" : "off"));
  const report = useCallback((next: AccountStatus) => {
    if (next !== "unknown") storeSeen(next !== "off");
    // Not knowing is no news about a row that is there, or about one that is not.
    setStatus((current) => (next === "unknown" && current === "off" ? current : next));
  }, []);
  const [asks] = useState(!dialogAsks && !Capacitor.isNativePlatform());
  useEffect(() => {
    if (!asks) return;
    let current = true;
    const client = createAccountClient();
    void (async () => {
      const { accounts } = await client.health();
      if (!current || accounts === "no-answer") return;
      if (accounts === "off") return report("off");
      const session = await client.session();
      if (!current) return;
      storeSeen(true);
      setStatus(!session.ok ? "unknown" : session.value.signedIn ? "signed-in" : "signed-out");
    })();
    return () => { current = false; };
  }, [asks, report]);
  return [status, report];
}
