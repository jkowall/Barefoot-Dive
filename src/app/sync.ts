/**
 * Connects sync (src/sync) to the app: when this tab syncs, and what the screens show of it. On a
 * device that never started syncing nothing here makes a request. The native apps have no sign-in,
 * so they never sync.
 */
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createAccountClient } from "../auth";
import type { SyncOverview, UnclaimedDeletion } from "../storage/database";
import type { Aside, Library } from "../storage/library";
import { createSyncCall } from "../sync/call";
import { canCompress } from "../sync/compress";
import { browserLock, createSyncService, type SyncService, type SyncStatus } from "../sync/service";
import type { AccountStatus } from "./accountStatus";
import { SYNC } from "./syncWords";

export type Sync = {
  /** Whether this browser can sync at all. */
  readonly supported: boolean;
  readonly status: SyncStatus;
  readonly overview?: SyncOverview;
  /** Whether this device syncs, so that a deletion here reaches the diver's other devices too. */
  readonly syncs: boolean;
  /** Fills made here under a wrong clock, where another device changed the cylinder too. */
  readonly asides: readonly Aside[];
  /** Records of which only a part came here, so that no screen shows them. */
  readonly partial: number;
  /** The diver chose to sync this device with the account shown. `replace`: though it last synced with another. */
  readonly begin: (accountId: string, replace: boolean) => void;
  /** Syncs now. Does nothing on a device that never started. */
  readonly now: () => void;
  /** The browser signs out: a sync under way ends, and applies nothing more. */
  readonly stop: () => Promise<void>;
  /** The diver said that what was changed, or these deletions made, under another account belongs to this one. */
  readonly claim: (accountId: string, what: "changes" | readonly UnclaimedDeletion[]) => void;
  /** The diver said that these, deleted under another account, stay in this one. */
  readonly keepDeleted: (accountId: string, deletions: readonly UnclaimedDeletion[]) => void;
  /** The diver chose between a fill made here under a wrong clock and the one in use. */
  readonly settleAside: (id: string, use: boolean) => void;
};

export function useSync(library: Library | undefined): Sync {
  const [status, setStatus] = useState<SyncStatus>({ running: false });
  const [{ overview, asides, partial }, setShown] = useState<{ readonly overview?: SyncOverview; readonly asides: readonly Aside[]; readonly partial: number }>({ asides: [], partial: 0 });
  const supported = library?.database !== undefined && !Capacitor.isNativePlatform() && canCompress();
  const service = useRef<SyncService>(undefined);

  useEffect(() => {
    if (!supported || library?.database === undefined) return;
    const { database } = library;
    const show = () => { database.overview().then((now) => setShown({ overview: now, asides: library.asides(), partial: library.partial() }), () => undefined); };
    const progress = () => {
      show();
      library.syncChanged();
    };
    const current = createSyncService({
      store: database, call: createSyncCall(), session: createAccountClient().session, exclusive: browserLock, changed: library.arrived, started: progress, progress, onStatus: setStatus,
      visible: () => document.visibilityState === "visible",
    });
    service.current = current;
    const onVisibility = () => {
      if (document.visibilityState === "visible") current.returned();
      else current.leaving();
    };
    const onOnline = () => current.returned();
    const stop = library.subscribe((event) => {
      if (event.kind === "written") current.written();
      show();
    });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    show();
    void current.now();
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      current.close();
      service.current = undefined;
    };
  }, [library, supported]);

  const begin = useCallback((accountId: string, replace: boolean) => { void service.current?.begin(accountId, replace); }, []);
  const now = useCallback(() => { void service.current?.now(); }, []);
  // This tab stops at once, and every other one as soon as the database says so.
  const stop = useCallback(async () => {
    service.current?.stop();
    await library?.database?.endSession().catch(() => undefined);
  }, [library]);
  const then = useCallback((done: Promise<void> | undefined) => { done?.then(() => service.current?.now(), () => undefined); }, []);
  const claim = useCallback((accountId: string, what: "changes" | readonly UnclaimedDeletion[]) => then(library?.database?.claim(accountId, what)), [library, then]);
  const keepDeleted = useCallback((accountId: string, deletions: readonly UnclaimedDeletion[]) => then(library?.database?.keepDeleted(accountId, deletions)), [library, then]);
  const settleAside = useCallback((id: string, use: boolean) => then(library?.database?.settleAside(id, use).then(() => library.arrived([["cylinder", id]]))), [library, then]);
  const syncs = overview?.state !== undefined;
  // After the screens say it, and not before.
  useEffect(() => { library?.tellsOfSync(syncs); }, [library, syncs]);
  return { supported, status, ...(overview === undefined ? {} : { overview }), asides, partial, syncs, begin, now, stop, claim, keepDeleted, settleAside };
}

/** Whether nothing is missing, here or on the server, as of the last sync. */
export const isComplete = ({ overview, asides, partial, status }: Sync): boolean =>
  status.outcome !== "storage" &&
  overview?.state?.syncedAt !== undefined && !overview.arriving && overview.held.length === 0 && overview.refused.length === 0
  && overview.unclaimed === 0 && overview.unclaimedDeletions.length === 0 && overview.waiting === 0 && asides.length === 0 && partial === 0;

/** Whether something waits for the diver: a sign-in, a choice, or records that are missing somewhere. */
export function needsAttention({ syncs, status, overview, asides, partial }: Sync): boolean {
  if (!syncs) return false;
  const { outcome } = status;
  return outcome === "signed-out" || outcome === "other-account" || outcome === "storage" || outcome === "clock" || (overview?.unclaimed ?? 0) > 0 || (overview?.unclaimedDeletions.length ?? 0) > 0 || asides.length > 0 || partial > 0 || (overview?.held.length ?? 0) > 0 || (overview?.refused.length ?? 0) > 0;
}

/** The Account row's second line on a device that syncs. Undefined leaves it to the sign-in state. */
export function syncRowValue(sync: Sync, account: AccountStatus): string | undefined {
  if (!sync.syncs) return undefined;
  if (account === "signed-out" || sync.status.outcome === "signed-out") return SYNC.rowSignedOut;
  if (needsAttention(sync)) return SYNC.rowAttention;
  if (sync.status.running) return SYNC.rowRunning;
  const syncedAt = sync.overview?.state?.syncedAt;
  if (syncedAt === undefined) return SYNC.rowNotFinished;
  return isComplete(sync) ? SYNC.rowSynced(formatTime(syncedAt)) : SYNC.rowPending;
}

export const formatTime = (time: number): string => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
