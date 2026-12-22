/**
 * The records that can sync, in IndexedDB: unit choices, cylinders, and saved plans. A change and
 * the note that it has to be sent are one transaction here, so one is never stored without the
 * other, and a page from the server is applied whole or not at all. `localStorage` promises that
 * only within one key, and holds about 5 MB, which a few long plans fill.
 */
import { MAX_AHEAD_MS, MAX_CHANGES_PER_PUSH, maxBodyBytes, type PulledChange, type PushedChange, type SyncPage, type VersionKey } from "../sync/transport";
import { MAX_UNPACKED_BYTES, pack, unpack } from "../sync/compress";
import { DAY_MS, mergeRow, readBody, stamped, writeBody, type BodyProblem, type Fields, type RecordKind, type Row, type Values } from "./fields";
import { formatHlc, laterHlc, nextHlc, parseHlc, unknownTime } from "./hlc";

export const DATABASE_NAME = "barefoot-planner";
const DATABASE_VERSION = 1;
const STORES = ["rows", "outbox", "held", "meta"] as const;
/** One request stays under the Worker's 1,500,000 bytes with everything around the changes. */
const BATCH_BYTES = 1_450_000;
const OPEN_TIMEOUT_MS = 8_000;
/** Raise it when `readBody` or the checks take what they refused before: what was unreadable is then read again. */
const DECODER = 1;

export type RecordKey = readonly [kind: RecordKind, id: string];

/** A change this device makes. `create` also starts a record that is not there. */
export type Operation =
  | { readonly kind: RecordKind; readonly id: string; readonly values: Values; readonly create?: boolean }
  | { readonly kind: "cylinder" | "savedPlan"; readonly id: string; readonly deleted: true };

/** What an older version of the app had stored: the values, taken as saved at an unknown time. */
export type LegacyRecord = {
  readonly kind: RecordKind;
  readonly id: string;
  readonly values: Values;
  /** Values that may never have been chosen. They are not taken over, unless they change later. */
  readonly untouched?: readonly string[];
};
export type TakenOver = {
  /** Names this database. The mark in `localStorage` holds it too, so a database that was lost is noticed. */
  readonly generation: string;
  readonly changed: readonly RecordKey[];
  /** Changed by an older version of the app after they were changed here. The older version's change was not taken. */
  readonly conflicts: readonly RecordKey[];
};

export type SyncState = {
  readonly accountId: string;
  readonly cursor: number;
  readonly syncedAt?: number;
  /** The browser is signed in to another account. What is changed meanwhile is not sent before the diver says so. */
  readonly elsewhere?: true;
};
export type HeldReason = BodyProblem | "unknown-kind";
export type RefusedReason = "too-large" | "invalid";
export type SyncOverview = {
  /** Undefined on a device where syncing was never started. */
  readonly state?: SyncState;
  /** Changes that wait to be sent. */
  readonly waiting: number;
  /** Records changed while the browser was signed in to another account. They wait for the diver's word. */
  readonly unclaimed: number;
  /** Whether part of what the server had is here and the rest is still to come. */
  readonly arriving: boolean;
  /** Records too large or otherwise not taken by the server. They stay on this device. */
  readonly refused: readonly { readonly kind: RecordKind; readonly id: string; readonly reason: RefusedReason }[];
  /** Why each version from another device was kept aside. */
  readonly held: readonly HeldReason[];
};
export type Batch = { readonly accountId: string; readonly deviceId: string; readonly cursor: number; readonly changes: readonly PushedChange[]; readonly entries: readonly number[] };

/** A change to send. A saved plan's body is made when it is first sent, and kept: sent again, it must be the same. */
type OutboxEntry = { readonly seq?: number; readonly kind: RecordKind; readonly id: string; readonly hlc: string; readonly deleted: boolean; readonly body?: string; readonly refused?: RefusedReason; readonly unclaimed?: true };
/** `arriving`: nothing is wrong with it. More of the account is on its way, and it may be out of date until all is here. */
type HeldEntry = PulledChange & { readonly reason: HeldReason | "arriving"; readonly decoder?: number };
type Clock = { readonly deviceId: string; readonly last?: string };
/**
 * For each record an older version stored, a mark of each value as it was last seen there, and the
 * stamp the value had here once it was taken over.
 */
type Taken = Readonly<Record<string, { readonly marks: Readonly<Record<string, string>>; readonly stamps: Readonly<Record<string, string>> }>>;
type Decoded = { readonly fields: Fields } | { readonly deleted: true } | { readonly reason: HeldReason };

/** The change was to a record that is no longer there: another device or tab deleted it. */
export class RecordGone extends Error {
  public constructor() { super("This record was deleted on another device or in another tab."); }
}

const requested = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("The database refused a request."));
});

const stampOf = (row: Row | undefined, name: string): string | undefined => (row !== undefined && Object.hasOwn(row.fields, name) ? row.fields[name].s : undefined);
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
        db.createObjectStore("held", { keyPath: ["kind", "id", "hlc", "deviceId"] });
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
    tx.objectStore("rows").put(row);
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
  public read(keys: readonly RecordKey[]): Promise<readonly (Row | undefined)[]> { return this.transaction("readonly", (tx) => Promise.all(keys.map(([kind, id]) => this.row(tx, kind, id)))); }

  /** Differs whenever a row was written since it was last asked for. */
  public token(): Promise<string | undefined> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("meta").get("token")) as string | undefined); }
  /** Absent in a database that never took over the records: a new one, or one the browser made after it lost the old. */
  public generation(): Promise<string | undefined> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("meta").get("generation")) as string | undefined); }

  /** Nothing of a deleted record waits to be sent, and nothing kept aside can bring it back. */
  private async forget(tx: IDBTransaction, kind: RecordKind, id: string): Promise<void> {
    const belongs = (entry: { readonly kind: string; readonly id: string }) => entry.id === id && (entry.kind === kind || (kind === "savedPlan" && entry.kind === "savedPlanState"));
    for (const entry of await this.outbox(tx)) if (belongs(entry) && !entry.deleted) tx.objectStore("outbox").delete(entry.seq!);
    for (const entry of await requested(tx.objectStore("held").getAll()) as HeldEntry[]) if (belongs(entry)) tx.objectStore("held").delete([entry.kind, entry.id, entry.hlc, entry.deviceId]);
    if (kind === "savedPlan") this.drop(tx, "savedPlanState", id);
  }

  /** Notes a change to send. One made for no account yet, or to a record with such a change, waits for the diver. `fresh`: none waits yet. */
  private async queue(tx: IDBTransaction, state: SyncState, entry: OutboxEntry, fresh = false): Promise<void> {
    const unclaimed = state.elsewhere === true || (!fresh && (await this.outbox(tx)).some((other) => other.unclaimed === true && other.id === entry.id));
    tx.objectStore("outbox").add({ ...entry, ...(unclaimed ? { unclaimed } : {}) } satisfies OutboxEntry);
  }

  /** Stores one change with its note to send it, when this device syncs. */
  private async change(tx: IDBTransaction, operation: Operation): Promise<void> {
    const { kind, id } = operation;
    const row = await this.row(tx, kind, id);
    const gone = row === undefined ? !("create" in operation && operation.create === true) : row.deleted !== undefined;
    if (gone || (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined)) throw new RecordGone();
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    const state = await this.syncState(tx);
    if ("deleted" in operation) {
      this.put(tx, mergeRow(row, { kind, id, fields: {}, deleted: hlc }));
      // Asked before `forget` takes away the changes that waited for the diver.
      if (state !== undefined) await this.queue(tx, state, { kind, id, hlc, deleted: true });
      await this.forget(tx, kind, id);
      return;
    }
    const fields = stamped(operation.values, hlc);
    this.put(tx, mergeRow(row, { kind, id, fields }));
    if (state !== undefined) await this.queue(tx, state, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(fields) }) });
  }

  /** Stores changes made here together, or none of them. */
  public write(operations: readonly Operation[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => { for (const operation of operations) await this.change(tx, operation); });
  }

  /**
   * Takes over what an older version of the app stored. Nobody knows when it was changed, so any
   * change made since comes after it. A tab still running the older version can go on writing there.
   * What it changes later is taken over as a change made now, but only where the value here is still
   * the one it started from: otherwise nobody knows which of the two is newer, and what is here
   * stays. A record missing there is not deleted here.
   */
  public takeOver(records: readonly LegacyRecord[], generation: string): Promise<TakenOver> {
    return this.transaction("readwrite", async (tx) => {
      const meta = tx.objectStore("meta");
      const known = await requested(meta.get("generation")) as string | undefined;
      if (known === undefined) meta.put(generation, "generation");
      const taken = { ...(await requested(meta.get("taken")) as Taken | undefined) };
      const { deviceId } = await this.clock(tx);
      const changed: RecordKey[] = [];
      const conflicts: RecordKey[] = [];
      for (const { kind, id, values, untouched = [] } of records) {
        const path = pathOf(kind, id);
        const marks = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, markOf(value)]));
        const before = Object.hasOwn(taken, path) ? taken[path] : undefined;
        const row = await this.row(tx, kind, id);
        const stamps = (now: Row | undefined, names: readonly string[]) => Object.fromEntries(names.flatMap((name) => { const stamp = stampOf(now, name); return stamp === undefined ? [] : [[name, stamp]]; }));
        if (before === undefined) {
          const fields = stamped(Object.fromEntries(Object.entries(values).filter(([name]) => !untouched.includes(name))), unknownTime(deviceId));
          const merged = Object.keys(fields).length === 0 ? row : mergeRow(row, { kind, id, fields });
          taken[path] = { marks, stamps: stamps(merged, Object.keys(values)) };
          if (merged === undefined || merged === row) continue;
          this.put(tx, merged);
          changed.push([kind, id]);
          if ((await this.syncState(tx)) !== undefined) await this.queueWhole(tx, merged);
          continue;
        }
        const newer = Object.entries(values).filter(([name]) => before.marks[name] !== marks[name]);
        if (newer.length === 0) continue;
        taken[path] = { ...before, marks };
        // A calculated plan never changes, and a record that is gone here stays gone.
        if (kind === "savedPlan" || (row === undefined ? kind !== "settings" : row.deleted !== undefined)) continue;
        const untold = newer.filter(([name, value]) => stampOf(row, name) === undefined || markOf(row!.fields[name].x) !== markOf(value));
        const free = untold.filter(([name]) => stampOf(row, name) === before.stamps[name]);
        if (free.length < untold.length) conflicts.push([kind, id]);
        if (free.length === 0) continue;
        await this.change(tx, { kind, id, values: Object.fromEntries(free), create: true });
        taken[path] = { marks, stamps: { ...before.stamps, ...stamps(await this.row(tx, kind, id), free.map(([name]) => name)) } };
        changed.push([kind, id]);
      }
      meta.put(taken, "taken");
      return { generation: known ?? generation, changed, conflicts };
    });
  }

  /** Notes that all of a record has to be sent. Its fields keep the stamps they have. */
  private async queueWhole(tx: IDBTransaction, row: Row, fresh = false): Promise<void> {
    const state = await this.syncState(tx);
    if (state === undefined) return;
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    const { kind, id } = row;
    if (row.deleted !== undefined) await this.queue(tx, state, { kind, id, hlc: row.deleted, deleted: true }, fresh);
    else if (Object.keys(row.fields).length > 0) await this.queue(tx, state, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(row.fields) }) }, fresh);
  }

  public overview(): Promise<SyncOverview> {
    return this.transaction("readonly", async (tx) => {
      const [state, outbox, held] = [await this.syncState(tx), await this.outbox(tx), await requested(tx.objectStore("held").getAll()) as HeldEntry[]];
      const refused = outbox.flatMap(({ kind, id, refused: reason }) => reason === undefined ? [] : [{ kind, id, reason }]);
      return {
        ...(state === undefined ? {} : { state }),
        waiting: outbox.filter((entry) => entry.refused === undefined && entry.unclaimed === undefined).length,
        unclaimed: new Set(outbox.flatMap((entry) => (entry.unclaimed === undefined ? [] : [entry.id]))).size,
        // A plan that was not sent says it for its title too.
        refused: refused.filter((one) => one.kind !== "savedPlanState" || !refused.some((other) => other.kind === "savedPlan" && other.id === one.id)),
        arriving: held.some(({ reason }) => reason === "arriving"),
        held: held.flatMap(({ reason }) => (reason === "arriving" ? [] : [reason])),
      };
    });
  }

  /**
   * Begins or goes on syncing with an account. The first time, every record on this device is noted
   * to be sent. With another account than the last one it stops, unless the diver chose to `replace`
   * it. A deletion was made for the account of its time, so it is not carried to another one: there
   * it would delete a record the diver only asked to add to.
   */
  public beginAccount(accountId: string, replace: boolean): Promise<"started" | "continued" | "other-account"> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      const meta = tx.objectStore("meta");
      if (state?.accountId === accountId) {
        if (state.elsewhere) meta.put({ accountId, cursor: state.cursor, ...(state.syncedAt === undefined ? {} : { syncedAt: state.syncedAt }) } satisfies SyncState, "sync");
        return "continued";
      }
      if (state !== undefined && !replace) {
        if (!state.elsewhere) meta.put({ ...state, elsewhere: true } satisfies SyncState, "sync");
        return "other-account";
      }
      tx.objectStore("outbox").clear();
      tx.objectStore("held").clear();
      meta.put({ accountId, cursor: 0 } satisfies SyncState, "sync");
      for (const row of await requested(tx.objectStore("rows").getAll()) as Row[]) {
        if (row.deleted === undefined) await this.queueWhole(tx, row, true);
        else this.drop(tx, row.kind, row.id);
      }
      return "started";
    });
  }

  /** The diver said that what was changed under another account belongs to this one. */
  public claim(accountId: string): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      if ((await this.syncState(tx))?.accountId !== accountId) return;
      for (const entry of await this.outbox(tx)) {
        if (entry.unclaimed === undefined) continue;
        const claimed = { ...entry };
        delete (claimed as { unclaimed?: true }).unclaimed;
        tx.objectStore("outbox").put(claimed);
      }
    });
  }

  /** The body of a saved plan as it is sent, made once and kept with its note. Undefined when it is gone, or why it cannot go. */
  private async planBody(entry: OutboxEntry): Promise<string | "too-large" | undefined> {
    const [row] = await this.read([[entry.kind, entry.id]]);
    // Deleted meanwhile, and its note with it.
    if (row === undefined || row.deleted !== undefined) return undefined;
    const text = writeBody(row.fields);
    // The other device unpacks no more than this.
    if (byteLength(text) > MAX_UNPACKED_BYTES) return "too-large";
    const body = await pack(text);
    if (byteLength(body) > maxBodyBytes(entry.kind)) return "too-large";
    return this.transaction("readwrite", async (tx) => {
      const waits = await requested(tx.objectStore("outbox").get(entry.seq!)) as OutboxEntry | undefined;
      if (waits === undefined) return undefined;
      // Another tab may have made it first.
      if (waits.body !== undefined) return waits.body;
      tx.objectStore("outbox").put({ ...waits, body } satisfies OutboxEntry);
      return body;
    });
  }

  /** What to send next, or undefined when this device no longer syncs with the account. */
  public async nextBatch(accountId: string): Promise<Batch | undefined> {
    const read = await this.transaction("readwrite", async (tx) => ({ state: await this.syncState(tx), clock: await this.clock(tx), outbox: await this.outbox(tx) }));
    if (read.state?.accountId !== accountId) return undefined;
    const changes: PushedChange[] = [];
    const entries: number[] = [];
    const unsent = new Set(read.outbox.flatMap((entry) => (entry.kind === "savedPlan" && entry.refused !== undefined ? [entry.id] : [])));
    let bytes = 0;
    for (const entry of read.outbox) {
      if (entry.refused !== undefined || entry.unclaimed !== undefined) continue;
      if (changes.length === MAX_CHANGES_PER_PUSH) break;
      const { seq, kind, id, hlc, deleted } = entry;
      let body: string | null = entry.body ?? null;
      if (kind === "savedPlan" && !deleted && body === null) {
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
    return { accountId, deviceId: read.clock.deviceId, cursor: read.state.cursor, changes, entries };
  }

  /** Reads a version, the text of its body given. */
  private decoded(change: PulledChange, text: string | undefined): Decoded {
    const { kind, hlc, deleted } = change;
    if (!isKind(kind)) return { reason: "unknown-kind" };
    const stamp = parseHlc(hlc);
    if (stamp === undefined) return { reason: "invalid" };
    if (stamp.ms > this.now() + DAY_MS) return { reason: "ahead" };
    if (deleted) return kind === "cylinder" || kind === "savedPlan" ? { deleted: true } : { reason: "invalid" };
    if (text === undefined) return { reason: "invalid" };
    const read = readBody(kind, text, this.now());
    if (typeof read === "string") return { reason: read };
    const plan = kind === "savedPlan" ? read.fields.plan.x as { readonly id: string } : undefined;
    return plan !== undefined && plan.id !== change.id ? { reason: "invalid" } : read;
  }
  private async decode(change: PulledChange): Promise<Decoded> {
    return this.decoded(change, change.body === null ? undefined : change.kind === "savedPlan" ? await unpack(change.body) : change.body);
  }

  /** Merges what was decoded and answers with the records that changed. */
  private async merge(tx: IDBTransaction, versions: readonly { readonly change: PulledChange; readonly decoded: Decoded }[]): Promise<readonly RecordKey[]> {
    const changed = new Map<string, RecordKey>();
    let latest: string | undefined;
    for (const { change, decoded } of versions) {
      const { kind, id, hlc } = change;
      if ("reason" in decoded) {
        tx.objectStore("held").put({ ...change, reason: decoded.reason, decoder: DECODER } satisfies HeldEntry);
        continue;
      }
      if (!isKind(kind)) continue;
      latest = laterHlc(latest, hlc);
      if ("fields" in decoded) for (const field of Object.values(decoded.fields)) latest = laterHlc(latest, field.s);
      if (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined) continue;
      const row = await this.row(tx, kind, id);
      const merged = mergeRow(row, "deleted" in decoded ? { kind, id, fields: {}, deleted: hlc } : { kind, id, fields: decoded.fields });
      if (merged === row) continue;
      this.put(tx, merged);
      if (merged.deleted !== undefined) await this.forget(tx, kind, id);
      changed.set(pathOf(kind, id), [kind, id]);
    }
    if (latest !== undefined) {
      const clock = await this.clock(tx);
      tx.objectStore("meta").put({ ...clock, last: laterHlc(clock.last, latest) } satisfies Clock, "clock");
    }
    return [...changed.values()];
  }

  /**
   * Applies an answer: what it brought, that the batch arrived, and where to go on, together or not
   * at all. `dropped` when this device has moved on meanwhile, so the answer is for a past state,
   * or when `stopped` says that nobody waits for it any more.
   *
   * The server sends every version there was, oldest first. While more is on its way, a cylinder here
   * may be an old one, with a pressure that has long been used, so it is put aside until all is here.
   * A calculated plan never changes, so it is stored at once, one at a time: unpacked they are large,
   * and storing one twice does nothing.
   */
  public async applyPage(batch: Batch, page: SyncPage, stopped: () => boolean = () => false): Promise<readonly RecordKey[] | "dropped"> {
    const current = async (tx: IDBTransaction): Promise<SyncState | undefined> => {
      const state = await this.syncState(tx);
      return stopped() || state?.accountId !== batch.accountId || state.cursor !== batch.cursor ? undefined : state;
    };
    const plans: RecordKey[] = [];
    const rest: PulledChange[] = [];
    for (const change of page.changes) {
      if (change.kind !== "savedPlan" || change.deleted) {
        rest.push(change);
        continue;
      }
      const decoded = await this.decode(change);
      const keys = await this.transaction("readwrite", async (tx) => ((await current(tx)) === undefined ? "dropped" as const : this.merge(tx, [{ change, decoded }])));
      if (keys === "dropped") return keys;
      plans.push(...keys);
    }
    return this.transaction("readwrite", async (tx) => {
      const state = await current(tx);
      if (state === undefined) return "dropped" as const;
      for (const seq of batch.entries) tx.objectStore("outbox").delete(seq);
      tx.objectStore("meta").put({ ...state, cursor: page.cursor } satisfies SyncState, "sync");
      const versions = rest.map((change) => ({ change, decoded: this.decoded(change, change.body ?? undefined) }));
      if (page.more) {
        for (const { change, decoded } of versions) if ("fields" in decoded) tx.objectStore("held").put({ ...change, reason: "arriving" } satisfies HeldEntry);
        return [...plans, ...await this.merge(tx, versions.filter(({ decoded }) => !("fields" in decoded)))];
      }
      for (const { reason, ...change } of await requested(tx.objectStore("held").getAll()) as HeldEntry[]) {
        if (reason !== "arriving") continue;
        tx.objectStore("held").delete([change.kind, change.id, change.hlc, change.deviceId]);
        versions.push({ change, decoded: this.decoded(change, change.body ?? undefined) });
      }
      return [...plans, ...await this.merge(tx, versions)];
    });
  }

  /** Reads what was kept aside again, one at a time: the app may be newer now, or the date reached. */
  public async retryHeld(): Promise<readonly RecordKey[]> {
    const held = await this.transaction("readonly", async (tx) => await requested(tx.objectStore("held").getAll()) as HeldEntry[]);
    const changed: RecordKey[] = [];
    for (const { reason, decoder, ...change } of held) {
      if (reason === "arriving" || (reason !== "ahead" && decoder === DECODER)) continue;
      const decoded = await this.decode(change);
      if ("reason" in decoded && decoded.reason === reason && decoder === DECODER) continue;
      changed.push(...await this.transaction("readwrite", async (tx) => {
        const key = [change.kind, change.id, change.hlc, change.deviceId];
        if (await requested(tx.objectStore("held").get(key)) === undefined) return [];
        tx.objectStore("held").delete(key);
        return this.merge(tx, [{ change, decoded }]);
      }));
    }
    return changed;
  }

  /**
   * Gives the changes that were made while this device's clock was ahead a stamp of now, in the
   * order they were made. The server takes none that is ahead of its own time, so no other device
   * has seen them. `false` while the clock is still ahead: the diver has to set it first.
   */
  public repairClock(accountId: string, serverNow: number): Promise<boolean> {
    return this.transaction("readwrite", async (tx) => {
      const limit = serverNow + MAX_AHEAD_MS;
      if (this.now() > limit) return false;
      if ((await this.syncState(tx))?.accountId !== accountId) return true;
      const isAhead = (stamp: string | undefined): stamp is string => stamp !== undefined && (parseHlc(stamp)?.ms ?? 0) > limit;
      const rows = await requested(tx.objectStore("rows").getAll()) as Row[];
      const stamps = rows.flatMap((row) => [...(row.deleted === undefined ? [] : [row.deleted]), ...Object.values(row.fields).map((field) => field.s)]);
      const clock = await this.clock(tx);
      let last = stamps.filter((stamp) => !isAhead(stamp)).reduce<string>((a, b) => laterHlc(a, b), formatHlc(serverNow, 0, clock.deviceId));
      const again = new Map<string, string>();
      for (const stamp of [...new Set(stamps.filter(isAhead))].sort()) {
        last = nextHlc(last, this.now(), clock.deviceId);
        again.set(stamp, last);
      }
      tx.objectStore("meta").put({ ...clock, last } satisfies Clock, "clock");
      const unclaimed = new Set<string>();
      const unsent = new Set<string>();
      for (const entry of await this.outbox(tx)) {
        if (!isAhead(entry.hlc)) continue;
        tx.objectStore("outbox").delete(entry.seq!);
        unsent.add(pathOf(entry.kind, entry.id));
        if (entry.unclaimed) unclaimed.add(entry.id);
      }
      for (const row of rows) {
        if (!unsent.has(pathOf(row.kind, row.id)) && !isAhead(row.deleted) && !Object.values(row.fields).some((field) => isAhead(field.s))) continue;
        const next: Row = {
          ...row,
          fields: Object.fromEntries(Object.entries(row.fields).map(([name, field]) => [name, { ...field, s: again.get(field.s) ?? field.s }])),
          ...(row.deleted === undefined ? {} : { deleted: again.get(row.deleted) ?? row.deleted }),
        };
        this.put(tx, next);
        await this.queueWhole(tx, next);
      }
      // What waited for the diver goes on waiting.
      if (unclaimed.size > 0) for (const entry of await this.outbox(tx)) if (unclaimed.has(entry.id)) tx.objectStore("outbox").put({ ...entry, unclaimed: true } satisfies OutboxEntry);
      return true;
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
      const { last } = await this.clock(tx);
      const parts = last === undefined ? undefined : parseHlc(last);
      const deviceId = newDeviceId();
      tx.objectStore("meta").put({ deviceId, ...(parts === undefined ? {} : { last: formatHlc(parts.ms, parts.counter + 1, deviceId) }) } satisfies Clock, "clock");
    });
  }

  public finished(accountId: string): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId === accountId) tx.objectStore("meta").put({ ...state, syncedAt: this.now() } satisfies SyncState, "sync");
    });
  }
}
