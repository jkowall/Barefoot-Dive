/**
 * When this tab syncs (documentation/sync.md). It starts once the diver has signed
 * in: until then storage names no account, and no request is made.
 * From then on it syncs when the app opens, after a write, when the app comes back into view or
 * online, every minute in view, and when asked. One tab at a time: the others find the lock
 * taken and try again. The caller supplies the lock, the account's session, and what to do when
 * records change, so this file touches neither the browser nor app state.
 */
import type { AccountClient } from "../auth";
import type { RecordKey } from "../storage/database";
import type { SyncCall } from "./call";
import { runSync, type SyncResult, type SyncStore } from "./run";

/** How the last sync ended. `other-account` waits for the diver; the rest go on by themselves. */
export type SyncOutcome = SyncResult["kind"];

export interface SyncStatus {
  readonly running: boolean;
  readonly outcome?: SyncOutcome;
}

/** Runs the work while no other tab syncs. `wait`: until it can, else `busy` at once when another tab does. */
export type Exclusive = <T>(work: () => Promise<T>, wait: boolean) => Promise<T | "busy">;

export interface SyncServiceOptions {
  readonly store: SyncStore;
  readonly call: SyncCall;
  readonly session: AccountClient["session"];
  readonly exclusive: Exclusive;
  /** Stored records changed: this tab and the others read again. */
  readonly changed: (keys: readonly RecordKey[]) => Promise<void>;
  /** This device has a new account to sync with. */
  readonly started: () => void;
  /** What waits or is held may have changed, records or not. */
  readonly progress: () => void;
  readonly onStatus: (status: SyncStatus) => void;
  /** Whether the diver can see the app. The regular sync waits until they can. */
  readonly visible: () => boolean;
}

export interface SyncService {
  /** The Account dialog shows this account as signed in. Starts syncing with it on a device that never did; another account than the last one needs `begin`. */
  signedIn(accountId: string): Promise<void>;
  /** The diver chose to sync this device with this account, and with `replace`, to leave the last one. */
  begin(accountId: string, replace: boolean): Promise<void>;
  /** Syncs now, for example because the diver asked. Does nothing on a device that never started. */
  now(): Promise<void>;
  /**
   * Runs `work`, which takes records from this device that only the server brings back, so only right
   * after a sync that finished: the server answers, and this account is still signed in. Syncs again
   * after it. `work` hears in which signing-in it was asked for.
   */
  discard(work: (session: string) => Promise<void>): Promise<void>;
  /** This tab wrote something. Syncs shortly, if anything waits to be sent. */
  written(): void;
  /** The app came into view, or the device came online. */
  returned(): void;
  /** The app is going out of view: what waits goes now, since a timer may not run there. */
  leaving(): void;
  /** The browser signs out: a sync under way applies nothing more. */
  stop(): void;
  /** Ends for good: no timer is left, and a sync under way stops after its call. */
  close(): void;
}

// The same in every Barefoot app.
export const AFTER_WRITE_MS = 1_000;
export const REGULAR_MS = 60_000;
export const BUSY_MS = 10_000;
export const FIRST_RETRY_MS = 30_000;
export const LAST_RETRY_MS = 5 * 60_000;
/** The browser can tell of one return twice: in view, and online. */
export const FRESH_MS = 2_000;

/** Endings that only the diver, or a return to the app, gets past. */
const WAITS_FOR_DIVER: readonly SyncOutcome[] = ["signed-out", "off", "other-account"];
/** Endings a later try gets past by itself, so what the diver agreed to still stands. */
const AGREED_WHILE: readonly SyncOutcome[] = ["offline", "server", "rate-limited", "storage", "clock"];

/** `session`: the signing-in it was said in. Signed out in any tab since, it no longer counts. */
type Consent = { readonly accountId: string; readonly replace: boolean; readonly session: string };
/** Why a sync is tried: something was written, the regular time or a return came, or the diver asked. */
type Reason = "written" | "regular" | "asked";

export function createSyncService(options: SyncServiceOptions): SyncService {
  const { store, call, session, exclusive, changed, started, progress, onStatus, visible } = options;
  // One for what was written and one for the regular sync, so that neither puts the other off.
  const timers = new Map<Reason, ReturnType<typeof setTimeout>>();
  let current: Promise<void> | undefined;
  let writtenMeanwhile = false;
  let failures = 0;
  let finishedAt = Number.NEGATIVE_INFINITY;
  /** When the regular sync is due. Undefined when only the diver, or a return to the app, starts the next. */
  let nextRegularAt: number | undefined;
  let closed = false;
  /** Rises with each `stop`. A sync that began before it is over. */
  let stops = 0;
  let status: SyncStatus = { running: false };
  /** What the diver agreed to and no call could begin yet, as when the server did not answer. */
  let agreed: Consent | undefined;

  function report(next: SyncStatus): void {
    status = next;
    onStatus(next);
  }

  function cancel(reason: Reason): void {
    clearTimeout(timers.get(reason));
    timers.delete(reason);
  }

  function schedule(ms: number, reason: "written" | "regular"): void {
    if (closed) return;
    // Writing on does not put off what an earlier write waits for. The regular time counts from the last sync.
    if (reason === "written" && timers.has(reason)) return;
    cancel(reason);
    timers.set(reason, setTimeout(() => { timers.delete(reason); void attempt(reason); }, ms));
  }

  /**
   * Whether a write is left to what is planned already: the diver has to do something first, or the
   * last try failed and the next one, which sends this too, has its time.
   */
  function writesWait(): boolean {
    return (status.outcome !== undefined && WAITS_FOR_DIVER.includes(status.outcome)) || (failures > 0 && nextRegularAt !== undefined && Date.now() < nextRegularAt);
  }

  function regularIn(ms: number): void {
    nextRegularAt = Date.now() + ms;
    schedule(ms, "regular");
  }

  /** The account to sync with, or why not. Undefined when there is nothing to do and nothing to say. */
  async function accountFor(reason: Reason, consent: Consent | undefined): Promise<{ readonly accountId: string; readonly session: string; readonly known?: string } | SyncStatus | "not-started" | undefined> {
    let overview;
    try {
      overview = await store.overview();
    } catch {
      return { running: false, outcome: "storage" };
    }
    const { state, waiting } = overview;
    if (consent !== undefined && consent.session !== overview.session) {
      agreed = undefined;
      return state === undefined ? "not-started" : { running: false, outcome: "stopped" };
    }
    if (state === undefined && consent === undefined) return "not-started";
    if (reason === "written" && waiting === 0) return undefined;
    if (reason === "regular" && !visible() && waiting === 0) return undefined;
    // The server refuses a call for any account but the one signed in, so one that just went well needs no question first.
    if (reason !== "asked" && consent === undefined && state !== undefined && status.outcome === "done") return { accountId: state.accountId, session: overview.session };
    const signedIn = await session();
    if (!signedIn.ok) {
      const { failure } = signedIn;
      return { running: false, outcome: failure === "unavailable" ? "off" : failure === "signed-out" || failure === "offline" || failure === "rate-limited" ? failure : "server" };
    }
    if (!signedIn.value.signedIn) return { running: false, outcome: "signed-out" };
    const { accountId } = signedIn.value;
    // What the diver agreed to was said of one account. Another tab may have signed in to another since.
    if (consent !== undefined && consent.accountId !== accountId) return { running: false, outcome: "account-changed" };
    if (state !== undefined && state.accountId !== accountId && consent?.replace !== true) {
      try {
        // Storage notes it, so that what is changed from now on waits for the diver's word.
        await store.beginAccount(accountId, false);
      } catch {
        return { running: false, outcome: "storage" };
      }
      return { running: false, outcome: "other-account" };
    }
    return { accountId, session: overview.session, ...(state?.elsewhere === undefined ? {} : { known: state.elsewhere }) };
  }

  async function sync(reason: Reason, given: Consent | undefined): Promise<void> {
    const before = status;
    const began = stops;
    if (given !== undefined) agreed = given;
    const consent = agreed;
    const account = await accountFor(reason, consent);
    // Signed out here meanwhile: nothing is planned, and nothing waits to be said.
    if (closed || stops !== began) return;
    if (account === "not-started") {
      // Whatever was planned was for a sync that never began.
      nextRegularAt = undefined;
      return;
    }
    if (account === undefined) {
      if (nextRegularAt !== undefined && visible()) schedule(Math.max(0, nextRegularAt - Date.now()), "regular");
      return;
    }
    let ended: SyncStatus;
    if ("accountId" in account) {
      // The one that runs every minute says nothing, or a screen reader would hear of it each time.
      if (reason !== "regular" || consent !== undefined) report({ ...before, running: true });
      const result = await exclusive(
        () => runSync({ store, call, accountId: account.accountId, session: account.session, ...(account.known === undefined ? {} : { known: account.known }), replace: consent?.replace ?? false, changed, started, progress, stopped: () => closed || stops !== began }),
        reason === "asked",
      );
      if (result === "busy") {
        // The other tab sends what waits here too, unless it had passed that point.
        if (!closed) report({ ...before, running: false });
        if (stops !== began) return;
        schedule(BUSY_MS, "written");
        regularIn(REGULAR_MS);
        return;
      }
      ended = { running: false, outcome: result.kind };
      if (result.kind === "account-changed" && before.outcome === "done" && !closed && stops === began) {
        // Another account is signed in: now the question is needed.
        report(ended);
        return sync(reason, given);
      }
    } else {
      ended = account;
    }
    // Once a sync began, sync's state says it. A refusal, or another account, is the diver's to answer.
    if (ended.outcome === undefined || !AGREED_WHILE.includes(ended.outcome) || ("accountId" in account && ended.outcome !== "storage")) agreed = undefined;
    if (closed) return;
    report(ended);
    progress();
    settle(ended.outcome);
  }

  /** When to try again by itself, by how this one ended. */
  function settle(outcome: SyncOutcome | undefined): void {
    switch (outcome) {
      case "done":
        failures = 0;
        finishedAt = Date.now();
        regularIn(REGULAR_MS);
        return;
      case "stopped":
        // A sign-out that failed leaves the diver signed in.
        regularIn(REGULAR_MS);
        return;
      case "full":
        // Pages still come, and so does what a full account takes.
        failures = 0;
        regularIn(REGULAR_MS);
        return;
      case "offline":
      case "server":
      case "rate-limited":
      case "storage":
      case "clock":
      case "account-changed":
        // A write during this try planned one of its own, which would pass over the wait.
        cancel("written");
        regularIn(Math.min(FIRST_RETRY_MS * 2 ** failures, LAST_RETRY_MS));
        failures += 1;
        return;
      default:
        // Signed out, switched off, or a question for the diver: a timer would only ask again.
        cancel("written");
        nextRegularAt = undefined;
        return;
    }
  }

  async function attempt(reason: Reason, consent?: Consent): Promise<void> {
    if (closed) return;
    if (current !== undefined) {
      if (reason === "written") {
        writtenMeanwhile = true;
        return current;
      }
      const began = stops;
      await current;
      if (consent !== undefined && stops !== began) return;
      // The one that ran did what the regular one would; what the diver asked for runs after it.
      if (reason === "regular") return;
      return attempt(reason, consent);
    }
    cancel("regular");
    cancel("written");
    const run = sync(reason, consent).finally(() => {
      current = undefined;
      if (writtenMeanwhile && !writesWait()) schedule(AFTER_WRITE_MS, "written");
      writtenMeanwhile = false;
    });
    current = run;
    return run;
  }

  /** Notes at once in which signing-in the diver agrees, and not when their sync has its turn. */
  async function agree(accountId: string, replace: boolean, onlyFirst: boolean): Promise<void> {
    const began = stops;
    const overview = await store.overview().catch(() => undefined);
    if (stops !== began || (onlyFirst && overview?.state !== undefined)) return;
    // Storage that failed is tried as well, and says so. The diver has to ask again then.
    await attempt("asked", overview === undefined ? undefined : { accountId, replace, session: overview.session });
  }

  return {
    // One that ended is tried again: the diver has the dialog open and may have done something about it.
    signedIn: (accountId) => agree(accountId, false, true),
    begin: (accountId, replace) => agree(accountId, replace, false),
    now: () => attempt("asked"),
    async discard(work) {
      const began = stops;
      const overview = await store.overview().catch(() => undefined);
      await attempt("asked");
      if (closed || stops !== began || overview === undefined || (status.outcome !== "done" && status.outcome !== "full")) return;
      try {
        // Another tab can hold it up, and the diver can sign out meanwhile.
        await exclusive(async () => { if (!closed && stops === began) await work(overview.session); }, true);
      } catch {
        report({ running: false, outcome: "storage" });
        settle("storage");
        return;
      }
      if (closed || stops !== began) return;
      await attempt("asked");
    },
    written() {
      if (!writesWait()) schedule(AFTER_WRITE_MS, "written");
    },
    returned() {
      if (Date.now() - finishedAt >= FRESH_MS) void attempt("regular");
      else if (!writesWait()) schedule(AFTER_WRITE_MS, "written");
    },
    leaving() {
      if (!timers.has("written")) return;
      void attempt("written");
    },
    stop() {
      // Also what still waits for a connection to begin.
      agreed = undefined;
      stops += 1;
      // What waits does not go out now. The sign-out can fail, so the regular sync finds out later who is signed in.
      cancel("written");
      regularIn(REGULAR_MS);
      writtenMeanwhile = false;
    },
    close() {
      closed = true;
      cancel("regular");
      cancel("written");
    },
  };
}

const LOCK = "planner-sync";

/** The browser's lock across its tabs. Without one, each call still applies its page whole or not at all. */
export const browserLock: Exclusive = async (work, wait) => {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as { readonly locks?: LockManager }).locks;
  if (locks === undefined) return work();
  return locks.request(LOCK, wait ? {} : { ifAvailable: true }, async (lock) => (lock === null ? ("busy" as const) : work())) as Promise<Awaited<ReturnType<typeof work>> | "busy">;
};
