/**
 * One sync, start to end (documentation/sync.md): sends what waits and takes what is new, one call
 * after another. Each answer is applied in one transaction, so a sync can stop at any point and the
 * next one goes on from there.
 */
import type { RecordDatabase, RecordKey } from "../storage/database";
import type { SyncCall } from "./call";

export type SyncResult = {
  readonly kind:
    /** Everything the server had is here, and everything that waited is there. */
    | "done"
    /** This device last synced with another account, and the diver has to say what to do. */
    | "other-account"
    /** This device could not store or read its records. */
    | "storage"
    /** This device's clock is ahead, and only the diver can set it. */
    | "clock"
    | "account-changed" | "signed-out" | "rate-limited" | "off" | "offline" | "server" | "stopped";
};

export type SyncStore = Pick<RecordDatabase, "beginAccount" | "retryHeld" | "nextBatch" | "applyPage" | "refuse" | "renewDevice" | "repairClock" | "finished" | "overview">;

export type SyncRunOptions = {
  readonly store: SyncStore;
  readonly call: SyncCall;
  /** The account the browser is signed in to, as the session said when the sync began. */
  readonly accountId: string;
  /** The diver chose to add this device's records to this account though it last synced with another. */
  readonly replace?: boolean;
  /** Called with the records each answer changed, so this tab and the others read them again. */
  readonly changed: (keys: readonly RecordKey[]) => Promise<void>;
  /** Called after each call, when what waits to be sent may have changed though no record did. */
  readonly progress?: () => void;
  /** True once this sync should end, for example because the diver signed out here. */
  readonly stopped?: () => boolean;
};

export async function runSync(options: SyncRunOptions): Promise<SyncResult> {
  try {
    return await run(options);
  } catch (error) {
    console.error("Sync stopped: the device could not store or read its records.", error);
    return { kind: "storage" };
  }
}

async function run({ store, call, accountId, replace = false, changed, progress = () => undefined, stopped = () => false }: SyncRunOptions): Promise<SyncResult> {
  if (await store.beginAccount(accountId, replace) === "other-account") return { kind: "other-account" };
  await changed(await store.retryHeld());

  let renewed = false;
  let repaired = false;
  for (;;) {
    if (stopped()) return { kind: "stopped" };
    const batch = await store.nextBatch(accountId);
    // Another tab gave this device to another account meanwhile.
    if (batch === undefined) return { kind: "account-changed" };
    const result = await call(batch);
    if (stopped()) return { kind: "stopped" };
    switch (result.kind) {
      case "page": {
        const applied = await store.applyPage(batch, result.page, stopped);
        if (applied === "dropped") return { kind: stopped() ? "stopped" : "account-changed" };
        await changed(applied);
        progress();
        if (result.page.more || (await store.overview()).waiting > 0) break;
        await store.finished(accountId);
        return { kind: "done" };
      }
      case "entry-refused":
        await store.refuse(accountId, result.entry, result.reason);
        progress();
        break;
      case "conflicting-version":
        // A copied browser profile makes two devices with one id. A new id ends that, and once is enough.
        if (renewed) return { kind: "server" };
        renewed = true;
        await store.renewDevice();
        break;
      case "clock-ahead":
        // The clock was set right since: the changes made before get a stamp of now, once.
        if (repaired || !(await store.repairClock(accountId, result.now))) return { kind: "clock" };
        repaired = true;
        break;
      default:
        return { kind: result.kind };
    }
  }
}
