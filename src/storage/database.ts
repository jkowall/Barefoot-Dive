/**
 * The records that can sync, in IndexedDB: unit choices, cylinders, and saved plans. A change and
 * the note that it has to be sent are one transaction here, so one is never stored without the
 * other, and a page from the server is applied whole or not at all. `localStorage` promises that
 * only within one key, and holds about 5 MB, which a few long plans fill.
 */
import { MAX_AHEAD_MS, MAX_CHANGES_PER_PUSH, VERSION_BYTES, maxBodyBytes, type PulledChange, type PushedChange, type Room, type SyncPage, type VersionKey } from "../sync/transport";
import { MAX_UNPACKED_BYTES, pack, unpack } from "../sync/compress";
import { DAY_MS, askedOf, cylinderOf, cylinderValues, isOutdated, mergeFields, mergeRow, otherFill, readBody, settled, stampOf, stamped, valueOf, versionOf, writeBody, type BodyProblem, type Fields, type RecordKind, type Row, type Stamped, type Values } from "./fields";
import type { Fill } from "./library";
import { formatHlc, laterHlc, nextHlc, parseHlc, unknownTime } from "./hlc";

/** Not "barefoot-planner": builds of this version before its release kept other fields there. */
export const DATABASE_NAME = "barefoot-planner-records";
const DATABASE_VERSION = 1;
const STORES = ["rows", "outbox", "bodies", "staged", "held", "meta"] as const;
/** One request stays under the Worker's 1,500,000 bytes with everything around the changes. */
const BATCH_BYTES = 1_450_000;
const OPEN_TIMEOUT_MS = 8_000;
/** Raise it when `readBody` or the checks take what they refused before: what was unreadable is then read again. */
const DECODER = 2;

export type RecordKey = readonly [kind: RecordKind, id: string];
/** A record an older version changed in vain, and which time that was. */
export type OlderChange = readonly [kind: RecordKind, id: string, time: string];

/**
 * A change this device makes. `create` also starts a record that is not there. `was` is the fill a
 * new one replaces: when another device or tab stored a different one meanwhile, nothing is stored.
 * `told`: the diver was told that a deletion reaches the other devices.
 */
export type Operation =
  | { readonly kind: RecordKind; readonly id: string; readonly values: Values; readonly create?: boolean; readonly was?: unknown }
  | { readonly kind: "cylinder" | "savedPlan"; readonly id: string; readonly deleted: true; readonly told: boolean };

/** What an older version of the app had stored: the values, taken as saved at an unknown time. */
export type LegacyRecord = {
  readonly kind: RecordKind;
  readonly id: string;
  readonly values: Values;
  /** How often the older version changed it. Several changes since the last look can hide that one of them changed the fill. */
  readonly revision?: number;
  /** Values that may never have been chosen. They are not taken over, unless they change later. */
  readonly untouched?: readonly string[];
};
export type TakenOver = {
  /** Names this database. The mark in `localStorage` holds it too, so a database that was lost is noticed. */
  readonly generation: string;
  readonly changed: readonly RecordKey[];
  /** Changed by an older version of the app after they were changed here, those of before included until the diver has seen it. The older version's change was not taken. */
  readonly conflicts: readonly OlderChange[];
  /** The diver chose the old copy over what was here, and no screen has shown it since. */
  readonly restored: boolean;
};

export type SyncState = {
  readonly accountId: string;
  readonly cursor: number;
  readonly syncedAt?: number;
  /** The browser is signed in to another account. What is changed meanwhile is not sent before the diver says so. */
  readonly elsewhere?: string;
  /** Part of what the server had is here, put aside, and the rest is still to come. */
  readonly incomplete?: true;
  /** The last answer that came was not the last one there is. */
  readonly cutOff?: true;
  /**
   * The latest time the server took when it refused a change of this device for its date. What was
   * made here under a later one goes nowhere until it is dated again, however much time has passed.
   */
  readonly refusedAfter?: number;
};
export type UnclaimedDeletion = { /** Names this deletion, and no later one. */ readonly seq: number; readonly name: string };
export type HeldReason = BodyProblem | "unknown-kind";
export type RefusedReason = "too-large" | "invalid";
/** One change that waits for the diver's word, by its place in the outbox. A later change to the same record takes another. */
export type UnclaimedChange = { readonly seq: number };
/** What such changes are to, for the diver to tell. `fill`: what they say is in a cylinder. */
export type UnclaimedRecord = { readonly kind: RecordKind; readonly id: string; readonly name: string; readonly fill?: Fill; readonly changes: readonly UnclaimedChange[] };
export type SyncOverview = {
  /** Which signing-in this is. It changes when the browser signs out, in any tab. */
  readonly session: string;
  /** Undefined on a device where syncing was never started. */
  readonly state?: SyncState;
  /** Changes that wait to be sent. */
  readonly waiting: number;
  /** Records whose changes were not sent before the browser was signed in to another account. They wait for the diver's word. */
  readonly unclaimed: number;
  /** Each of those changes, for `claim`: only what the diver was shown. */
  readonly unclaimedChanges: readonly UnclaimedChange[];
  /** The record of each of those changes, once. */
  readonly unclaimedRecords: readonly UnclaimedRecord[];
  /** Those deleted then. Sending that deletes them everywhere, so it is asked on its own. */
  readonly unclaimedDeletions: readonly UnclaimedDeletion[];
  /** Whether part of what the server had is here and the rest is still to come. */
  readonly arriving: boolean;
  /** Records too large or otherwise not taken by the server. They stay on this device. */
  readonly refused: readonly { readonly kind: RecordKind; readonly id: string; readonly reason: RefusedReason }[];
  /** The kinds of what waits to be sent. */
  readonly waitingKinds: readonly RecordKind[];
  /** Why each version from another device was kept aside. */
  readonly held: readonly HeldReason[];
};
/** Names one version of a record. */
export const versionKeyOf = ({ kind, id, hlc }: VersionKey): string => JSON.stringify([kind, id, hlc]);
/** What a batch may hold: with a room, what still fits in a full account, and which versions take none of it. */
export type Sending = "all" | "nothing" | { readonly room: Room; readonly free: ReadonlySet<string> };
/** What a version takes up in an account. */
export const sizeOf = ({ body }: { readonly body?: string | null }): number => VERSION_BYTES + (typeof body === "string" ? byteLength(body) : 0);
export type Batch = { readonly accountId: string; /** Which signing-in this is for: a sign-out in any tab begins the next. */ readonly session: string; readonly deviceId: string; readonly cursor: number; readonly changes: readonly PushedChange[]; readonly entries: readonly number[]; /** Nothing is sent before what the server refused for its date is dated again. */ readonly repair?: true };

/**
 * A change to send. A saved plan's body is not in it but in `bodies`, by its `seq`, since these are
 * read often: it is made when it is first sent, and kept, because sent again it must be the same.
 * `was` is the stamp of the fill this one replaced, and `name` what a deleted record was called.
 */
type OutboxEntry = { readonly seq?: number; readonly kind: RecordKind; readonly id: string; readonly hlc: string; readonly deleted: boolean; readonly body?: string; readonly refused?: RefusedReason; readonly unclaimed?: true; readonly was?: string; readonly name?: string; /** The record began with this change. */ readonly create?: true; /** It, or one that is part of it, was given out to be sent, so the server may have the record. */ readonly tried?: true };
type HeldEntry = PulledChange & { readonly reason: HeldReason; readonly decoder: number };
/** `seen`: the latest stamp the server is known to have. */
type Clock = { readonly deviceId: string; readonly last?: string; readonly seen?: string };
/**
 * For each record an older version stored, a mark of each value as it was last seen there, and the
 * stamp the value had here once it was taken over.
 */
type Taken = Readonly<Record<string, { readonly marks: Readonly<Record<string, string>>; readonly stamps: Readonly<Record<string, string>>; readonly revision?: number }>>;
type Decoded = { readonly fields: Fields } | { readonly deleted: true } | { readonly reason: HeldReason };

/** What the diver discarded. `fills`: a plan that has these values of the cylinder has what was discarded, and any other has not. */
export type Discarded = { readonly keys: readonly RecordKey[]; readonly fills: ReadonlyMap<string, Fill> };
const NOTHING_DISCARDED: Discarded = { keys: [], fills: new Map() };

/** The change was to a record that is no longer there: another device or tab deleted it. */
export class RecordGone extends Error {
  public constructor() { super("This record was deleted on another device or in another tab."); }
}

/** The cylinder's size, gas, or pressures are not those the change was made to. */
export class FillChanged extends Error {
  public constructor() { super("This cylinder's size, gas, or pressures were changed on another device or in another tab."); }
}

/** The records began to sync since the question was shown, so the deletion would reach further than it said. */
export class DeletesEverywhere extends Error {
  public constructor() { super("This device syncs now, so this would also be deleted on your other devices and on the server."); }
}

const requested = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("The database refused a request."));
});

/** Reads the entries of a store one after another, so that no more than one is in memory. */
const each = <T>(source: IDBObjectStore, work: (value: T) => Promise<void> | void, range?: IDBKeyRange): Promise<void> => new Promise((resolve, reject) => {
  const request = source.openCursor(range);
  request.onerror = () => reject(request.error ?? new Error("The database refused a request."));
  request.onsuccess = () => {
    const cursor = request.result;
    if (cursor === null) return resolve();
    (async () => { await work(cursor.value as T); })().then(() => cursor.continue()).catch(reject);
  };
});
/** Every key that begins with this kind and ID. */
const allOf = (kind: string, id: string): IDBKeyRange => IDBKeyRange.bound([kind, id], [kind, id, []]);
const allOfKind = (kind: string): IDBKeyRange => IDBKeyRange.bound([kind], [kind, []]);
const fillOf = (row: Row | undefined): string => {
  const cylinder = cylinderOf(row);
  return cylinder === undefined ? "" : JSON.stringify(cylinderValues(cylinder).fill);
};
/** What a body made here holds. */
const fieldsIn = (body: string): Fields => (JSON.parse(body) as { readonly fields: Fields }).fields;
/** Whether a cylinder's entry says what is in it (`fill`), or whether it is in use (`archive`). */
const says = ({ kind, body }: OutboxEntry, name: "fill" | "archive"): boolean => kind === "cylinder" && body !== undefined && fieldsIn(body)[name] !== undefined;
/** Two changes to one record as one, under the stamp of the later. */
function joined(earlier: OutboxEntry, later: OutboxEntry): OutboxEntry {
  const was = [earlier.was, later.was].filter((stamp) => stamp !== undefined).sort()[0];
  return { ...later, body: writeBody(mergeFields(fieldsIn(earlier.body!), fieldsIn(later.body!))), ...(was === undefined ? {} : { was }), ...(earlier.create ? { create: true } : {}), ...(earlier.tried ? { tried: true } : {}) };
}
const newDeviceId = (): string => [...crypto.getRandomValues(new Uint8Array(12))].map((byte) => (byte % 36).toString(36)).join("");
const isKind = (kind: string): kind is RecordKind => kind === "settings" || kind === "cylinder" || kind === "savedPlan" || kind === "savedPlanState";
const byteLength = (text: string): number => new TextEncoder().encode(text).length;
const pathOf = (kind: string, id: string): string => `${kind} ${id}`;

/** A short mark of a value, to tell later whether an older version of the app changed it. */
function markOf(value: unknown): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (const character of JSON.stringify(value)) {
    const code = character.codePointAt(0)!;
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  return `${(a >>> 0).toString(36)}-${(b >>> 0).toString(36)}`;
}

/** Names a fill by its stamp and its values: a copied browser profile can make another with the same stamp. */
const givenMark = ({ s, x }: Stamped): string => `${s} ${markOf(x)}`;
/** More than these are never on their way at once. For one that is forgotten the diver is asked, which is safe. */
const GIVEN_KEPT = 20;
/**
 * Whether the fill the server has was made since the one here was changed, and not by this device: its
 * own from before comes back after a lost answer. The id in a stamp does not tell, since a copied
 * browser profile has the same. `base`: the fill that the first unsent change here was made to.
 */
const mayBeLater = ({ server, given }: Row, base: string | undefined): boolean => server !== undefined && base !== undefined && server.s > base && given?.includes(givenMark(server)) !== true;

/** A cylinder with a fill the server has. A later one it is known to have stays. */
const knownThere = (row: Row, fill: Stamped): Row => ({ ...row, server: mergeFields(row.server === undefined ? {} : { fill: row.server }, { fill }).fill });

export class RecordDatabase {
  private constructor(private readonly db: IDBDatabase, private readonly now: () => number) {}

  public static open(options: { readonly factory?: IDBFactory; readonly now?: () => number; readonly onClosed?: () => void } = {}): Promise<RecordDatabase> {
    const factory = options.factory ?? indexedDB;
    return new Promise((resolve, reject) => {
      const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const { result: db } = request;
        db.createObjectStore("rows", { keyPath: ["kind", "id"] });
        db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
        db.createObjectStore("bodies");
        db.createObjectStore("staged", { keyPath: ["kind", "id"] });
        db.createObjectStore("held", { keyPath: ["kind", "id", "hlc", "deviceId"] }).createIndex("reason", "reason");
        db.createObjectStore("meta");
      };
      // Some browsers have opened a database without ever answering. The app must not stay blank for it.
      let late = false;
      const giveUp = setTimeout(() => {
        late = true;
        reject(new Error("The database did not answer."));
      }, OPEN_TIMEOUT_MS);
      request.onsuccess = () => {
        clearTimeout(giveUp);
        const { result: db } = request;
        if (late) {
          db.close();
          return;
        }
        // A newer version of the app in another tab waits for this one to let go.
        db.onversionchange = () => { db.close(); options.onClosed?.(); };
        db.onclose = () => options.onClosed?.();
        resolve(new RecordDatabase(db, options.now ?? Date.now));
      };
      request.onerror = () => {
        clearTimeout(giveUp);
        reject(request.error ?? new Error("The database could not be opened."));
      };
      request.onblocked = () => reject(new Error("Another tab holds the database. Close the other tabs and reload."));
    });
  }

  public close(): void { this.db.close(); }

  /** Runs the work in one transaction and answers once it is stored. An error stores none of it. */
  private transaction<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORES, mode);
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("The change could not be stored."));
      work(tx).then((value) => { result = value; }, (error: unknown) => {
        failure = error;
        try { tx.abort(); } catch { reject(error); }
      });
    });
  }

  private async clock(tx: IDBTransaction): Promise<Clock> {
    const stored = await requested(tx.objectStore("meta").get("clock")) as Clock | undefined;
    if (stored !== undefined) return stored;
    const clock = { deviceId: newDeviceId() };
    tx.objectStore("meta").put(clock, "clock");
    return clock;
  }
  /** Every change to a row goes through here or `drop`, so that a tab that slept can tell that it missed something. */
  private put(tx: IDBTransaction, row: Row): void {
    tx.objectStore("rows").put(row.born === undefined ? { ...row, born: newDeviceId() } : row);
    tx.objectStore("meta").put(newDeviceId(), "token");
  }
  private drop(tx: IDBTransaction, kind: RecordKind, id: string): void {
    tx.objectStore("rows").delete([kind, id]);
    tx.objectStore("meta").put(newDeviceId(), "token");
  }
  private async syncState(tx: IDBTransaction): Promise<SyncState | undefined> { return await requested(tx.objectStore("meta").get("sync")) as SyncState | undefined; }
  private async row(tx: IDBTransaction, kind: RecordKind, id: string): Promise<Row | undefined> { return await requested(tx.objectStore("rows").get([kind, id])) as Row | undefined; }
  private async outbox(tx: IDBTransaction): Promise<readonly OutboxEntry[]> { return await requested(tx.objectStore("outbox").getAll()) as OutboxEntry[]; }

  public rows(): Promise<readonly Row[]> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("rows").getAll()) as Row[]); }
  /** Which state each row is in, by `kind id`. No more than one row is in memory. */
  public versions(): Promise<ReadonlyMap<string, { readonly key: RecordKey; readonly version: string | undefined }>> {
    return this.transaction("readonly", async (tx) => {
      const found = new Map<string, { readonly key: RecordKey; readonly version: string | undefined }>();
      await each<Row>(tx.objectStore("rows"), (row) => { found.set(pathOf(row.kind, row.id), { key: [row.kind, row.id], version: versionOf(row) }); });
      return found;
    });
  }
  public read(keys: readonly RecordKey[]): Promise<readonly (Row | undefined)[]> { return this.transaction("readonly", (tx) => Promise.all(keys.map(([kind, id]) => this.row(tx, kind, id)))); }

  /** Differs whenever a row was written since it was last asked for. */
  public token(): Promise<string | undefined> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("meta").get("token")) as string | undefined); }
  /** Absent in a database that never took over the records: a new one, or one the browser made after it lost the old. */
  public generation(): Promise<string | undefined> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("meta").get("generation")) as string | undefined); }

  /**
   * Leaves nothing here, for the diver who chose the old copy over what is here, which is not what
   * the records moved to. What is here is put away under its name, and nothing reads it.
   */
  private async putAway(tx: IDBTransaction): Promise<void> {
    const meta = tx.objectStore("meta");
    const generation = await requested(meta.get("generation")) as string | undefined;
    meta.put(true, "restored");
    if (generation === undefined) return;
    const rows = await requested(tx.objectStore("rows").getAll()) as Row[];
    for (const store of ["rows", "outbox", "bodies", "staged", "held"] as const) tx.objectStore(store).clear();
    for (const key of ["generation", "taken", "sync", "older"]) meta.delete(key);
    meta.put(rows, `put away ${generation}`);
    meta.put(newDeviceId(), "token");
  }

  private unqueue(tx: IDBTransaction, seq: number): void {
    tx.objectStore("outbox").delete(seq);
    tx.objectStore("bodies").delete(seq);
    this.planSizes.delete(seq);
  }

  /** Nothing of a deleted record waits to be sent, and nothing kept aside can bring it back. */
  private async forget(tx: IDBTransaction, kind: RecordKind, id: string): Promise<void> {
    const belongs = (entry: { readonly kind: string; readonly id: string }) => entry.id === id && (entry.kind === kind || (kind === "savedPlan" && entry.kind === "savedPlanState"));
    for (const entry of await this.outbox(tx)) if (belongs(entry) && !entry.deleted) this.unqueue(tx, entry.seq!);
    for (const one of kind === "savedPlan" ? [kind, "savedPlanState"] : [kind]) tx.objectStore("held").delete(allOf(one, id));
    if (kind === "savedPlan") this.drop(tx, "savedPlanState", id);
  }

  /**
   * Notes a change to send. One made for no account yet, or to a record with such a change, waits for
   * the diver. `fresh`: none waits yet. What waits of the same record goes into this one, also what
   * was given out before and may have arrived: this one has all of it, or something later. Sent one
   * after the other, a connection that fails in between would leave the other devices with a pressure
   * from before. So of each record one change waits at most, and all of it for the diver if any of it does.
   */
  private async queue(tx: IDBTransaction, state: SyncState, made: OutboxEntry, fresh = false): Promise<void> {
    const others = fresh ? [] : (await this.outbox(tx)).filter((other) => other.id === made.id);
    const unclaimed = state.elsewhere !== undefined || others.some((other) => other.unclaimed === true);
    let entry = made;
    for (const other of others) {
      if (other.kind !== made.kind || made.body === undefined || other.body === undefined || other.refused !== undefined) continue;
      entry = joined(other, entry);
      this.unqueue(tx, other.seq!);
    }
    tx.objectStore("outbox").add({ ...entry, ...(unclaimed ? { unclaimed } : {}) } satisfies OutboxEntry);
  }

  /** Stores one change with its note to send it, when this device syncs. `isRight`: the diver says that this is what is in the cylinder. */
  private async change(tx: IDBTransaction, operation: Operation, isRight = false): Promise<void> {
    const { kind, id } = operation;
    const row = await this.row(tx, kind, id);
    const gone = row === undefined ? !("create" in operation && operation.create === true) : row.deleted !== undefined;
    if (gone || (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined)) throw new RecordGone();
    const state = await this.syncState(tx);
    if ("deleted" in operation && state !== undefined && !operation.told) throw new DeletesEverywhere();
    if ("values" in operation && operation.was !== undefined && Object.hasOwn(operation.values, "fill") && fillOf(row) !== JSON.stringify(operation.was)) throw new FillChanged();
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    if ("deleted" in operation) {
      const named = kind === "savedPlan" ? valueOf(await this.row(tx, "savedPlanState", id), "title") : valueOf(row, "name");
      this.put(tx, mergeRow(row, { kind, id, fields: {}, deleted: hlc }));
      // Asked before `forget` takes away the changes that waited for the diver.
      // It never left this device, so there is nothing to delete elsewhere, and nothing to bring it back from.
      const local = (await this.outbox(tx)).some((entry) => entry.create && !entry.tried && entry.kind === kind && entry.id === id);
      if (state !== undefined && !local) await this.queue(tx, state, { kind, id, hlc, deleted: true, ...(typeof named === "string" ? { name: named } : {}) });
      await this.forget(tx, kind, id);
      return;
    }
    const fields = stamped(operation.values, hlc);
    const merged = mergeRow(row, { kind, id, fields });
    if (row?.unsure) {
      // Only the diver's word lets it out, and then all of it goes. A change to it can be to its role alone.
      const next = isRight ? settled(merged) : merged;
      this.put(tx, next);
      return this.queueWhole(tx, next, false, stampOf(row, "fill"));
    }
    this.put(tx, merged);
    if (state !== undefined) await this.queue(tx, state, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(fields) }), ...(Object.hasOwn(fields, "fill") ? { was: stampOf(row, "fill") ?? "" } : {}), ...(row === undefined ? { create: true } : {}) });
  }

  /** Stores changes made here together, or none of them, and answers with their records as they are stored then. */
  public write(operations: readonly Operation[]): Promise<readonly (Row | undefined)[]> {
    return this.transaction("readwrite", async (tx) => {
      for (const operation of operations) await this.change(tx, operation);
      // In the same transaction: a change that was stored and could not be read back would leave the old values in use.
      return Promise.all(operations.map(({ kind, id }) => this.row(tx, kind, id)));
    });
  }

  /**
   * Takes over what an older version of the app stored. Nobody knows when it was changed, so any
   * change made since comes after it. A tab still running the older version can go on writing there.
   * What it changes later is taken over as a change made now, but only where the value here is still
   * the one it started from: otherwise nobody knows which of the two is newer, and what is here
   * stays. A record missing there is not deleted here. `anew`: whatever is here is put away first.
   */
  public takeOver(records: readonly LegacyRecord[], generation: string, anew = false): Promise<TakenOver> {
    return this.transaction("readwrite", async (tx) => {
      if (anew) await this.putAway(tx);
      const meta = tx.objectStore("meta");
      const known = await requested(meta.get("generation")) as string | undefined;
      if (known === undefined) meta.put(generation, "generation");
      const taken = { ...(await requested(meta.get("taken")) as Taken | undefined) };
      const { deviceId } = await this.clock(tx);
      const changed: RecordKey[] = [];
      const conflicts: OlderChange[] = [];
      for (const { kind, id, values, untouched = [], revision } of records) {
        const path = pathOf(kind, id);
        const marks = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, markOf(value)]));
        const before = Object.hasOwn(taken, path) ? taken[path] : undefined;
        const row = await this.row(tx, kind, id);
        const stamps = (now: Row | undefined, names: readonly string[]) => Object.fromEntries(names.flatMap((name) => { const stamp = stampOf(now, name); return stamp === undefined ? [] : [[name, stamp]]; }));
        if (before === undefined) {
          const fields = stamped(Object.fromEntries(Object.entries(values).filter(([name]) => !untouched.includes(name))), unknownTime(deviceId));
          const merged = Object.keys(fields).length === 0 ? row : mergeRow(row, { kind, id, fields });
          taken[path] = { marks, stamps: stamps(merged, Object.keys(values)), ...(revision === undefined ? {} : { revision }) };
          if (merged === undefined || merged === row) continue;
          this.put(tx, merged);
          changed.push([kind, id]);
          if ((await this.syncState(tx)) !== undefined) await this.queueWhole(tx, merged);
          continue;
        }
        // Changed there twice or more, the fill can be back at what it was, and still be the later one.
        const again = revision !== undefined && before.revision !== undefined && revision > before.revision + 1;
        const newer = Object.entries(values).filter(([name]) => before.marks[name] !== marks[name] || (again && name === "fill"));
        taken[path] = { ...before, ...(revision === undefined ? {} : { revision }) };
        if (newer.length === 0) continue;
        // A value the older copy does not name says nothing, and what was known of it stays known.
        const known = { ...before.marks, ...marks };
        taken[path] = { ...taken[path], marks: known };
        // A calculated plan never changes, and a record that is gone here stays gone.
        if (kind === "savedPlan" || (row === undefined ? kind !== "settings" : row.deleted !== undefined)) continue;
        const untold = newer.filter(([name, value]) => stampOf(row, name) === undefined || markOf(row!.fields[name].x) !== markOf(value));
        let free = untold.filter(([name]) => stampOf(row, name) === before.stamps[name]);
        const fill = row?.unsure ? free.find(([name]) => name === "fill") : undefined;
        if (fill !== undefined) {
          // One more to choose from: the diver may not have known of what else came.
          const clock = await this.clock(tx);
          const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
          meta.put({ ...clock, last: hlc } satisfies Clock, "clock");
          this.put(tx, askedOf(row!, { s: hlc, x: fill[1] }));
          changed.push([kind, id]);
          free = free.filter((one) => one !== fill);
        }
        if (free.length < untold.length) conflicts.push([kind, id, newDeviceId()]);
        if (free.length === 0) continue;
        await this.change(tx, { kind, id, values: Object.fromEntries(free), create: true });
        taken[path] = { ...taken[path], stamps: { ...before.stamps, ...stamps(await this.row(tx, kind, id), free.map(([name]) => name)) } };
        changed.push([kind, id]);
      }
      meta.put(taken, "taken");
      const before = await requested(meta.get("older")) as readonly OlderChange[] | undefined ?? [];
      const older = [...before.filter(([kind, id]) => !conflicts.some((one) => one[0] === kind && one[1] === id)), ...conflicts];
      if (conflicts.length > 0) {
        meta.put(older, "older");
        // For the tabs that sleep.
        meta.put(newDeviceId(), "token");
      }
      return { generation: known ?? generation, changed, conflicts: older, restored: await requested(meta.get("restored")) === true };
    });
  }

  /** What an older version changed and was not taken, until the diver says that they know. */
  public older(): Promise<readonly OlderChange[]> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("meta").get("older")) as readonly OlderChange[] | undefined ?? []); }
  /** The diver knows of these. One that came for the same record since is another. */
  public olderSeen(changes: readonly OlderChange[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const older = await requested(tx.objectStore("meta").get("older")) as readonly OlderChange[] | undefined ?? [];
      tx.objectStore("meta").put(older.filter(([, , time]) => !changes.some((one) => one[2] === time)), "older");
      tx.objectStore("meta").put(newDeviceId(), "token");
    });
  }

  /** The screens show the old copy that the diver chose, so nobody has to be told of it any more. */
  public restoredShown(): Promise<void> {
    return this.transaction("readwrite", async (tx) => { tx.objectStore("meta").delete("restored"); });
  }

  /** Notes that all of a record has to be sent. Its fields keep the stamps they have. */
  private async queueWhole(tx: IDBTransaction, row: Row, fresh = false, was = ""): Promise<void> {
    const state = await this.syncState(tx);
    // Nobody else gets a cylinder of which the diver has not said yet what is in it. All of it goes out then.
    if (state === undefined || row.unsure) return;
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    const { kind, id } = row;
    if (row.deleted !== undefined) await this.queue(tx, state, { kind, id, hlc: row.deleted, deleted: true }, fresh);
    else if (Object.keys(row.fields).length > 0) await this.queue(tx, state, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(row.fields) }), ...(Object.hasOwn(row.fields, "fill") ? { was } : {}) }, fresh);
  }

  public overview(): Promise<SyncOverview> {
    return this.transaction("readonly", async (tx) => {
      const [state, outbox] = [await this.syncState(tx), await this.outbox(tx)];
      // Only the reasons: a version kept aside can be a whole plan.
      const held: HeldReason[] = [];
      for (const reason of ["ahead", "invalid", "newer", "unknown-kind"] as const) held.push(...Array<HeldReason>(await requested(tx.objectStore("held").index("reason").count(reason))).fill(reason));
      const refused = outbox.flatMap(({ kind, id, refused: reason }) => reason === undefined ? [] : [{ kind, id, reason }]);
      const waiting = outbox.filter((entry) => entry.refused === undefined && entry.unclaimed === undefined);
      return {
        session: await this.session(tx),
        ...(state === undefined ? {} : { state }),
        waiting: waiting.length,
        waitingKinds: [...new Set(waiting.map(({ kind }) => kind))],
        unclaimed: new Set(outbox.flatMap((entry) => (entry.unclaimed === undefined || entry.deleted ? [] : [entry.id]))).size,
        unclaimedChanges: outbox.flatMap(({ seq, unclaimed, deleted }) => (unclaimed === undefined || deleted ? [] : [{ seq: seq! }])),
        unclaimedRecords: await this.unclaimedRecords(tx, outbox),
        unclaimedDeletions: outbox.flatMap((entry) => (entry.unclaimed === undefined || !entry.deleted ? [] : [{ seq: entry.seq!, name: entry.name ?? "" }])),
        // A plan that was not sent says it for its title too.
        refused: refused.filter((one) => one.kind !== "savedPlanState" || !refused.some((other) => other.kind === "savedPlan" && other.id === one.id)),
        arriving: state?.incomplete === true,
        held,
      };
    });
  }

  private async unclaimedRecords(tx: IDBTransaction, outbox: readonly OutboxEntry[]): Promise<readonly UnclaimedRecord[]> {
    const found = new Map<string, UnclaimedRecord>();
    for (const { seq, kind, id, body, deleted, unclaimed } of outbox) {
      if (unclaimed === undefined || deleted) continue;
      // A plan and its title are one record to the diver.
      const named = kind === "cylinder" ? valueOf(await this.row(tx, kind, id), "name") : kind === "settings" ? "" : valueOf(await this.row(tx, "savedPlanState", id), "title");
      // A damaged one is not shown, and still named.
      const read = kind === "cylinder" && body !== undefined ? readBody(kind, body, this.now()) : undefined;
      const fill = typeof read === "object" ? read.fields.fill : undefined;
      found.set(id, { kind, id, changes: [...found.get(id)?.changes ?? [], { seq: seq! }], name: typeof named === "string" ? named : "", ...(fill === undefined ? {} : { fill: fill.x as Fill }) });
    }
    return [...found.values()];
  }

  /** Another account is signed in: what waits, and what is changed from now on, waits for the diver. */
  private async noteAnother(tx: IDBTransaction, state: SyncState): Promise<void> {
    // A new note each time, so that an answer from before this one ends nothing.
    tx.objectStore("meta").put({ ...state, elsewhere: newDeviceId() } satisfies SyncState, "sync");
    if (state.elsewhere !== undefined) return;
    for (const entry of await this.outbox(tx)) if (entry.refused === undefined) tx.objectStore("outbox").put({ ...entry, unclaimed: true } satisfies OutboxEntry);
  }

  /** The server refused a call for this account, since another one is signed in. */
  public accountChanged(accountId: string): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId === accountId) await this.noteAnother(tx, state);
    });
  }

  /**
   * Begins or goes on syncing with an account. The first time, every record on this device is noted
   * to be sent. With another account than the last one it stops, unless the diver chose to `replace`
   * it. A deletion was made for the account of its time, so it is not carried to another one: there
   * it would delete a record the diver only asked to add to. On finding another account, whatever
   * is not sent yet waits for the diver: nobody knows since when that one has been signed in.
   * `session`: the signing-in the caller asked for. One that ended since ties the device to nothing.
   * `known`: the note of another account that was here before the server was asked and said that this
   * one is signed in. Only that ends such a wait: with a later note, the answer may be out of date.
   */
  public beginAccount(accountId: string, replace: boolean, known?: string, session?: string): Promise<"started" | "continued" | "other-account" | "ask-again" | "signed-out"> {
    return this.transaction("readwrite", async (tx) => {
      if (session !== undefined && await this.session(tx) !== session) return "signed-out";
      const state = await this.syncState(tx);
      const meta = tx.objectStore("meta");
      if (state?.accountId === accountId) {
        if (state.elsewhere) {
          if (state.elsewhere !== known) return "ask-again";
          const back = { ...state };
          delete (back as { elsewhere?: string }).elsewhere;
          meta.put(back, "sync");
        }
        return "continued";
      }
      if (state !== undefined && !replace) {
        await this.noteAnother(tx, state);
        return "other-account";
      }
      // What had come of the cylinders here goes into them, or this account would get a pressure from
      // before. If the rest is still to come, it never does now, and it could be about any cylinder.
      // Then nothing here is certain to be the latest, and only the diver can look at the cylinders.
      if (state?.cutOff) await each<Row>(tx.objectStore("rows"), (row) => {
        if (row.deleted !== undefined || row.unsure) return;
        const { aside, ...rest } = row;
        this.put(tx, { ...rest, unsure: true, revision: row.revision + 1, ...(aside === undefined ? {} : { pending: { s: stampOf(row, "fill") ?? "", x: aside.x, until: aside.s } }) });
      }, allOfKind("cylinder"));
      for (const [kind, id] of await requested(tx.objectStore("staged").getAllKeys()) as [RecordKind, string][]) {
        const row = kind === "cylinder" ? await this.row(tx, kind, id) : undefined;
        if (row === undefined || row.deleted !== undefined) tx.objectStore("staged").delete([kind, id]);
      }
      await this.publish(tx);
      // Nor does it get one that may be out of date for another reason: another fill waits for the diver's
      // word, or the one here was made under a wrong clock and the server before had one from since.
      const was = await this.replaced(tx);
      const { deviceId, last = "" } = await this.clock(tx);
      await each<Row>(tx.objectStore("rows"), (row) => {
        if (row.deleted !== undefined || row.unsure) return;
        const { aside, fields: { fill }, ...rest } = row;
        const made = fill === undefined ? undefined : parseHlc(fill.s);
        const wrong = state?.refusedAfter !== undefined && made !== undefined && made.deviceId === deviceId && made.ms > state.refusedAfter && mayBeLater(row, was.get(row.id));
        if (aside === undefined && !wrong) return;
        const inUse = wrong ? row.server! : fill;
        this.put(tx, { ...rest, fields: { ...row.fields, fill: inUse }, unsure: true, revision: row.revision + 1, pending: { s: inUse.s, x: aside?.x ?? fill.x, until: aside?.s ?? last } });
      }, allOfKind("cylinder"));
      for (const store of ["outbox", "bodies"] as const) tx.objectStore(store).clear();
      // One that hides a cylinder here stays: its pressure may be an old one with any account.
      const outdated = new Set<string>();
      await each<Row>(tx.objectStore("rows"), (row) => { if (isOutdated(row)) outdated.add(row.id); }, allOfKind("cylinder"));
      // What that server had says nothing of this account.
      await each<Row>(tx.objectStore("rows"), (row) => {
        if (row.server === undefined) return;
        const next = { ...row };
        delete (next as { server?: Stamped }).server;
        tx.objectStore("rows").put(next);
      }, allOfKind("cylinder"));
      for (const key of await requested(tx.objectStore("held").getAllKeys()) as [string, string][]) if (key[0] !== "cylinder" || !outdated.has(key[1])) tx.objectStore("held").delete(key);
      meta.put({ accountId, cursor: 0, ...(state?.refusedAfter === undefined ? {} : { refusedAfter: state.refusedAfter }) } satisfies SyncState, "sync");
      await each<Row>(tx.objectStore("rows"), async (row) => {
        if (row.kind === "cylinder" && outdated.has(row.id)) return;
        if (row.deleted === undefined) await this.queueWhole(tx, row, true);
        else this.drop(tx, row.kind, row.id);
      });
      return "started";
    });
  }

  /**
   * The diver said that these, changed or deleted under another account, belong to this one. Only what
   * they were shown: another tab may have changed more since. Not while another account is signed in.
   */
  public claim(accountId: string, shown: readonly UnclaimedChange[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== accountId || state.elsewhere !== undefined) return;
      for (const entry of await this.outbox(tx)) {
        if (entry.unclaimed === undefined || !shown.some(({ seq }) => seq === entry.seq)) continue;
        const claimed = { ...entry };
        delete (claimed as { unclaimed?: true }).unclaimed;
        tx.objectStore("outbox").put(claimed);
      }
    });
  }

  /** The diver said that these, deleted under another account, stay in this one. It comes back with the next sync, which reads the account from its start. */
  public keepDeleted(accountId: string, deletions: readonly UnclaimedDeletion[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== accountId || state.elsewhere !== undefined) return;
      for (const entry of await this.outbox(tx)) {
        if (entry.unclaimed === undefined || !entry.deleted || !deletions.some(({ seq }) => seq === entry.seq)) continue;
        this.unqueue(tx, entry.seq!);
        this.drop(tx, entry.kind, entry.id);
      }
      tx.objectStore("meta").put({ ...state, cursor: 0, incomplete: true } satisfies SyncState, "sync");
    });
  }

  /**
   * The diver said that these, changed under another account, do not belong to this one. The account's
   * version comes back with the next sync, which reads it from its start. What the account never had is
   * gone. A record changed again since the diver was asked stays, and so does everything once a tab
   * signed out of `session`. Answers with those that went, and for each cylinder whose size, gas, or
   * pressures were among the changes, with those as they were here.
   */
  public discard(accountId: string, shown: readonly UnclaimedChange[], session: string): Promise<Discarded> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== accountId || state.elsewhere !== undefined || await this.session(tx) !== session) return NOTHING_DISCARDED;
      const waiting = (await this.outbox(tx)).filter((entry) => entry.unclaimed === true && !entry.deleted);
      const asked = (id: string) => waiting.every((entry) => entry.id !== id || shown.some(({ seq }) => seq === entry.seq));
      const gone = new Map<string, RecordKey>();
      const fills = new Map<string, Fill>();
      for (const { kind, id, body } of waiting) if (asked(id)) {
        const read = kind === "cylinder" && body !== undefined ? readBody(kind, body, this.now()) : undefined;
        const fill = typeof read === "object" && read.fields.fill !== undefined ? valueOf(await this.row(tx, kind, id), "fill") : undefined;
        if (fill !== undefined) fills.set(id, fill as Fill);
        // A plan and its title go together: neither is shown without the other.
        for (const one of kind === "savedPlan" || kind === "savedPlanState" ? ["savedPlan", "savedPlanState"] as const : [kind]) gone.set(pathOf(one, id), [one, id]);
      }
      if (gone.size === 0) return NOTHING_DISCARDED;
      for (const entry of await this.outbox(tx)) if (gone.has(pathOf(entry.kind, entry.id))) this.unqueue(tx, entry.seq!);
      for (const [kind, id] of gone.values()) this.drop(tx, kind, id);
      tx.objectStore("meta").put({ ...state, cursor: 0, incomplete: true } satisfies SyncState, "sync");
      return { keys: [...gone.values()], fills };
    });
  }

  private async session(tx: IDBTransaction): Promise<string> { return await requested(tx.objectStore("meta").get("session")) as string | undefined ?? ""; }
  /** The browser signs out. Whatever a sync in any tab still brings is for before, and is dropped. */
  public endSession(): Promise<void> {
    return this.transaction("readwrite", async (tx) => { tx.objectStore("meta").put(newDeviceId(), "session"); });
  }

  /** What each waiting plan takes in the account, by its place in the outbox. */
  private readonly planSizes = new Map<number, number>();

  /** The body of a saved plan as it is sent, made once and kept. Undefined when it is gone, or why it cannot go. */
  private async planBody(entry: OutboxEntry): Promise<string | "too-large" | undefined> {
    const seq = entry.seq!;
    const [row, made] = await this.transaction("readonly", async (tx) => [await this.row(tx, entry.kind, entry.id), await requested(tx.objectStore("bodies").get(seq)) as string | undefined] as const);
    if (made !== undefined) return made;
    // Deleted meanwhile, and its note with it.
    if (row === undefined || row.deleted !== undefined) return undefined;
    const text = writeBody(row.fields);
    // The other device unpacks no more than this.
    if (byteLength(text) > MAX_UNPACKED_BYTES) return "too-large";
    const body = await pack(text);
    if (byteLength(body) > maxBodyBytes(entry.kind)) return "too-large";
    return this.transaction("readwrite", async (tx) => {
      if (await requested(tx.objectStore("outbox").getKey(seq)) === undefined) return undefined;
      // Another tab may have made it first.
      const first = await requested(tx.objectStore("bodies").get(seq)) as string | undefined;
      if (first !== undefined) return first;
      tx.objectStore("bodies").put(body, seq);
      return body;
    });
  }

  /**
   * What fits in a full account. Deletions first and alone, since they make room for more than `room`
   * says and nothing can keep them out, and then what takes no room. Then what a diver could be hurt
   * by: what is in each cylinder, and whether it is in use. The server keeps room for those alone, so
   * nothing else can take it, whatever goes first. A plan goes alone, once nothing smaller is left to go.
   */
  private async fitting(entries: readonly OutboxEntry[], { room, free }: Exclude<Sending, string>): Promise<readonly OutboxEntry[]> {
    for (const first of [entries.filter((entry) => entry.deleted), entries.filter((entry) => free.has(versionKeyOf(entry)))]) if (first.length > 0) return first;
    const plans = entries.filter((entry) => entry.kind === "savedPlan");
    // A title goes nowhere before its plan.
    const later = new Set(plans.map((entry) => entry.id));
    const fills = entries.filter((entry) => says(entry, "fill"));
    const urgent = [...fills, ...entries.filter((entry) => says(entry, "archive") && !fills.includes(entry))];
    const others = entries.filter((entry) => entry.kind !== "savedPlan" && !urgent.includes(entry) && !(entry.kind === "savedPlanState" && later.has(entry.id)));
    const chosen: OutboxEntry[] = [];
    for (const [some, space] of [[urgent, room.fills], [others, room.small]] as const) {
      let left = space;
      for (const entry of some) {
        const size = sizeOf(entry);
        if (size > left) continue;
        left -= size;
        chosen.push(entry);
      }
      // Each kind alone: together, the server would hold both to the smaller limit.
      if (chosen.length > 0) return chosen;
    }
    for (const plan of plans) {
      // Read once: this runs for each page of an answer, and plans are large.
      if ((this.planSizes.get(plan.seq!) ?? 0) > room.plans) continue;
      const body = await this.planBody(plan);
      if (body !== undefined && body !== "too-large") this.planSizes.set(plan.seq!, sizeOf({ body }));
      if (body === undefined || (body !== "too-large" && sizeOf({ body }) > room.plans)) continue;
      chosen.push(plan);
      // One too large for any account is noted as that, and does not go.
      if (body !== "too-large") break;
    }
    return chosen;
  }

  /** What to send next of `sending`, or undefined when this device no longer syncs with the account. */
  public async nextBatch(accountId: string, sending: Sending = "all"): Promise<Batch | undefined> {
    const read = await this.transaction("readwrite", async (tx) => ({ state: await this.syncState(tx), session: await this.session(tx), clock: await this.clock(tx) }));
    if (read.state?.accountId !== accountId) return undefined;
    const repair = read.state.refusedAfter !== undefined;
    if (sending === "nothing" || repair) return { accountId, session: read.session, deviceId: read.clock.deviceId, cursor: read.state.cursor, changes: [], entries: [], ...(repair ? { repair } : {}) };
    const outbox = await this.transaction("readonly", (tx) => this.outbox(tx));
    const changes: PushedChange[] = [];
    const entries: number[] = [];
    const unsent = new Set(outbox.flatMap((entry) => (entry.kind === "savedPlan" && entry.refused !== undefined ? [entry.id] : [])));
    let bytes = 0;
    const all = outbox.filter((entry) => entry.refused === undefined && entry.unclaimed === undefined);
    // An account can be full after any batch, so what matters most goes first here too.
    const rank = (entry: OutboxEntry) => (entry.deleted ? 0 : says(entry, "fill") ? 1 : says(entry, "archive") ? 2 : entry.kind === "cylinder" ? 3 : entry.kind === "settings" ? 4 : 5);
    const ready = sending === "all" ? [...all].sort((a, b) => rank(a) - rank(b)) : await this.fitting(all, sending);
    // All that waits of one cylinder goes together, since the other devices would show what came of it.
    const together = [...new Set(ready.map((entry) => (entry.kind === "cylinder" ? entry.id : entry)))].flatMap((one) => (typeof one === "string" ? ready.filter((entry) => entry.kind === "cylinder" && entry.id === one) : [one]));
    for (const [index, entry] of together.entries()) {
      if (changes.length === MAX_CHANGES_PER_PUSH) break;
      if (entry.kind === "cylinder" && together[index - 1]?.id !== entry.id && changes.length > 0) {
        const all = together.filter((other) => other.kind === "cylinder" && other.id === entry.id);
        if (changes.length + all.length > MAX_CHANGES_PER_PUSH || bytes + all.reduce((sum, other) => sum + byteLength(JSON.stringify(other)), 0) > BATCH_BYTES) break;
      }
      const { seq, kind, id, hlc, deleted } = entry;
      let body: string | null = entry.body ?? null;
      if (kind === "savedPlan" && !deleted) {
        const made = await this.planBody(entry);
        if (made === undefined) continue;
        body = made;
      }
      // A title goes nowhere without its plan.
      if (body === "too-large" || (body !== null && byteLength(body) > maxBodyBytes(kind)) || (kind === "savedPlanState" && unsent.has(id))) {
        await this.refuse(accountId, { kind, id, hlc }, "too-large");
        if (kind === "savedPlan") unsent.add(id);
        continue;
      }
      const change: PushedChange = { kind, id, hlc, deleted, body };
      const size = byteLength(JSON.stringify(change)) + 1;
      if (changes.length > 0 && bytes + size > BATCH_BYTES) break;
      bytes += size;
      changes.push(change);
      entries.push(seq!);
    }
    const given = await this.transaction("readwrite", async (tx) => {
      const store = tx.objectStore("outbox");
      const now = await Promise.all(entries.map(async (seq) => await requested(store.get(seq)) as OutboxEntry | undefined));
      if (now.some((entry) => entry === undefined)) return false;
      for (const entry of now) {
        if (!entry!.tried) store.put({ ...entry!, tried: true } satisfies OutboxEntry);
        if (says(entry!, "fill")) await this.noteGiven(tx, entry!.id, fieldsIn(entry!.body!).fill);
      }
      return true;
    });
    // Changed again in another tab meanwhile, and that is in one of its entries now.
    if (!given) return this.nextBatch(accountId, sending);
    return { accountId, session: read.session, deviceId: read.clock.deviceId, cursor: read.state.cursor, changes, entries };
  }

  private async noteGiven(tx: IDBTransaction, id: string, fill: Stamped): Promise<void> {
    const row = await this.row(tx, "cylinder", id);
    const mark = givenMark(fill);
    if (row === undefined || row.given?.includes(mark)) return;
    // No screen shows it, so no tab has to read it again.
    tx.objectStore("rows").put({ ...row, given: [...row.given ?? [], mark].slice(-GIVEN_KEPT) } satisfies Row);
  }

  /** Reads a version, the text of its body given. */
  private decoded(change: Pick<PulledChange, "kind" | "id" | "hlc" | "deleted">, text: string | undefined): Decoded {
    const { kind, hlc, deleted } = change;
    if (!isKind(kind)) return { reason: "unknown-kind" };
    const stamp = parseHlc(hlc);
    if (stamp === undefined) return { reason: "invalid" };
    // A deletion is final whatever its time, so a clock that is behind must not hold one back.
    if (deleted) return kind === "cylinder" || kind === "savedPlan" ? { deleted: true } : { reason: "invalid" };
    if (stamp.ms > this.now() + DAY_MS) return { reason: "ahead" };
    if (text === undefined) return { reason: "invalid" };
    const read = readBody(kind, text, this.now());
    if (typeof read === "string") return { reason: read };
    const plan = kind === "savedPlan" ? read.fields.plan.x as { readonly id: string } : undefined;
    return plan !== undefined && plan.id !== change.id ? { reason: "invalid" } : read;
  }
  private async decode(change: PulledChange): Promise<Decoded> {
    return this.decoded(change, change.body === null ? undefined : change.kind === "savedPlan" ? await unpack(change.body) : change.body);
  }

  /**
   * Puts a version aside until the last page is here, or as one this app cannot use. Of a record's
   * versions only the merged one is kept, so however long the account's past is, this is no larger
   * than its records.
   */
  private async stage(tx: IDBTransaction, change: PulledChange, decoded: Decoded): Promise<void> {
    const { kind, id, hlc } = change;
    if ("reason" in decoded) {
      tx.objectStore("held").put({ ...change, reason: decoded.reason, decoder: DECODER } satisfies HeldEntry);
      return;
    }
    if (!isKind(kind)) return;
    const row = await requested(tx.objectStore("staged").get([kind, id])) as Row | undefined;
    const merged = mergeRow(row, "deleted" in decoded ? { kind, id, fields: {}, deleted: hlc } : { kind, id, fields: decoded.fields });
    if (merged !== row) tx.objectStore("staged").put(merged);
    // No later change is ordered against a deletion, so one from a clock far ahead does not pull this one along.
    if ("deleted" in decoded) return;
    const clock = await this.clock(tx);
    tx.objectStore("meta").put({ ...clock, last: Object.values(decoded.fields).reduce((last, field) => laterHlc(last, field.s), laterHlc(clock.last, hlc)), seen: Object.values(decoded.fields).reduce((last, field) => laterHlc(last, field.s), laterHlc(clock.seen, hlc)) } satisfies Clock, "clock");
  }

  /**
   * Takes out of what waits here all that the server has: what got there though its answer was lost,
   * and what a later value there has replaced. Answers with the changes of which nothing is left. A
   * value with the same stamp has to be the same, since a copied browser profile can make another.
   */
  private async arrived(tx: IDBTransaction, changes: readonly (PushedChange | PulledChange)[]): Promise<readonly number[]> {
    if (changes.length === 0) return [];
    const there = new Map<string, (PushedChange | PulledChange)[]>();
    for (const change of changes) there.set(pathOf(change.kind, change.id), [...there.get(pathOf(change.kind, change.id)) ?? [], change]);
    const arrived: number[] = [];
    for (const entry of await this.outbox(tx)) {
      const versions = there.get(pathOf(entry.kind, entry.id));
      if (versions === undefined || entry.refused !== undefined) continue;
      if (entry.deleted || entry.kind === "savedPlan") {
        const same = versions.filter((change) => change.hlc === entry.hlc && change.deleted === entry.deleted);
        if (!entry.tried || same.length === 0) continue;
        const body = entry.deleted ? null : await requested(tx.objectStore("bodies").get(entry.seq!)) as string | undefined;
        if (same.some((change) => change.body === body)) arrived.push(entry.seq!);
        continue;
      }
      const left = { ...fieldsIn(entry.body!) };
      const all = Object.keys(left).length;
      for (const change of versions) {
        const read = change.deleted || change.body === null ? undefined : this.decoded(change, change.body);
        if (read === undefined || !("fields" in read)) continue;
        for (const [name, theirs] of Object.entries(read.fields)) {
          const mine = left[name];
          if (mine !== undefined && (theirs.s > mine.s || (theirs.s === mine.s && markOf(theirs.x) === markOf(mine.x)))) delete left[name];
        }
      }
      const count = Object.keys(left).length;
      if (count === 0) arrived.push(entry.seq!);
      else if (count < all) {
        const clock = await this.clock(tx);
        // A new stamp, since the server may know the whole of it under the old one.
        const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
        tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
        const { was, create, ...rest } = entry;
        void create;
        tx.objectStore("outbox").put({ ...rest, hlc, body: writeBody(left), ...(was === undefined || left.fill === undefined ? {} : { was }) } satisfies OutboxEntry);
      }
    }
    return arrived;
  }

  /** The server has this fill now. No screen shows that, so no tab has to read the cylinder again. */
  private async noteServer(tx: IDBTransaction, id: string, fill: Stamped): Promise<void> {
    const row = await this.row(tx, "cylinder", id);
    if (row !== undefined && row.deleted === undefined) tx.objectStore("rows").put(knownThere(row, fill));
  }

  /** The earliest fill that this device's unsent changes to each cylinder replaced. */
  private async replaced(tx: IDBTransaction): Promise<ReadonlyMap<string, string>> {
    const was = new Map<string, string>();
    for (const entry of await this.outbox(tx)) if (entry.was !== undefined && (was.get(entry.id) ?? entry.was) >= entry.was) was.set(entry.id, entry.was);
    return was;
  }

  /** Makes everything put aside the records of this device, all at once, and answers with those that changed. */
  private async publish(tx: IDBTransaction): Promise<readonly RecordKey[]> {
    const changed: RecordKey[] = [];
    const hidden = new Set<string>();
    await each<Row>(tx.objectStore("rows"), (row) => { if (isOutdated(row)) hidden.add(row.id); }, allOfKind("cylinder"));
    // In the order of their kinds, so a plan's deletion comes before its state.
    await each<Row>(tx.objectStore("staged"), async (version) => {
      const { kind, id } = version;
      if (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined) return;
      const row = await this.row(tx, kind, id);
      const taken: Row = row?.unsure && version.deleted === undefined ? this.asked(row, version) : mergeRow(row, version);
      const incoming = Object.hasOwn(version.fields, "fill") ? version.fields.fill : undefined;
      const merged = incoming === undefined || taken.deleted !== undefined ? taken : knownThere(taken, incoming);
      if (taken !== row) this.put(tx, merged);
      else if (merged !== row) tx.objectStore("rows").put(merged);
      if (taken === row) return;
      if (merged.deleted !== undefined) await this.forget(tx, kind, id);
      changed.push([kind, id]);
    });
    tx.objectStore("staged").clear();
    await this.markUnread(tx, changed, hidden);
    return changed;
  }

  /** A version of a cylinder only the diver can tell the contents of: everything but these goes in, and these wait for the diver. */
  private asked(row: Row, { kind, id, fields }: Row): Row {
    const { fill, ...rest } = fields;
    const merged = mergeRow(row, { kind, id, fields: rest });
    if (fill === undefined || fill.s <= (row.pending?.s ?? stampOf(row, "fill") ?? "")) return merged;
    return askedOf({ ...merged, revision: row.revision }, fill);
  }

  /** Notes with each cylinder the latest version of it that was kept aside, and adds those where that changed. `hidden`: those not shown until now. */
  private async markUnread(tx: IDBTransaction, changed: RecordKey[], hidden: ReadonlySet<string>): Promise<void> {
    const latest = new Map<string, string>();
    for (const [, id, hlc] of await requested(tx.objectStore("held").getAllKeys(allOfKind("cylinder"))) as [string, string, string, string][]) {
      if (parseHlc(hlc) !== undefined) latest.set(id, laterHlc(latest.get(id), hlc));
    }
    await each<Row>(tx.objectStore("rows"), async (row) => {
      const unread = latest.get(row.id);
      if (row.deleted !== undefined || row.unread === unread) return;
      const next: Row = { ...row, revision: row.revision + 1, ...(unread === undefined ? {} : { unread }) };
      if (unread === undefined) delete (next as { unread?: string }).unread;
      this.put(tx, next);
      if (!changed.some(([kind, id]) => kind === row.kind && id === row.id)) changed.push([row.kind, row.id]);
      // While it was hidden, the device may have begun with another account, which then was not sent this one.
      if (hidden.has(row.id) && !isOutdated(next)) await this.queueWhole(tx, next, false, stampOf(next, "fill"));
    }, allOfKind("cylinder"));
  }

  /**
   * Applies an answer: that the batch arrived, what it brought, and where to go on. `dropped` when
   * this device has moved on meanwhile, so the answer is for a past state, or when `stopped` says
   * that nobody waits for it any more.
   *
   * The server sends every version there was, oldest first. While more is on its way, a cylinder may
   * have a pressure that has long been used, and a plan may lack its title, so nothing is shown
   * before the last page: then all of it becomes the records here in one transaction. Plans are large
   * unpacked, so they are put aside one at a time. Doing that twice changes nothing.
   */
  public async applyPage(batch: Batch, page: SyncPage, stopped: () => boolean = () => false): Promise<readonly RecordKey[] | "dropped"> {
    const current = async (tx: IDBTransaction): Promise<SyncState | undefined> => {
      const state = await this.syncState(tx);
      return stopped() || state?.accountId !== batch.accountId || state.cursor !== batch.cursor || await this.session(tx) !== batch.session ? undefined : state;
    };
    const rest: PulledChange[] = [];
    for (const change of page.changes) {
      if (change.kind !== "savedPlan" || change.deleted) {
        rest.push(change);
        continue;
      }
      const decoded = await this.decode(change);
      const put = await this.transaction("readwrite", async (tx) => {
        if (await current(tx) === undefined) return false;
        await this.stage(tx, change, decoded);
        return true;
      });
      if (!put) return "dropped";
    }
    const ended = new Error("The sync ended.");
    return this.transaction("readwrite", async (tx) => {
      const state = await current(tx);
      if (state === undefined) return "dropped" as const;
      for (const change of rest) await this.stage(tx, change, this.decoded(change, change.body ?? undefined));
      const next = { ...state, cursor: page.cursor, incomplete: true as const } satisfies SyncState;
      if (page.more) (next as { cutOff?: true }).cutOff = true;
      else for (const name of ["incomplete", "cutOff"] as const) delete (next as { incomplete?: true; cutOff?: true })[name];
      tx.objectStore("meta").put(next, "sync");
      const changed = page.more ? [] : await this.publish(tx);
      // What was sent is there too: a change made meanwhile can hold it again.
      const arrived = await this.arrived(tx, [...page.changes, ...batch.changes]);
      for (const seq of new Set([...batch.entries, ...arrived])) this.unqueue(tx, seq);
      const sent = batch.changes.filter((change) => !change.deleted).map(({ hlc }) => hlc).sort().at(-1);
      if (sent !== undefined) {
        const clock = await this.clock(tx);
        tx.objectStore("meta").put({ ...clock, seen: laterHlc(clock.seen, sent) } satisfies Clock, "clock");
      }
      for (const { kind, id, body } of batch.changes) if (kind === "cylinder" && body !== null) {
        const { fill } = fieldsIn(body);
        if (fill !== undefined) await this.noteServer(tx, id, fill);
      }
      // Signed out while this was written: none of it is stored.
      if (stopped()) throw ended;
      return changed;
    }).catch((error: unknown) => {
      if (error === ended) return "dropped" as const;
      throw error;
    });
  }

  /**
   * Reads what was kept aside again, one at a time: the app may be newer now, or the date reached.
   * What can be used now waits for the end of the next sync with the rest, since the server may have
   * a later version that has not come here yet.
   */
  public async retryHeld(): Promise<void> {
    const keys = await this.transaction("readonly", (tx) => requested(tx.objectStore("held").getAllKeys()));
    for (const key of keys) {
      const held = await this.transaction("readonly", async (tx) => await requested(tx.objectStore("held").get(key)) as HeldEntry | undefined);
      if (held === undefined || (held.reason !== "ahead" && held.decoder === DECODER)) continue;
      const { seq, kind, id, hlc, deviceId, deleted, body } = held;
      const change: PulledChange = { seq, kind, id, hlc, deviceId, deleted, body };
      const decoded = await this.decode(change);
      if ("reason" in decoded && decoded.reason === held.reason && held.decoder === DECODER) continue;
      await this.transaction("readwrite", async (tx) => {
        const state = await this.syncState(tx);
        if (state === undefined || await requested(tx.objectStore("held").getKey(key)) === undefined) return;
        tx.objectStore("held").delete(key);
        await this.stage(tx, change, decoded);
        if (!("reason" in decoded)) tx.objectStore("meta").put({ ...state, incomplete: true } satisfies SyncState, "sync");
      });
    }
  }

  /** The server refused a change for its date, at this time of its own. */
  public clockRefused(accountId: string, serverNow: number): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId === accountId) tx.objectStore("meta").put({ ...state, refusedAfter: Math.min(state.refusedAfter ?? Infinity, serverNow + MAX_AHEAD_MS) } satisfies SyncState, "sync");
    });
  }

  /** Whether this device's clock is close enough to the server's by now. While it is not, the diver has to set it. */
  public isClockRight(serverNow: number): boolean { return this.now() <= serverNow + MAX_AHEAD_MS; }

  /**
   * Gives the changes that were made while this device's clock was ahead a stamp of now, in the
   * order they were made. The server takes none that is ahead of its own time, so no other device
   * has seen them. Call it only once everything the server has is here. Nobody knows when these
   * changes were really made, so where another device filled the same cylinder since, its fill is the
   * one that counts, and the one made here is put to the diver. Answers with the records that changed.
   */
  public repairClock(accountId: string, serverNow: number): Promise<readonly RecordKey[]> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== accountId) return [];
      const { refusedAfter = Infinity, ...rest } = state;
      tx.objectStore("meta").put(rest satisfies SyncState, "sync");
      const clock = await this.clock(tx);
      // Another device's stamp later than that time can be right. One of this device never went out.
      const isAhead = (stamp: string | undefined): stamp is string => {
        const parts = stamp === undefined ? undefined : parseHlc(stamp);
        return parts !== undefined && (parts.ms > serverNow + MAX_AHEAD_MS || (parts.deviceId === clock.deviceId && parts.ms > refusedAfter));
      };
      const ahead = new Set<string>();
      let last = formatHlc(serverNow, 0, clock.deviceId);
      // Another clock can be a little ahead too, and what is stamped again has to come after what that one made.
      if (clock.seen !== undefined && !isAhead(clock.seen)) last = laterHlc(last, clock.seen);
      const unclaimed = new Set<string>();
      const unsent = new Set<string>();
      const was = await this.replaced(tx);
      for (const entry of await this.outbox(tx)) {
        if (!isAhead(entry.hlc)) continue;
        this.unqueue(tx, entry.seq!);
        unsent.add(pathOf(entry.kind, entry.id));
        if (entry.unclaimed) unclaimed.add(entry.id);
      }
      // Only what was made here: a deletion from elsewhere can have any time, and is not this device's to change.
      const concerns = (row: Row): boolean => unsent.has(pathOf(row.kind, row.id)) || Object.values(row.fields).some((field) => isAhead(field.s));
      await each<Row>(tx.objectStore("rows"), (row) => {
        for (const stamp of [...(row.deleted === undefined ? [] : [row.deleted]), ...Object.values(row.fields).map((field) => field.s)]) {
          if (!isAhead(stamp)) last = laterHlc(last, stamp);
          else if (concerns(row)) ahead.add(stamp);
        }
      });
      const again = new Map<string, string>();
      for (const stamp of [...ahead].sort()) {
        last = nextHlc(last, this.now(), clock.deviceId);
        again.set(stamp, last);
      }
      tx.objectStore("meta").put({ ...clock, last } satisfies Clock, "clock");
      const changed: RecordKey[] = [];
      await each<Row>(tx.objectStore("rows"), async (row) => {
        if (!concerns(row)) return;
        const { server } = row;
        const base = was.get(row.id);
        const wrong = isAhead(stampOf(row, "fill"));
        const gives = wrong && mayBeLater(row, base);
        // The other devices ask about a fill of theirs made after the last one this device knew of.
        const known = [base, server?.s, ...(row.given ?? []).map((mark) => mark.split(" ")[0])].filter((stamp) => stamp !== undefined && stamp !== "" && !isAhead(stamp)).sort().at(-1);
        const next: Row = {
          ...row,
          fields: Object.fromEntries(Object.entries(row.fields).map(([name, field]) => [name, gives && name === "fill" ? server! : { ...field, s: again.get(field.s) ?? field.s, ...(wrong && name === "fill" && known !== undefined ? { after: known } : {}) }])),
          ...(row.deleted === undefined ? {} : { deleted: again.get(row.deleted) ?? row.deleted }),
          ...(gives ? { aside: { s: last, x: row.fields.fill.x, made: last }, revision: row.revision + 1 } : {}),
        };
        this.put(tx, next);
        if (gives) changed.push([row.kind, row.id]);
        await this.queueWhole(tx, next, false, gives ? server!.s : base);
      });
      // What waited for the diver goes on waiting.
      if (unclaimed.size > 0) for (const entry of await this.outbox(tx)) if (unclaimed.has(entry.id)) tx.objectStore("outbox").put({ ...entry, unclaimed: true } satisfies OutboxEntry);
      return changed;
    });
  }

  /**
   * The diver chose between the fill of a cylinder and the one put aside. When the cylinder is not
   * at the `version` they saw any more, the choice was not about it, or another tab has their answer.
   * `correct`: neither is right, and what is here shows in Tank Bank to be corrected.
   */
  public settleAside(id: string, use: boolean | "correct", version: string | undefined): Promise<Row | undefined> {
    return this.transaction("readwrite", async (tx) => {
      const row = await this.row(tx, "cylinder", id);
      const other = row === undefined ? undefined : otherFill(row);
      if (row === undefined || (other === undefined && !row.unsure) || versionOf(row) !== version) throw new FillChanged();
      if (use === "correct") this.put(tx, { ...settled(row), unsure: true, mend: true, revision: row.revision + 1 });
      else {
        if (!row.unsure) this.put(tx, { ...settled(row), revision: row.revision + 1 });
        // Also when it stays as it is: a change made now, so that none from before the answer comes back.
        await this.change(tx, { kind: "cylinder", id, values: { fill: use && other !== undefined ? other : row.fields.fill.x } }, true);
      }
      return this.row(tx, "cylinder", id);
    });
  }

  /** The server cannot take this one. It stays on this device and is counted, and the rest goes on. */
  public refuse(accountId: string, key: VersionKey, reason: RefusedReason): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      if ((await this.syncState(tx))?.accountId !== accountId) return;
      for (const entry of await this.outbox(tx)) if (entry.kind === key.kind && entry.id === key.id && entry.hlc === key.hlc) tx.objectStore("outbox").put({ ...entry, refused: reason } satisfies OutboxEntry);
    });
  }

  /**
   * Takes another device id, when the server holds something else under a stamp of this one: a copied
   * browser profile makes two devices with one id. What waits keeps its stamps and is sent under the new id.
   */
  public renewDevice(): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const { last, seen } = await this.clock(tx);
      const parts = last === undefined ? undefined : parseHlc(last);
      const deviceId = newDeviceId();
      tx.objectStore("meta").put({ deviceId, ...(seen === undefined ? {} : { seen }), ...(parts === undefined ? {} : { last: formatHlc(parts.ms, parts.counter + 1, deviceId) }) } satisfies Clock, "clock");
    });
  }

  /** Notes the time of a sync that came to its end. False when the browser signed out, or began with another account, before that. */
  public finished({ accountId, session }: Batch): Promise<boolean> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== accountId || await this.session(tx) !== session) return false;
      tx.objectStore("meta").put({ ...state, syncedAt: this.now() } satisfies SyncState, "sync");
      return true;
    });
  }
}
