/**
 * The records that can sync, in IndexedDB: unit choices, cylinders, and saved plans. A change and
 * the note that it has to be sent are one transaction here, so one is never stored without the
 * other, and a page from the server is applied whole or not at all. `localStorage` promises that
 * only within one key, and holds about 5 MB, which a few long plans fill.
 */
import { MAX_CHANGES_PER_PUSH, maxBodyBytes, type PulledChange, type PushedChange, type SyncPage, type VersionKey } from "../sync/transport";
import { pack, unpack } from "../sync/compress";
import { DAY_MS, mergeRow, readBody, stamped, writeBody, type BodyProblem, type Fields, type RecordKind, type Row, type Values } from "./fields";
import { formatHlc, laterHlc, nextHlc, parseHlc, unknownTime } from "./hlc";

export const DATABASE_NAME = "barefoot-planner";
const DATABASE_VERSION = 1;
const STORES = ["rows", "outbox", "held", "meta"] as const;
/** One request stays under the Worker's 1,500,000 bytes with everything around the changes. */
const BATCH_BYTES = 1_450_000;
const OPEN_TIMEOUT_MS = 8_000;

export type RecordKey = readonly [kind: RecordKind, id: string];

/** A change this device makes. `create` also starts a record that is not there. */
export type Operation =
  | { readonly kind: RecordKind; readonly id: string; readonly values: Values; readonly create?: boolean }
  | { readonly kind: "cylinder" | "savedPlan"; readonly id: string; readonly deleted: true };

/** What an older version of the app had stored: the values, taken as saved at an unknown time. */
export type LegacyRecord = { readonly kind: RecordKind; readonly id: string; readonly values: Values };

export type SyncState = { readonly accountId: string; readonly cursor: number; readonly syncedAt?: number };
export type HeldReason = BodyProblem | "unknown-kind";
export type RefusedReason = "too-large" | "invalid";
export type SyncOverview = {
  /** Undefined on a device where syncing was never started. */
  readonly state?: SyncState;
  /** Changes that wait to be sent. */
  readonly waiting: number;
  /** Records too large or otherwise not taken by the server. They stay on this device. */
  readonly refused: readonly { readonly kind: RecordKind; readonly id: string; readonly reason: RefusedReason }[];
  /** Why each version from another device was kept aside. */
  readonly held: readonly HeldReason[];
};
export type Batch = { readonly accountId: string; readonly deviceId: string; readonly cursor: number; readonly changes: readonly PushedChange[]; readonly entries: readonly number[] };

/** A change to send. A saved plan's body is made as it is sent, from the row, which never changes. */
type OutboxEntry = { readonly seq?: number; readonly kind: RecordKind; readonly id: string; readonly hlc: string; readonly deleted: boolean; readonly body?: string; readonly refused?: RefusedReason };
type HeldEntry = PulledChange & { readonly reason: HeldReason };
type Clock = { readonly deviceId: string; readonly last?: string };
/** For each record an older version stored, a mark of each value as it was taken over. */
type Taken = Readonly<Record<string, Readonly<Record<string, string>>>>;
type Decoded = { readonly fields: Fields } | { readonly deleted: true } | { readonly reason: HeldReason };

/** The change was to a record that is no longer there: another device or tab deleted it. */
export class RecordGone extends Error {
  public constructor() { super("This record was deleted on another device or in another tab."); }
}

const requested = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error ?? new Error("The database refused a request."));
});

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
  private async syncState(tx: IDBTransaction): Promise<SyncState | undefined> { return await requested(tx.objectStore("meta").get("sync")) as SyncState | undefined; }
  private async row(tx: IDBTransaction, kind: RecordKind, id: string): Promise<Row | undefined> { return await requested(tx.objectStore("rows").get([kind, id])) as Row | undefined; }
  private async outbox(tx: IDBTransaction): Promise<readonly OutboxEntry[]> { return await requested(tx.objectStore("outbox").getAll()) as OutboxEntry[]; }

  public rows(): Promise<readonly Row[]> { return this.transaction("readonly", async (tx) => await requested(tx.objectStore("rows").getAll()) as Row[]); }
  public read(keys: readonly RecordKey[]): Promise<readonly (Row | undefined)[]> { return this.transaction("readonly", (tx) => Promise.all(keys.map(([kind, id]) => this.row(tx, kind, id)))); }

  /** Nothing of a deleted record waits to be sent, and nothing kept aside can bring it back. */
  private async forget(tx: IDBTransaction, kind: RecordKind, id: string): Promise<void> {
    const belongs = (entry: { readonly kind: string; readonly id: string }) => entry.id === id && (entry.kind === kind || (kind === "savedPlan" && entry.kind === "savedPlanState"));
    for (const entry of await this.outbox(tx)) if (belongs(entry) && !entry.deleted) tx.objectStore("outbox").delete(entry.seq!);
    for (const entry of await requested(tx.objectStore("held").getAll()) as HeldEntry[]) if (belongs(entry)) tx.objectStore("held").delete([entry.kind, entry.id, entry.hlc, entry.deviceId]);
    if (kind === "savedPlan") tx.objectStore("rows").delete(["savedPlanState", id]);
  }

  private queue(tx: IDBTransaction, entry: OutboxEntry): void { tx.objectStore("outbox").add(entry); }

  /** Stores one change with its note to send it, when this device syncs. */
  private async change(tx: IDBTransaction, operation: Operation): Promise<void> {
    const { kind, id } = operation;
    const row = await this.row(tx, kind, id);
    const gone = row === undefined ? !("create" in operation && operation.create === true) : row.deleted !== undefined;
    if (gone || (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined)) throw new RecordGone();
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    const syncs = (await this.syncState(tx)) !== undefined;
    if ("deleted" in operation) {
      tx.objectStore("rows").put(mergeRow(row, { kind, id, fields: {}, deleted: hlc }));
      await this.forget(tx, kind, id);
      if (syncs) this.queue(tx, { kind, id, hlc, deleted: true });
      return;
    }
    const fields = stamped(operation.values, hlc);
    tx.objectStore("rows").put(mergeRow(row, { kind, id, fields }));
    if (syncs) this.queue(tx, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(fields) }) });
  }

  /** Stores changes made here together, or none of them. */
  public write(operations: readonly Operation[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => { for (const operation of operations) await this.change(tx, operation); });
  }

  /**
   * Takes over what an older version of the app stored. Nobody knows when it was changed, so any
   * change made since comes after it. A tab still running the older version can go on writing there:
   * what it changes later is taken over as a change made now. A record missing there is not deleted here.
   */
  public takeOver(records: readonly LegacyRecord[]): Promise<void> {
    return this.transaction("readwrite", async (tx) => {
      const taken = { ...(await requested(tx.objectStore("meta").get("taken")) as Taken | undefined) };
      const { deviceId } = await this.clock(tx);
      let changed = false;
      for (const { kind, id, values } of records) {
        const path = pathOf(kind, id);
        const marks = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, markOf(value)]));
        const before = taken[path] as Readonly<Record<string, string>> | undefined;
        const newer = Object.fromEntries(Object.entries(values).filter(([name]) => before?.[name] !== marks[name]));
        if (Object.keys(newer).length === 0) continue;
        changed = true;
        taken[path] = marks;
        const row = await this.row(tx, kind, id);
        if (before !== undefined) {
          if (row !== undefined && row.deleted === undefined) await this.change(tx, { kind, id, values: newer });
          continue;
        }
        const fields = stamped(values, unknownTime(deviceId));
        const merged = mergeRow(row, { kind, id, fields });
        if (merged === row) continue;
        tx.objectStore("rows").put(merged);
        if ((await this.syncState(tx)) !== undefined) await this.queueWhole(tx, merged);
      }
      if (changed) tx.objectStore("meta").put(taken, "taken");
    });
  }

  /** Notes that all of a record has to be sent. Its fields keep the stamps they have. */
  private async queueWhole(tx: IDBTransaction, row: Row): Promise<void> {
    const clock = await this.clock(tx);
    const hlc = nextHlc(clock.last, this.now(), clock.deviceId);
    tx.objectStore("meta").put({ ...clock, last: hlc } satisfies Clock, "clock");
    const { kind, id } = row;
    if (row.deleted !== undefined) this.queue(tx, { kind, id, hlc: row.deleted, deleted: true });
    else if (Object.keys(row.fields).length > 0) this.queue(tx, { kind, id, hlc, deleted: false, ...(kind === "savedPlan" ? {} : { body: writeBody(row.fields) }) });
  }

  public overview(): Promise<SyncOverview> {
    return this.transaction("readonly", async (tx) => {
      const [state, outbox, held] = [await this.syncState(tx), await this.outbox(tx), await requested(tx.objectStore("held").getAll()) as HeldEntry[]];
      return {
        ...(state === undefined ? {} : { state }),
        waiting: outbox.filter((entry) => entry.refused === undefined).length,
        refused: outbox.flatMap(({ kind, id, refused }) => refused === undefined ? [] : [{ kind, id, reason: refused }]),
        held: held.map((entry) => entry.reason),
      };
    });
  }

  /**
   * Begins or goes on syncing with an account. The first time, everything on this device is noted
   * to be sent. With another account than the last one it stops, unless the diver chose to `replace` it.
   */
  public beginAccount(accountId: string, replace: boolean): Promise<"started" | "continued" | "other-account"> {
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId === accountId) return "continued";
      if (state !== undefined && !replace) return "other-account";
      tx.objectStore("outbox").clear();
      tx.objectStore("held").clear();
      tx.objectStore("meta").put({ accountId, cursor: 0 } satisfies SyncState, "sync");
      for (const row of await requested(tx.objectStore("rows").getAll()) as Row[]) await this.queueWhole(tx, row);
      return "started";
    });
  }

  /** What to send next, or undefined when this device no longer syncs with the account. */
  public async nextBatch(accountId: string): Promise<Batch | undefined> {
    const read = await this.transaction("readwrite", async (tx) => ({ state: await this.syncState(tx), clock: await this.clock(tx), waiting: (await this.outbox(tx)).filter((entry) => entry.refused === undefined) }));
    if (read.state?.accountId !== accountId) return undefined;
    const changes: PushedChange[] = [];
    const entries: number[] = [];
    let bytes = 0;
    for (const { seq, kind, id, hlc, deleted, body: stored } of read.waiting) {
      if (changes.length === MAX_CHANGES_PER_PUSH) break;
      let body = stored ?? null;
      if (kind === "savedPlan" && !deleted) {
        const [row] = await this.read([[kind, id]]);
        // Deleted meanwhile, and its note with it.
        if (row === undefined || row.deleted !== undefined) continue;
        body = await pack(writeBody(row.fields));
      }
      if (body !== null && byteLength(body) > maxBodyBytes(kind)) {
        await this.refuse(accountId, { kind, id, hlc }, "too-large");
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

  private async decode(change: PulledChange): Promise<Decoded> {
    const { kind, hlc, deleted } = change;
    if (!isKind(kind)) return { reason: "unknown-kind" };
    const stamp = parseHlc(hlc);
    if (stamp === undefined) return { reason: "invalid" };
    if (stamp.ms > this.now() + DAY_MS) return { reason: "ahead" };
    if (deleted) return kind === "cylinder" || kind === "savedPlan" ? { deleted: true } : { reason: "invalid" };
    if (change.body === null) return { reason: "invalid" };
    const text = kind === "savedPlan" ? await unpack(change.body) : change.body;
    if (text === undefined) return { reason: "invalid" };
    const read = readBody(kind, text, this.now());
    if (typeof read === "string") return { reason: read };
    const plan = kind === "savedPlan" ? read.fields.plan.x as { readonly id: string } : undefined;
    return plan !== undefined && plan.id !== change.id ? { reason: "invalid" } : read;
  }

  /** Merges what was decoded and answers with the records that changed. */
  private async merge(tx: IDBTransaction, versions: readonly { readonly change: PulledChange; readonly decoded: Decoded }[]): Promise<readonly RecordKey[]> {
    const changed = new Map<string, RecordKey>();
    let latest: string | undefined;
    for (const { change, decoded } of versions) {
      const { kind, id, hlc } = change;
      if ("reason" in decoded) {
        tx.objectStore("held").put({ ...change, reason: decoded.reason } satisfies HeldEntry);
        continue;
      }
      if (!isKind(kind)) continue;
      latest = laterHlc(latest, hlc);
      if ("fields" in decoded) for (const field of Object.values(decoded.fields)) latest = laterHlc(latest, field.s);
      if (kind === "savedPlanState" && (await this.row(tx, "savedPlan", id))?.deleted !== undefined) continue;
      const row = await this.row(tx, kind, id);
      const merged = mergeRow(row, "deleted" in decoded ? { kind, id, fields: {}, deleted: hlc } : { kind, id, fields: decoded.fields });
      if (merged === row) continue;
      tx.objectStore("rows").put(merged);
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
   * at all. `dropped` when this device has moved on meanwhile, so the answer is for a past state.
   */
  public async applyPage(batch: Batch, page: SyncPage): Promise<readonly RecordKey[] | "dropped"> {
    const versions = await Promise.all(page.changes.map(async (change) => ({ change, decoded: await this.decode(change) })));
    return this.transaction("readwrite", async (tx) => {
      const state = await this.syncState(tx);
      if (state?.accountId !== batch.accountId || state.cursor !== batch.cursor) return "dropped" as const;
      for (const seq of batch.entries) tx.objectStore("outbox").delete(seq);
      tx.objectStore("meta").put({ ...state, cursor: page.cursor } satisfies SyncState, "sync");
      return this.merge(tx, versions);
    });
  }

  /** Reads what was kept aside again: the app may be newer now, or the date reached. */
  public async retryHeld(): Promise<readonly RecordKey[]> {
    const held = await this.transaction("readonly", async (tx) => await requested(tx.objectStore("held").getAll()) as HeldEntry[]);
    const readable = (await Promise.all(held.map(async (change) => ({ change, decoded: await this.decode(change) })))).filter(({ decoded }) => !("reason" in decoded));
    if (readable.length === 0) return [];
    return this.transaction("readwrite", async (tx) => {
      const still: typeof readable = [];
      for (const version of readable) {
        const key = [version.change.kind, version.change.id, version.change.hlc, version.change.deviceId];
        if (await requested(tx.objectStore("held").get(key)) === undefined) continue;
        tx.objectStore("held").delete(key);
        still.push(version);
      }
      return this.merge(tx, still);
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
