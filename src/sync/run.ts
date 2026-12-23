/**
 * One sync, start to end (documentation/sync.md): sends what waits and takes what is new, one call
 * after another. Each answer is applied in one transaction, so a sync can stop at any point and the
 * next one goes on from there.
 */
import { versionKeyOf, type RecordDatabase, type RecordKey, type Sending } from "../storage/database";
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
    /** Everything the server had is here, and there all that it still takes. The account is full, so the rest waits here. */
    | "full"
    | "account-changed" | "signed-out" | "rate-limited" | "off" | "offline" | "server" | "stopped";
};

export type SyncStore = Pick<RecordDatabase, "beginAccount" | "accountChanged" | "retryHeld" | "nextBatch" | "applyPage" | "refuse" | "renewDevice" | "clockRefused" | "isClockRight" | "repairClock" | "finished" | "overview">;

export type SyncRunOptions = {
  readonly store: SyncStore;
  readonly call: SyncCall;
  /** The account the browser is signed in to, as the session said when the sync began. */
  readonly accountId: string;
  /** The diver chose to add this device's records to this account though it last synced with another. */
  readonly replace?: boolean;
  /** The note of another account that was here before the session was read. None when it was not read. */
  readonly known?: string;
  /** The signing-in the session was read in. A sign-out in any tab since ends this sync before it begins. */
  readonly session?: string;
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

async function run({ store, call, accountId, replace = false, known, session: asked, changed, started = () => undefined, progress = () => undefined, stopped = () => false }: SyncRunOptions): Promise<SyncResult> {
  // The diver may have signed out here while the account was asked for: then the device is not tied to it.
  if (stopped()) return { kind: "stopped" };
  const begun = await store.beginAccount(accountId, replace, known, asked);
  if (begun === "signed-out") return { kind: "stopped" };
  if (begun === "other-account") return { kind: "other-account" };
  // Another tab met another account since: the server has to say again which one is signed in.
  if (begun === "ask-again") return { kind: "account-changed" };
  if (begun === "started") {
    // What waited of the account before is in the records now.
    await changed([]);
    started();
  }
  await store.retryHeld();

  let session = asked;
  let renewed = false;
  let repaired = false;
  // A full account says how much it still takes, and what fits goes: deletions alone first, and
  // then all of it is tried again, since they made room.
  let sending: Sending = "all";
  const free = new Set<string>();
  let refusals = 0;
  /** What to send once everything the server has is here: after each refusal, since a pressure that waits here can be out of date. */
  let looks: Extract<Sending, object> | undefined;
  for (;;) {
    if (stopped()) return { kind: "stopped" };
    const batch = await store.nextBatch(accountId, sending);
    // Another tab gave this device to another account meanwhile.
    if (batch === undefined) return { kind: "account-changed" };
    // Or the diver signed out in one, whoever signed in since.
    session ??= batch.session;
    if (batch.session !== session) return { kind: "stopped" };
    const result = await call(batch);
    // Noted for good, also when nobody waits for the answer any more: the change would get through
    // once enough time has passed, still under its wrong date.
    if (result.kind === "clock-ahead") await store.clockRefused(accountId, result.now);
    if (stopped()) return { kind: "stopped" };
    switch (result.kind) {
      case "page": {
        const applied = await store.applyPage(batch, result.page, stopped);
        if (applied === "dropped") {
          if (stopped()) return { kind: "stopped" };
          const now = await store.nextBatch(accountId, "nothing");
          return { kind: now !== undefined && now.session !== session ? "stopped" : "account-changed" };
        }
        await changed(applied);
        // Changes the server refused for their date are dated again, once everything it has is here.
        if (batch.repair && !result.page.more) {
          progress();
          if (!store.isClockRight(result.page.now)) return { kind: "clock" };
          await changed(await store.repairClock(accountId, result.page.now));
          repaired = true;
          progress();
          break;
        }
        progress();
        if (looks !== undefined && !result.page.more) {
          sending = looks;
          looks = undefined;
          if ((await store.overview()).waiting > 0) break;
        }
        // Each time fewer deletions wait, so this comes to an end.
        if (typeof sending === "object" && batch.changes.some((change) => change.deleted)) {
          sending = "all";
          refusals = 0;
        } else if (typeof sending === "object") {
          // The server counts, since a change it had already takes no room.
          sending = { room: result.page.room ?? { plans: 0, small: 0, fills: 0 }, free };
        }
        if (result.page.more) break;
        if ((await store.overview()).waiting > 0) {
          if (sending === "all" || batch.changes.length > 0) break;
          return { kind: "full" };
        }
        return { kind: await store.finished(batch) ? "done" : "stopped" };
      }
      case "full":
        // Refused what should fit: another device keeps taking the room, so the rest waits for the next sync.
        refusals += 1;
        for (const key of result.free) free.add(versionKeyOf(key));
        looks = refusals > 5 ? undefined : { room: result.room, free };
        sending = "nothing";
        break;
      case "entry-refused":
        await store.refuse(accountId, result.entry, result.reason);
        progress();
        break;
      case "conflicting-version":
        // A copied browser profile makes two devices with one id. A new id ends that, and once is enough.
        if (renewed) return { kind: "server" };
        renewed = true;
        // What the server has of the old id is new to it under the next one.
        free.clear();
        sending = "all";
        await store.renewDevice();
        break;
      case "clock-ahead":
        // Once the clock is right, the change gets a new date, once.
        if (repaired || !store.isClockRight(result.now)) return { kind: "clock" };
        break;
      case "account-changed":
        // Noted at once, so that nothing changed from now on goes to this account without the diver's word.
        await store.accountChanged(accountId);
        return { kind: "account-changed" };
      default:
        return { kind: result.kind };
    }
  }
}
