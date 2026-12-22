/**
 * Connects sync (src/sync) to the app: when this tab syncs, and what the screens show of it. On a
 * device that never started syncing nothing here makes a request. The native apps have no sign-in,
 * so they never sync.
 */
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { createAccountClient } from "../auth";
import type { SyncOverview } from "../storage/database";
import type { Library } from "../storage/library";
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
  /** The diver chose to sync this device with the account shown. `replace`: though it last synced with another. */
  readonly begin: (accountId: string, replace: boolean) => void;
  /** Syncs now. Does nothing on a device that never started. */
  readonly now: () => void;
  /** The browser signs out: a sync under way ends, and applies nothing more. */
  readonly stop: () => void;
  /** The diver said that what was changed under another account belongs to this one. */
  readonly claim: (accountId: string) => void;
};

export function useSync(library: Library | undefined): Sync {
  const [status, setStatus] = useState<SyncStatus>({ running: false });
  const [overview, setOverview] = useState<SyncOverview>();
  const supported = library?.database !== undefined && !Capacitor.isNativePlatform() && canCompress();
  const service = useRef<SyncService>(undefined);

  useEffect(() => {
    if (!supported || library?.database === undefined) return;
    const { database } = library;
    const show = () => { database.overview().then(setOverview, () => undefined); };
    const progress = () => {
      show();
      library.syncChanged();
    };
    const current = createSyncService({
      store: database, call: createSyncCall(), session: createAccountClient().session, exclusive: browserLock, changed: library.arrived, progress, onStatus: setStatus,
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
  const stop = useCallback(() => { service.current?.stop(); }, []);
  const claim = useCallback((accountId: string) => { void library?.database?.claim(accountId).then(() => service.current?.now(), () => undefined); }, [library]);
  return { supported, status, ...(overview === undefined ? {} : { overview }), syncs: overview?.state !== undefined, begin, now, stop, claim };
}

/** Whether something waits for the diver: a sign-in, a choice, or records that are missing somewhere. */
export function needsAttention({ syncs, status, overview }: Sync): boolean {
  if (!syncs) return false;
  const { outcome } = status;
  return outcome === "signed-out" || outcome === "other-account" || outcome === "storage" || outcome === "clock" || (overview?.unclaimed ?? 0) > 0 || (overview?.held.length ?? 0) > 0 || (overview?.refused.length ?? 0) > 0;
}

/** The Account row's second line on a device that syncs. Undefined leaves it to the sign-in state. */
export function syncRowValue(sync: Sync, account: AccountStatus): string | undefined {
  if (!sync.syncs) return undefined;
  if (account === "signed-out" || sync.status.outcome === "signed-out") return SYNC.rowSignedOut;
  if (needsAttention(sync)) return SYNC.rowAttention;
  if (sync.status.running) return SYNC.rowRunning;
  const syncedAt = sync.overview?.state?.syncedAt;
  return syncedAt === undefined ? SYNC.rowNotFinished : SYNC.rowSynced(formatTime(syncedAt));
}

export const formatTime = (time: number): string => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
