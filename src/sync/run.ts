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

export type SyncStore = Pick<RecordDatabase, "beginAccount" | "retryHeld" | "nextBatch" | "applyPage" | "refuse" | "renewDevice" | "isClockRight" | "repairClock" | "finished" | "overview">;

export type SyncRunOptions = {
  readonly store: SyncStore;
  readonly call: SyncCall;
  /** The account the browser is signed in to, as the session said when the sync began. */
  readonly accountId: string;
  /** The diver chose to add this device's records to this account though it last synced with another. */
  readonly replace?: boolean;
  /** Called with the records each answer changed, so this tab and the others read them again. */
  readonly changed: (keys: readonly RecordKey[]) => Promise<void>;
  /** Called once this device has a new account to sync with, before anything is sent: from then on a deletion reaches further. */
  readonly started?: () => void;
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

async function run({ store, call, accountId, replace = false, changed, started = () => undefined, progress = () => undefined, stopped = () => false }: SyncRunOptions): Promise<SyncResult> {
  const begun = await store.beginAccount(accountId, replace);
  if (begun === "other-account") return { kind: "other-account" };
  if (begun === "started") started();
  await store.retryHeld();

  let session: string | undefined;
  let renewed = false;
  let repaired = false;
  /** The server's time, once it refused a change dated ahead of it: everything it has is taken before that change is dated again. */
  let refusedAt: number | undefined;
  for (;;) {
    if (stopped()) return { kind: "stopped" };
    const batch = await store.nextBatch(accountId, refusedAt !== undefined);
    // Another tab gave this device to another account meanwhile.
    if (batch === undefined) return { kind: "account-changed" };
    // Or the diver signed out in one, whoever signed in since.
    session ??= batch.session;
    if (batch.session !== session) return { kind: "stopped" };
    const result = await call(batch);
    if (stopped()) return { kind: "stopped" };
    switch (result.kind) {
      case "page": {
        const applied = await store.applyPage(batch, result.page, stopped);
        if (applied === "dropped") {
          if (stopped()) return { kind: "stopped" };
          const now = await store.nextBatch(accountId, true);
          return { kind: now !== undefined && now.session !== session ? "stopped" : "account-changed" };
        }
        await changed(applied);
        if (refusedAt !== undefined && !result.page.more) {
          await changed(await store.repairClock(accountId, refusedAt));
          refusedAt = undefined;
          progress();
          break;
        }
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
        // Once the clock was set right, the changes made before get a stamp of now. That is done once.
        if (repaired || !store.isClockRight(result.now)) return { kind: "clock" };
        repaired = true;
        refusedAt = result.now;
        break;
      default:
        return { kind: result.kind };
    }
  }
}
