/**
 * What the app shows of the stored records, held in memory so that a screen can read it at once.
 * A change shows at once and is stored behind it. When it cannot be stored, the app is told and
 * shows again what is stored. Tabs tell each other what they stored.
 */
import { storageOptions } from "./adapter";
import { diagnostic, isObject, readJson } from "./codec";
import { RecordDatabase, RecordGone, type LegacyRecord, type Operation, type RecordKey, type TakenOver } from "./database";
import { SETTINGS_ID, changedValues, cylinderOf, cylinderValues, planStateValues, planValues, preferencesOf, savedPlanOf, type Row } from "./fields";
import type { UnitPreferences } from "./preferences";
import { SAVED_PLANS_KEY, createSavedPlansStore, type SavedPlansStore } from "./savedPlans";
import { cylinderIssues, isSavedPlan, quarantineDiagnostics, readEntries, type StoredEntry } from "./schema";
import { TANK_BANK_KEY, createTankBankStore, type TankBankStore } from "./tankBank";
import type { RecordSource, SavedPlanRecord, StorageDiagnostic, StorageLike, StorageOptions, StorageResult, TankRecord } from "./types";

export const PREFERENCES_KEY = "barefoot-dive:preferences";
/**
 * Says that the records are in the database, so what `localStorage` still holds of them is an old
 * copy: "moved", which database, and when. "moving" until the database has them for certain.
 */
export const MOVED_KEY = "barefoot-dive:records-moved";
const CHANNEL = "barefoot-planner-records";
export const DEFAULT_UNITS: UnitPreferences = { depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" };

export type LibraryEvent =
  /** Another device or tab changed records. `cylinders` holds those that changed, as they were. */
  | { readonly kind: "arrived"; readonly cylinders: ReadonlyMap<string, TankRecord> }
  /** A change made here could not be stored and is not shown any more. */
  | { readonly kind: "failed"; readonly message: string }
  /** Another tab started or changed syncing on this device. */
  | { readonly kind: "sync" }
  | { readonly kind: "written"; readonly keys: readonly RecordKey[] };

export type Library = {
  readonly tankBank: TankBankStore;
  readonly savedPlans: SavedPlansStore;
  readonly preferences: () => UnitPreferences;
  /** Stores the choices that differ between what the screen showed and what the diver chose. Throws when storage refuses. */
  readonly savePreferences: (shown: UnitPreferences, next: UnitPreferences) => void;
  readonly subscribe: (listener: (event: LibraryEvent) => void) => () => void;
  /** Absent when this browser keeps the records in `localStorage`, where they cannot sync. */
  readonly database?: RecordDatabase;
  /** Sync stored these: show them, and tell the other tabs. */
  readonly arrived: (keys: readonly RecordKey[]) => Promise<void>;
  /** Tells the other tabs that syncing started or changed. */
  readonly syncChanged: () => void;
  /** Shows what other tabs stored, if this one slept through their word of it. */
  readonly reconcile: () => Promise<void>;
  /** What the diver has to know of the records as they were opened. */
  readonly notices: readonly string[];
  /** Answers once every change made here is stored, or has failed. */
  readonly settled: () => Promise<void>;
  readonly close: () => void;
};

const isPreferences = (value: unknown): value is Partial<UnitPreferences> => isObject(value);

function legacyPreferences(storage: StorageLike): UnitPreferences {
  const stored = readJson(storage, PREFERENCES_KEY, isPreferences);
  if (!stored.ok || stored.value === undefined) return DEFAULT_UNITS;
  return {
    depth: stored.value.depth === "metric" ? "metric" : "imperial",
    pressure: stored.value.pressure === "bar" ? "bar" : "psi",
    cylinderCapacity: stored.value.cylinderCapacity === "metric" ? "metric" : "imperial",
  };
}

/** The records in `localStorage`, as every version before this one kept them. */
function localLibrary(options: StorageOptions): Library {
  return {
    tankBank: createTankBankStore(options),
    savedPlans: createSavedPlansStore(options),
    preferences: () => legacyPreferences(options.storage),
    savePreferences: (_shown, next) => options.storage.setItem(PREFERENCES_KEY, JSON.stringify(next)),
    subscribe: () => () => undefined,
    arrived: async () => undefined,
    syncChanged: () => undefined,
    reconcile: async () => undefined,
    notices: [],
    settled: async () => undefined,
    close: () => undefined,
  };
}

const planIssues = (value: unknown): readonly string[] => (isSavedPlan(value) ? [] : ["record"]);

type Legacy = {
  readonly records: readonly LegacyRecord[];
  /** Entries that fail the checks. They stay where they are, and Tank Bank and Saved plans go on naming them. */
  readonly cylinders: readonly StoredEntry<TankRecord>[];
  readonly plans: readonly StoredEntry<SavedPlanRecord>[];
  readonly errors: { readonly cylinders?: StorageDiagnostic; readonly plans?: StorageDiagnostic };
};

/** What older versions stored. The keys are read and left as they are. */
function readLegacy(storage: StorageLike): Legacy {
  const cylinders = readEntries<TankRecord>(storage, TANK_BANK_KEY, cylinderIssues);
  const plans = readEntries<SavedPlanRecord>(storage, SAVED_PLANS_KEY, planIssues);
  const units = legacyPreferences(storage);
  // Nobody knows whether a value equal to the default was chosen, so it counts as untouched.
  const untouched = Object.keys(units).filter((name) => !Object.hasOwn(changedValues(DEFAULT_UNITS, units), name));
  return {
    records: [
      { kind: "settings" as const, id: SETTINGS_ID, values: { ...units }, untouched },
      ...(cylinders.ok ? cylinders.value : []).flatMap((entry) => (entry.valid ? [{ kind: "cylinder" as const, id: entry.record.id, values: cylinderValues(entry.record) }] : [])),
      ...(plans.ok ? plans.value : []).flatMap((entry) => (entry.valid
        ? [{ kind: "savedPlan" as const, id: entry.record.id, values: planValues(entry.record) }, { kind: "savedPlanState" as const, id: entry.record.id, values: planStateValues(entry.record) }]
        : [])),
    ],
    cylinders: cylinders.ok ? cylinders.value.filter((entry) => !entry.valid) : [],
    plans: plans.ok ? plans.value.filter((entry) => !entry.valid) : [],
    errors: { ...(cylinders.ok ? {} : { cylinders: cylinders.error }), ...(plans.ok ? {} : { plans: plans.error }) },
  };
}

/** Freezes a plan through and through, so that it can be handed out without a copy. */
function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const part of Object.values(value)) frozen(part);
  }
  return value;
}

const byCreation = (a: { readonly createdAt: string; readonly id: string }, b: { readonly createdAt: string; readonly id: string }): number =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export type LibraryOptions = Partial<StorageOptions> & {
  readonly factory?: IDBFactory;
  readonly now?: () => number;
  readonly channel?: () => BroadcastChannel | undefined;
  /** The diver chose to go on with the old copy, after the database was lost. */
  readonly restore?: boolean;
};

/** The browser lost the database. Only the copy from before the move is left, and nothing made or deleted since. */
export class RecordsLost extends Error {
  public constructor(public readonly movedAt: string) { super("This browser no longer has the database of saved records."); }
}

type Mark = { readonly state: "moving" | "moved"; readonly generation: string; readonly at: string };
function readMark(storage: StorageLike): Mark | undefined {
  const [state, generation, at] = (storage.getItem(MOVED_KEY) ?? "").split(" ");
  return (state === "moving" || state === "moved") && generation && at ? { state, generation, at } : undefined;
}
/** Never longer than the mark before it, so that a full storage still takes "moved" after "moving". */
const markText = ({ state, generation, at }: Mark): string => `${state} ${generation} ${at}`;

/**
 * Opens the stored records. Rejects when they are in the database and it does not open, or when it
 * is gone (`RecordsLost`): an old copy is never shown as current.
 */
export async function openLibrary(options: LibraryOptions = {}): Promise<Library> {
  const stores = storageOptions(options);
  const { storage } = stores;
  const listeners = new Set<(event: LibraryEvent) => void>();
  const emit = (event: LibraryEvent) => { for (const listener of [...listeners]) listener(event); };
  /** Why nothing can be stored any more. What is shown is then the last that was stored. */
  let broken: string | undefined;
  const mark = readMark(storage);
  const moved = mark?.state === "moved";
  let database: RecordDatabase;
  try {
    database = await RecordDatabase.open({
      ...(options.factory ? { factory: options.factory } : {}),
      ...(options.now ? { now: options.now } : {}),
      onClosed: () => {
        broken = "The app was updated in another tab. Reload this page before you change anything.";
        emit({ kind: "failed", message: broken });
      },
    });
  } catch (error) {
    if (moved) throw error;
    return localLibrary(stores);
  }

  let taken: TakenOver;
  let generation: string | undefined;
  try {
    generation = await database.generation();
    // Opening a database that is gone makes an empty one.
    if (generation === undefined && moved && !options.restore) throw new RecordsLost(mark.at);
    const moving: Mark = { state: "moving", generation: crypto.randomUUID(), at: new Date((options.now ?? Date.now)()).toISOString() };
    // Before the records move, so that no database is ever ahead of a mark that could not be written.
    if (generation === undefined) storage.setItem(MOVED_KEY, markText(moving));
    taken = await database.takeOver(readLegacy(storage).records, moving.generation);
    if (!moved || mark.generation !== taken.generation) {
      try { storage.setItem(MOVED_KEY, markText({ ...moving, state: "moved", generation: taken.generation })); } catch { /* The database has a name, so the next start tries again. */ }
    }
  } catch (error) {
    database.close();
    if (moved || generation !== undefined) throw error;
    // No room for a second copy, or no database after all. Nothing was moved, so nothing is lost.
    if (readMark(storage)?.state === "moving") storage.removeItem(MOVED_KEY);
    return localLibrary(stores);
  }
  const legacy = readLegacy(storage);

  const rows = new Map<string, Row>();
  const pathOf = (kind: string, id: string) => `${kind} ${id}`;
  const cylinders = new Map<string, TankRecord>();
  const plans = new Map<string, SavedPlanRecord>();
  let preferences = DEFAULT_UNITS;

  const show = (kind: Row["kind"], id: string): void => {
    if (kind === "settings") preferences = preferencesOf(rows.get(pathOf(kind, id)), DEFAULT_UNITS);
    else if (kind === "cylinder") {
      const record = cylinderOf(rows.get(pathOf(kind, id)));
      if (record === undefined) cylinders.delete(id);
      else cylinders.set(id, record);
    } else {
      const record = savedPlanOf(rows.get(pathOf("savedPlan", id)), rows.get(pathOf("savedPlanState", id)));
      if (record === undefined) plans.delete(id);
      else plans.set(id, frozen(record));
    }
  };
  /** Shows what `rows` holds, which is only ever what is stored, and nothing else. */
  const showAll = (): void => {
    cylinders.clear();
    plans.clear();
    preferences = DEFAULT_UNITS;
    for (const row of rows.values()) show(row.kind, row.id);
  };
  let token: string | undefined;
  const readAll = async (): Promise<void> => {
    token = await database.token();
    const stored = await database.rows();
    rows.clear();
    for (const row of stored) rows.set(pathOf(row.kind, row.id), row);
    showAll();
  };

  /**
   * Changes made here that are shown and not stored yet. While there are any, what is read back is
   * older than the screen, so it is shown only once the last of them is stored.
   */
  let pending = 0;
  const waiting = new Map<string, RecordKey>();
  let before = new Map<string, TankRecord>();
  let arrivals = false;
  const showStored = (): void => {
    if (pending > 0) return;
    for (const [kind, id] of waiting.values()) show(kind, id);
    waiting.clear();
    if (!arrivals) return;
    const changed = before;
    before = new Map();
    arrivals = false;
    emit({ kind: "arrived", cylinders: changed });
  };
  const keep = async (keys: readonly RecordKey[]): Promise<void> => {
    const stored = await database.read(keys);
    keys.forEach((key, index) => {
      const path = pathOf(...key);
      const row = stored[index];
      if (row === undefined) rows.delete(path);
      else rows.set(path, row);
      waiting.set(path, key);
    });
  };

  // One change after another, so that what is read back is never older than what is shown.
  let last: Promise<void> = Promise.resolve();
  const next = (work: () => Promise<void>): Promise<void> => {
    last = last.then(work);
    return last;
  };
  const channel = (options.channel ?? (() => (typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : undefined)))();

  let closed = false;
  const tell = (message: "sync" | readonly RecordKey[]): void => { if (!closed) channel?.postMessage(message); };

  /** Shows these records as they are stored now. */
  const take = async (keys: readonly RecordKey[]): Promise<void> => {
    for (const [kind, id] of keys) {
      const shown = kind === "cylinder" ? cylinders.get(id) : undefined;
      if (shown !== undefined && !before.has(id)) before.set(id, shown);
    }
    await keep(keys);
    arrivals = true;
    showStored();
  };
  const cannotRead = () => emit({ kind: "failed", message: "The saved records could not be read again. Reload this page." });
  /** Reads these records again, for example after sync stored them. */
  const readAgain = (keys: readonly RecordKey[]): Promise<void> => next(async () => {
    try { await take(keys); } catch { cannotRead(); }
  });
  const reconcile = (): Promise<void> => next(async () => {
    if (broken !== undefined) return;
    try {
      const now = await database.token();
      if (now === token) return;
      const stored = new Map((await database.rows()).map((row) => [pathOf(row.kind, row.id), row]));
      const missed = [...new Set([...rows.keys(), ...stored.keys()])].filter((path) => rows.get(path)?.revision !== stored.get(path)?.revision);
      if (missed.length > 0) await take(missed.map((path): RecordKey => { const { kind, id } = (stored.get(path) ?? rows.get(path))!; return [kind, id]; }));
      token = now;
    } catch { cannotRead(); }
  });
  // Before the first read, so that nothing another tab stores falls between the two.
  channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data === "sync") emit({ kind: "sync" });
    else if (Array.isArray(event.data)) void readAgain(event.data as RecordKey[]);
  });
  // A tab the browser put to sleep hears nothing.
  const onReturn = () => { if (document.visibilityState === "visible") void reconcile(); };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
  }
  const close = (): void => {
    closed = true;
    listeners.clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
    }
    channel?.close();
    database.close();
  };
  const loaded = readAll();
  last = loaded.catch(() => undefined);
  try {
    await loaded;
  } catch (error) {
    close();
    throw error;
  }
  if (taken.changed.length > 0) tell(taken.changed);

  /** Whether the last change made here was stored. */
  let lastStored: Promise<boolean> = Promise.resolve(true);
  const store = (operations: readonly Operation[]): void => {
    if (operations.length === 0) return;
    pending += 1;
    let isStored = false;
    lastStored = next(async () => {
      const keys = operations.map(({ kind, id }): RecordKey => [kind, id]);
      try {
        await database.write(operations);
      } catch (error) {
        const quota = isObject(error) || error instanceof Error ? (error as { readonly name?: unknown }).name === "QuotaExceededError" : false;
        pending -= 1;
        try {
          await readAll();
        } catch {
          // Nothing can be stored or read: go back to the last that was, and take no more changes.
          broken ??= "This browser stopped answering for the saved records. Reload this page before you change anything.";
          showAll();
        }
        showStored();
        emit({ kind: "failed", message: error instanceof RecordGone
          ? `${error.message} Your last change was not saved.`
          : `Your last change was not saved. ${quota ? "This device has no room left for the app's data." : "Reload this page and try again."}` });
        return;
      }
      isStored = true;
      tell(keys);
      pending -= 1;
      try {
        await keep(keys);
      } catch {
        broken ??= "This browser stopped answering for the saved records. Reload this page before you change anything.";
        emit({ kind: "failed", message: "Your last change was saved, but the saved records could not be read again. Reload this page, and do not save it a second time." });
        return;
      }
      showStored();
      emit({ kind: "written", keys });
    }).then(() => isStored);
  };
  const refusal = (key: string): StorageResult<never> | undefined => (broken === undefined ? undefined : unreadable(diagnostic("STORAGE_UNAVAILABLE", key, broken)));

  const nameOf = ([kind, id]: RecordKey): string => (kind === "settings" ? "the unit settings" : `“${(kind === "cylinder" ? cylinders.get(id)?.name : plans.get(id)?.title) ?? "a record"}”`);
  const notices = taken.conflicts.length === 0 ? [] : [`An older version of Planner in another tab changed ${[...new Set(taken.conflicts.map(nameOf))].join(", ")} after it was changed here. What was changed here was kept. Close the older tab, and check the values before you use them.`];

  const unreadable = (error: StorageDiagnostic): StorageResult<never> => ({ ok: false, error, diagnostics: [error] });
  const deletions = (kind: "cylinder" | "savedPlan", shown: ReadonlyMap<string, unknown>, kept: ReadonlySet<string>): Operation[] =>
    [...shown.keys()].filter((id) => !kept.has(id)).map((id) => ({ kind, id, deleted: true }));

  const tankSource: RecordSource<StoredEntry<TankRecord>> = {
    read: () => {
      if (legacy.errors.cylinders) return unreadable(legacy.errors.cylinders);
      const entries = [...[...cylinders.values()].sort(byCreation).map((record): StoredEntry<TankRecord> => ({ valid: true, record })), ...legacy.cylinders];
      return { ok: true, value: entries, diagnostics: quarantineDiagnostics(TANK_BANK_KEY, entries) };
    },
    stored: () => lastStored,
    write: (entries) => {
      const refused = refusal(TANK_BANK_KEY);
      if (refused) return refused;
      const records = entries.flatMap((entry) => (entry.valid ? [entry.record] : []));
      const operations = deletions("cylinder", cylinders, new Set(records.map((record) => record.id)));
      for (const record of records) {
        const shown = cylinders.get(record.id);
        if (shown === record) continue;
        const values = cylinderValues(record);
        if (shown === undefined) operations.push({ kind: "cylinder", id: record.id, values, create: true });
        else {
          const changed = Object.fromEntries(Object.entries(changedValues(cylinderValues(shown), values)).filter(([name]) => name !== "created"));
          // Saved with nothing changed: a setting of the name to itself still counts it as a revision, as before.
          operations.push({ kind: "cylinder", id: record.id, values: Object.keys(changed).length > 0 ? changed : { name: record.name } });
        }
        cylinders.set(record.id, structuredClone(record));
      }
      for (const operation of operations) if ("deleted" in operation) cylinders.delete(operation.id);
      store(operations);
      return { ok: true, value: undefined, diagnostics: [] };
    },
  };
  const planSource: RecordSource<SavedPlanRecord> = {
    shared: true,
    read: () => {
      if (legacy.errors.plans) return unreadable(legacy.errors.plans);
      const diagnostics = legacy.plans.map((_, index) => diagnostic("STORAGE_RECORD_QUARANTINED", SAVED_PLANS_KEY, `Saved plan ${index + 1} of an earlier version failed validation and was left as it was.`));
      return { ok: true, value: [...plans.values()].sort(byCreation), diagnostics };
    },
    stored: () => lastStored,
    write: (records) => {
      const refused = refusal(SAVED_PLANS_KEY);
      if (refused) return refused;
      const operations = deletions("savedPlan", plans, new Set(records.map((record) => record.id)));
      for (const record of records) {
        const shown = plans.get(record.id);
        if (shown === record) continue;
        const state = planStateValues(record);
        if (shown === undefined) {
          operations.push({ kind: "savedPlan", id: record.id, values: planValues(record), create: true }, { kind: "savedPlanState", id: record.id, values: state, create: true });
        } else operations.push({ kind: "savedPlanState", id: record.id, values: changedValues(planStateValues(shown), state), create: true });
        plans.set(record.id, frozen(record));
      }
      for (const operation of operations) if ("deleted" in operation) plans.delete(operation.id);
      store(operations);
      return { ok: true, value: undefined, diagnostics: [] };
    },
  };

  return {
    tankBank: createTankBankStore(stores, tankSource),
    savedPlans: createSavedPlansStore(stores, planSource),
    preferences: () => preferences,
    savePreferences: (shown, chosen) => {
      if (broken !== undefined) throw new Error(broken);
      const values = changedValues(shown, chosen);
      preferences = { ...preferences, ...values };
      store(Object.keys(values).length === 0 ? [] : [{ kind: "settings", id: SETTINGS_ID, values, create: true }]);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    database,
    arrived: async (keys) => {
      if (keys.length === 0) return;
      tell(keys);
      await readAgain(keys);
    },
    syncChanged: () => tell("sync"),
    reconcile,
    notices,
    settled: () => last,
    close,
  };
}
