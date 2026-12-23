/**
 * What the app shows of the stored records, held in memory so that a screen can read it at once.
 * A change is stored behind the scenes and shows once it is: no plan is ever calculated from a
 * pressure that was not saved. When it cannot be stored, the app is told. Tabs tell each other what
 * they stored.
 */
import { storageOptions } from "./adapter";
import { diagnostic, isObject, readJson } from "./codec";
import { DeletesEverywhere, type Discarded, FillChanged, RecordDatabase, RecordGone, type LegacyRecord, type OlderChange, type Operation, type RecordKey, type TakenOver } from "./database";
import { SETTINGS_ID, stamped, changedValues, cylinderHeld, cylinderOf, isOutdated, isUnread, otherFill, cylinderValues, planStateValues, planValues, preferencesOf, savedPlanOf, versionOf, type Row } from "./fields";
import { unknownTime } from "./hlc";
import type { UnitPreferences } from "./preferences";
import { SAVED_PLANS_KEY, createSavedPlansStore, type SavedPlansStore } from "./savedPlans";
import { cylinderIssues, isSavedPlan, quarantineDiagnostics, readEntries, type StoredEntry } from "./schema";
import { TANK_BANK_KEY, createTankBankStore, type TankBankStore } from "./tankBank";
import type { RecordSource, SavedPlanRecord, StorageDiagnostic, StorageLike, StorageOptions, StorageResult, TankRecord } from "./types";

export const PREFERENCES_KEY = "barefoot-dive:preferences";
/**
 * Says that the records are in the database, so what `localStorage` still holds of them is an old
 * copy: "moved", which database, and when. "moving" until the database has them for certain, which
 * it may have already: a mark of either kind means that the old copy is not shown as current.
 */
export const MOVED_KEY = "barefoot-dive:records-moved";
const CHANNEL = "barefoot-planner-records";
export const DEFAULT_UNITS: UnitPreferences = { depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" };

export type LibraryEvent =
  /** Another device or tab changed records. `cylinders` holds those that changed, as they were. */
  | { readonly kind: "arrived"; readonly cylinders: ReadonlyMap<string, TankRecord>; /** Not shown any more, since another device has a later version that cannot be used here. No plan may go on with them. */ readonly hidden?: ReadonlySet<string>; /** Values the diver discarded. No plan may go on with these, and one that has others of the cylinder keeps them. */ readonly discarded?: ReadonlyMap<string, Fill> }
  /** A change made here could not be stored. */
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
  /** The diver discarded what was here of these. No screen goes on with it, in this tab or another. */
  readonly discarded: (what: Discarded) => Promise<void>;
  /** Tells the other tabs that syncing started or changed. */
  readonly syncChanged: () => void;
  /** Shows what other tabs stored, if this one slept through their word of it. */
  readonly reconcile: () => Promise<void>;
  /** What the diver has to know of the records as they were opened. */
  readonly notices: readonly string[];
  /** What a tab with an older version changed and was not taken. Every tab says so until the diver answers. */
  readonly older: () => Older | undefined;
  readonly olderSeen: (older: Older) => Promise<void>;
  /** Cylinders with two fills, of which only the diver can tell the right one. */
  readonly asides: () => readonly Aside[];
  /** Every cylinder whose values may be wrong, by id, with its name, also one that nobody can be asked about yet. */
  readonly inDoubt: () => ReadonlyMap<string, string>;
  /** The diver chose between the two fills of one of those. A plan that uses the cylinder goes on with the choice, as after any change made here. */
  readonly settleAside: (aside: Aside, use: boolean | "correct") => Promise<void>;
  /** Records of which only a part is here, so that no screen shows them. */
  readonly partial: () => number;
  /** Whether the screens say that a deletion reaches the other devices. While they do not and it would, none is made. */
  readonly tellsOfSync: (tells: boolean) => void;
  /** Answers once every change made here is stored, or has failed. */
  readonly settled: () => Promise<void>;
  readonly close: () => void;
};

export type Older = { readonly changes: readonly OlderChange[]; readonly message: string };
export type Aside = {
  readonly id: string;
  readonly name: string;
  /** Put aside: made here under a wrong clock, or, where `unsure`, what came since from an account. */
  readonly here?: Fill;
  readonly inUse: TankRecord;
  /** Which state of the cylinder the diver is asked about. */
  readonly version?: string;
  /** Nothing of it is used before the diver chose. Without `here`, they only have to say whether what is here is right. */
  readonly unsure?: true;
  /** The diver said that it is wrong. It shows in Tank Bank, to be corrected there, and waits for their word that it is right. */
  readonly mend?: true;
};
export type Fill = Pick<TankRecord, "waterVolumeL" | "workingPressureBar" | "gas" | "maximumPPO2" | "currentPressureBar" | "minimumPressureBar">;

/** Whether these are the size, gas, and pressures of this cylinder. */
export const isFill = (record: Fill, fill: Fill | undefined): boolean => fill !== undefined
  && (["waterVolumeL", "workingPressureBar", "maximumPPO2", "currentPressureBar", "minimumPressureBar"] as const).every((name) => record[name] === fill[name])
  && record.gas.oxygen === fill.gas.oxygen && record.gas.helium === fill.gas.helium;

const isPreferences = (value: unknown): value is Partial<UnitPreferences> => isObject(value);

const UNITS: { readonly [Name in keyof UnitPreferences]: readonly UnitPreferences[Name][] } = { depth: ["imperial", "metric"], pressure: ["psi", "bar"], cylinderCapacity: ["imperial", "metric"] };
/** The unit choices that are there and are one of those there can be. Text that cannot be read chooses nothing. */
function legacyChoices(storage: StorageLike): Partial<UnitPreferences> {
  const stored = readJson(storage, PREFERENCES_KEY, isPreferences);
  const given: Partial<Record<string, unknown>> = stored.ok ? stored.value ?? {} : {};
  return Object.fromEntries(Object.entries(UNITS).filter(([name, values]) => (values as readonly unknown[]).includes(given[name])).map(([name]) => [name, given[name]]));
}
const legacyPreferences = (storage: StorageLike): UnitPreferences => ({ ...DEFAULT_UNITS, ...legacyChoices(storage) });

const RECORD_KEYS: readonly string[] = [TANK_BANK_KEY, SAVED_PLANS_KEY, PREFERENCES_KEY];
/** `localStorage` until another tab moves the records out of it. From then on it holds an old copy. */
function untilMoved(storage: StorageLike): StorageLike {
  const mark = storage.getItem(MOVED_KEY);
  const check = (key: string): void => {
    if (RECORD_KEYS.includes(key) && storage.getItem(MOVED_KEY) !== mark) throw new Error("Another tab moved the saved records to a new place. Reload this page to go on.");
  };
  return {
    getItem: (key) => { check(key); return storage.getItem(key); },
    setItem: (key, value) => { check(key); storage.setItem(key, value); },
    removeItem: (key) => { check(key); storage.removeItem(key); },
  };
}

/** The records in `localStorage`, as every version before this one kept them. */
function localLibrary(given: StorageOptions, notices: readonly string[] = []): Library {
  const options = { ...given, storage: untilMoved(given.storage) };
  return {
    tankBank: createTankBankStore(options),
    savedPlans: createSavedPlansStore(options),
    preferences: () => legacyPreferences(options.storage),
    savePreferences: (_shown, next) => options.storage.setItem(PREFERENCES_KEY, JSON.stringify(next)),
    subscribe: () => () => undefined,
    arrived: async () => undefined,
    discarded: async () => undefined,
    syncChanged: () => undefined,
    reconcile: async () => undefined,
    notices,
    older: () => undefined,
    olderSeen: async () => undefined,
    asides: () => [],
    inDoubt: () => new Map(),
    settleAside: async () => undefined,
    partial: () => 0,
    tellsOfSync: () => undefined,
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
  const units = legacyChoices(storage);
  // Nobody knows whether a value equal to the default was chosen, so it counts as untouched.
  const untouched = Object.keys(units).filter((name) => !Object.hasOwn(changedValues(DEFAULT_UNITS, units), name));
  return {
    records: [
      ...(Object.keys(units).length === 0 ? [] : [{ kind: "settings" as const, id: SETTINGS_ID, values: { ...units }, untouched }]),
      ...(cylinders.ok ? cylinders.value : []).flatMap((entry) => (entry.valid ? [{ kind: "cylinder" as const, id: entry.record.id, values: cylinderValues(entry.record), revision: entry.record.revision }] : [])),
      ...(plans.ok ? plans.value : []).flatMap((entry) => (entry.valid
        ? [{ kind: "savedPlan" as const, id: entry.record.id, values: planValues(entry.record) }, { kind: "savedPlanState" as const, id: entry.record.id, values: planStateValues(entry.record) }]
        : [])),
    ],
    cylinders: cylinders.ok ? cylinders.value.filter((entry) => !entry.valid) : [],
    plans: plans.ok ? plans.value.filter((entry) => !entry.valid) : [],
    errors: { ...(cylinders.ok ? {} : { cylinders: cylinders.error }), ...(plans.ok ? {} : { plans: plans.error }) },
  };
}

/** The old keys as they are, to tell later whether a tab with an older version wrote them since. */
const legacyTexts = (storage: StorageLike): string => JSON.stringify(RECORD_KEYS.map((key) => storage.getItem(key)));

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

/**
 * The records moved to a database, and the one here is not it, or is empty. Only the copy from
 * before the move is certain, and nothing made or deleted since is in it. `movedAt` is empty when
 * nobody knows when that was.
 */
export class RecordsLost extends Error {
  public constructor(public readonly movedAt: string) { super("This browser does not have the database the saved records moved to."); }
}

type Mark = { readonly state: "moving" | "moved"; readonly generation: string; readonly at: string };
function readMark(storage: StorageLike): Mark | undefined {
  const text = storage.getItem(MOVED_KEY);
  if (text === null) return undefined;
  const [state, generation, at] = text.split(" ");
  // One that says something else, as builds before the release wrote, still says that they moved.
  return (state === "moving" || state === "moved") && generation && at ? { state, generation, at } : { state: "moved", generation: "", at: "" };
}
/** Never longer than the mark before it, so that a full storage still takes "moved" after "moving". */
const markText = ({ state, generation, at }: Mark): string => `${state} ${generation} ${at}`;

const MOVE_LOCK = "planner-records-move";
const MOVE_WAIT_MS = 10_000;
/**
 * One tab at a time. A browser without locks, or a tab that never lets go, does not keep the app
 * shut: the mark is read again before anything follows from it.
 */
async function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : (navigator as { readonly locks?: LockManager }).locks;
  if (locks === undefined) return work();
  let begun = false;
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(), MOVE_WAIT_MS);
  try {
    return await (locks.request(MOVE_LOCK, { signal: waiting.signal }, () => {
      begun = true;
      clearTimeout(timer);
      return work();
    }) as Promise<T>);
  } catch (error) {
    if (begun) throw error;
    return work();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Opens the stored records. Rejects when they are in the database and it does not open, or when it
 * is gone (`RecordsLost`): an old copy is never shown as current.
 */
export async function openLibrary(options: LibraryOptions = {}): Promise<Library> {
  const stores = storageOptions(options);
  const { storage } = stores;
  const listeners = new Set<(event: LibraryEvent) => void>();
  const emit = (event: LibraryEvent) => { for (const listener of [...listeners]) listener(event); };
  /** Why nothing can be stored or read any more. A cylinder may be another by now, so none is shown then. */
  let broken: string | undefined;
  const said: string[] = [];
  /** The old keys as they were when they were last taken over. */
  let texts = "";
  const begun = await oneAtATime(async (): Promise<{ readonly database: RecordDatabase; readonly taken: TakenOver } | undefined> => {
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
      // Read only now: another tab may have moved the records while this one waited.
      const mark = readMark(storage);
      if (mark === undefined) {
        // Nothing says that the records ever moved. A browser can lose that note too, or have had no room for it.
        if (readLegacy(storage).records.some(({ kind }) => kind !== "settings")) said.push("This browser's database did not open, so these are the records from its older storage. If you changed a cylinder lately, check its pressure and gas before you use it.");
        return undefined;
      }
      if (mark.state === "moved") throw error;
      // The move began, and nobody can say whether it was done.
      if (options.restore) return undefined;
      throw new RecordsLost(mark.at);
    }
    const markBefore = storage.getItem(MOVED_KEY);
    const mark = readMark(storage);
    let generation: string | undefined;
    let anew = false;
    try {
      generation = await database.generation();
      // Opening a database that is gone makes an empty one, and one with another name has other records.
      if (mark !== undefined && mark.generation !== generation) {
        if (!options.restore) throw new RecordsLost(mark.at);
        // The diver was offered the old copy, so that is what opens, and not some other records.
        anew = true;
        generation = undefined;
      } else if (mark !== undefined && options.restore) said.push("This browser has your latest records after all, so those opened, and not the old copy.");
      const moving: Mark = { state: "moving", generation: crypto.randomUUID(), at: new Date((options.now ?? Date.now)()).toISOString() };
      // Before the records move, so that no database is ever ahead of a mark that could not be written.
      if (generation === undefined) storage.setItem(MOVED_KEY, markText(moving));
      texts = legacyTexts(storage);
      const taken = await database.takeOver(readLegacy(storage).records, moving.generation, anew);
      if (mark?.state !== "moved" || mark.generation !== taken.generation) {
        // Left at "moving" it names this database all the same, and the next start tries again.
        try {
          storage.setItem(MOVED_KEY, markText({ ...moving, state: "moved", generation: taken.generation }));
        } catch {
          if (readMark(storage) === undefined) said.push("This browser has no room to note where the saved records are. If its database fails to open one day, old pressures could show. Free some space on this device, then reload this page.");
        }
      }
      return { database, taken };
    } catch (error) {
      // Nothing here changed, so the mark goes back to what it was.
      if (anew) try { storage.setItem(MOVED_KEY, markBefore!); } catch { /* It names no database then, and the next start asks again. */ }
      if (mark !== undefined || generation !== undefined || await database.generation().catch(() => "unknown") !== undefined) {
        database.close();
        throw error;
      }
      // No room for a second copy. Nothing was moved, for certain, so nothing is lost.
      database.close();
      if (readMark(storage)?.state === "moving") storage.removeItem(MOVED_KEY);
      return undefined;
    }
  });
  if (begun === undefined) return localLibrary(stores, said);
  const { database, taken } = begun;
  if (taken.restored && !options.restore) said.push("The old copy of the records that you chose is in use. What was changed since it was made is not in it, so check every pressure and gas before you use it.");
  let legacy = readLegacy(storage);

  /** The records as they are stored. */
  const rows = new Map<string, Row>();
  const pathOf = (kind: string, id: string) => `${kind} ${id}`;
  type Records = { readonly cylinders: Map<string, TankRecord>; readonly plans: Map<string, SavedPlanRecord> };
  const readInto = ({ cylinders, plans }: Records, kind: Row["kind"], id: string): void => {
    if (kind === "settings") return;
    if (kind === "cylinder") {
      const record = cylinderOf(rows.get(pathOf(kind, id)));
      if (record === undefined) cylinders.delete(id);
      else cylinders.set(id, record);
      return;
    }
    const record = savedPlanOf(rows.get(pathOf("savedPlan", id)), rows.get(pathOf("savedPlanState", id)));
    if (record === undefined) plans.delete(id);
    else plans.set(id, frozen(record));
  };
  /** What screens and calculations get: `rows`, and nothing else. */
  const shown: Records = { cylinders: new Map(), plans: new Map() };
  /** The same with the changes that are on their way to the database. Only the next change is made to these. */
  const working: Records = { cylinders: new Map(), plans: new Map() };
  let preferences = DEFAULT_UNITS;
  const storedPreferences = () => preferencesOf(rows.get(pathOf("settings", SETTINGS_ID)), DEFAULT_UNITS);

  let token: string | undefined;
  const load = async (): Promise<void> => {
    token = await database.token();
    for (const row of await database.rows()) rows.set(pathOf(row.kind, row.id), row);
    for (const row of rows.values()) for (const records of [shown, working]) readInto(records, row.kind, row.id);
    preferences = storedPreferences();
  };

  /** Changes made here that are not stored yet. While there are any, what is read back is older than the next change expects. */
  let pending = 0;
  const waiting = new Map<string, RecordKey>();
  const catchUp = (): void => {
    if (pending > 0) return;
    for (const [kind, id] of waiting.values()) {
      readInto(working, kind, id);
      if (kind === "settings") preferences = storedPreferences();
    }
    waiting.clear();
  };
  /** Takes these records as they are stored now, and answers with the cylinders that changed, as they were. */
  const keep = (keys: readonly RecordKey[], stored: readonly (Row | undefined)[]): Map<string, TankRecord> => {
    const before = new Map<string, TankRecord>();
    keys.forEach((key, index) => {
      const [kind, id] = key;
      const path = pathOf(kind, id);
      const row = stored[index];
      const was = kind === "cylinder" ? shown.cylinders.get(id) : undefined;
      if (was !== undefined && !was.unchecked && versionOf(row) !== versionOf(rows.get(path))) before.set(id, was);
      if (row === undefined) rows.delete(path);
      else rows.set(path, row);
      readInto(shown, kind, id);
      waiting.set(path, key);
    });
    catchUp();
    return before;
  };

  // One change after another, so that what is read back is never older than what is shown.
  let last: Promise<void> = Promise.resolve();
  const next = (work: () => Promise<void>): Promise<void> => {
    last = last.then(work);
    return last;
  };
  const channel = (options.channel ?? (() => (typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL) : undefined)))();

  let closed = false;
  const tell = (message: "sync" | readonly RecordKey[] | { readonly discarded: Discarded }): void => { if (!closed) channel?.postMessage(message); };

  let older = taken.conflicts;
  /** Shows what others stored. `discarded`: values of them that must not stay in a plan, also when the account's version is here already. */
  const take = async (keys: readonly RecordKey[], discarded?: Discarded["fills"]): Promise<void> => {
    older = await database.older();
    const before = keep(keys, await database.read(keys));
    const hidden = new Set(keys.flatMap(([kind, id]) => { const row = rows.get(pathOf(kind, id)); return row !== undefined && (row.unsure || isOutdated(row)) ? [id] : []; }));
    emit({
      kind: "arrived",
      cylinders: new Map([...before].filter(([id, was]) => !hidden.has(id) && !isFill(was, discarded?.get(id)))),
      ...(hidden.size > 0 ? { hidden } : {}),
      ...(discarded === undefined ? {} : { discarded }),
    });
  };
  /** What changed is not known here, so the values from before must not go into a plan. */
  const cannotRead = (): void => {
    broken ??= "The saved records could not be read again. Reload this page.";
    emit({ kind: "failed", message: broken });
  };
  /** Reads these records again, for example after sync stored them. */
  const readAgain = (keys: readonly RecordKey[], discarded?: Discarded["fills"]): Promise<void> => next(async () => {
    try { await take(keys, discarded); } catch { cannotRead(); }
  });
  /** Shows everything that others stored and this tab did not hear of. */
  const takeMissed = async (): Promise<void> => {
    const now = await database.token();
    if (now === token) return;
    const stored = await database.versions();
    const missed = [...new Set([...rows.keys(), ...stored.keys()])].filter((path) => versionOf(rows.get(path)) !== stored.get(path)?.version);
    const known = JSON.stringify(await database.older()) === JSON.stringify(older);
    if (missed.length > 0 || !known) await take(missed.map((path): RecordKey => { const row = rows.get(path); return stored.get(path)?.key ?? [row!.kind, row!.id]; }));
    token = now;
  };
  const nameOf = ([kind, id]: RecordKey): string => (kind === "settings" ? "the unit settings" : `“${(kind === "cylinder" ? shown.cylinders.get(id)?.name : shown.plans.get(id)?.title) ?? "a record"}”`);
  const olderNow = (): Older | undefined => {
    // One deleted since has no value to check.
    const changes = older.filter(([kind, id]) => kind === "settings" || rows.get(pathOf(kind, id))?.deleted === undefined);
    return changes.length === 0 ? undefined : { changes, message: `An older version of Planner in another tab changed ${[...new Set(changes.map(([kind, id]) => nameOf([kind, id])))].join(", ")} after it was changed here. What was changed here was kept, so a pressure or gas you saved in the older tab is not in use. Close that tab, and check the values before you use them.` };
  };
  /** Takes over what a tab that still runs an older version stored since. It writes only the old keys, and tells nobody. */
  const takeOlder = async (): Promise<void> => {
    const now = legacyTexts(storage);
    if (now === texts) return;
    legacy = readLegacy(storage);
    const { changed, conflicts } = await database.takeOver(legacy.records, taken.generation);
    texts = now;
    const keys = [...changed, ...conflicts.filter(([, , time]) => !older.some((one) => one[2] === time)).map(([kind, id]): RecordKey => [kind, id])];
    if (keys.length === 0) return;
    tell(keys);
    await take(keys);
  };
  const reconcile = (): Promise<void> => next(async () => {
    if (broken !== undefined) return;
    try {
      await takeOlder();
      await takeMissed();
    } catch { cannotRead(); }
  });
  // Before the first read, so that nothing another tab stores falls between the two.
  channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data === "sync") {
      emit({ kind: "sync" });
      // Going to another account changes records too.
      void reconcile();
    }
    else if (Array.isArray(event.data)) void readAgain(event.data as RecordKey[]);
    else if (isObject(event.data) && isObject(event.data.discarded)) {
      const { keys, fills } = event.data.discarded as unknown as Discarded;
      void readAgain(keys, fills);
    }
  });
  // A tab the browser put to sleep hears nothing.
  const onReturn = () => { if (document.visibilityState === "visible") void reconcile(); };
  // Sent to every other tab when one writes there, and only a tab with an older version does.
  const onStorage = ({ key }: StorageEvent) => { if (key !== null && RECORD_KEYS.includes(key)) void reconcile(); };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("storage", onStorage);
  }
  const close = (): void => {
    closed = true;
    listeners.clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("storage", onStorage);
    }
    channel?.close();
    database.close();
  };
  const loaded = load();
  last = loaded.catch(() => undefined);
  try {
    await loaded;
  } catch (error) {
    close();
    throw error;
  }
  if (taken.changed.length > 0) tell(taken.changed);
  // The screens show it from here on. Where this fails, the next start says it once more.
  if (taken.restored) await database.restoredShown().catch(() => undefined);
  // An older tab may have written between the move and the first moment this one could hear of it.
  if (legacyTexts(storage) !== texts) await reconcile();

  /** Whether the diver was told that a deletion reaches the other devices. */
  let told = false;
  /** Whether the last change made here was stored. */
  let lastStored: Promise<boolean> = Promise.resolve(true);
  const store = (operations: readonly Operation[]): void => {
    if (operations.length === 0) return;
    pending += 1;
    let isStored = false;
    lastStored = next(async () => {
      const keys = operations.map(({ kind, id }): RecordKey => [kind, id]);
      const unanswered = "This browser stopped answering for the saved records. Reload this page before you change anything.";
      let stored: readonly (Row | undefined)[];
      try {
        stored = await database.write(operations);
      } catch (error) {
        const quota = isObject(error) || error instanceof Error ? (error as { readonly name?: unknown }).name === "QuotaExceededError" : false;
        pending -= 1;
        for (const key of keys) waiting.set(pathOf(...key), key);
        // Something else may have changed the record: then its new values show, and are why this one was refused.
        try { await takeMissed(); } catch { broken ??= unanswered; }
        catchUp();
        emit({ kind: "failed", message: error instanceof RecordGone || error instanceof FillChanged || error instanceof DeletesEverywhere
          ? `${error.message} ${error instanceof DeletesEverywhere ? "Nothing was deleted. Delete it again if you want that." : "Your last change was not saved."}`
          : `Your last change was not saved. ${quota ? "This device has no room left for the app's data." : "Reload this page and try again."}` });
        return;
      }
      isStored = true;
      tell(keys);
      pending -= 1;
      const before = keep(keys, stored);
      emit({ kind: "written", keys });
      // The record may hold more than was changed here, such as a pressure from another tab this one has not heard of.
      const others = new Map([...before].flatMap(([id, was]) => {
        const now = shown.cylinders.get(id);
        const own = operations.find((operation) => operation.kind === "cylinder" && operation.id === id);
        if (now === undefined || now.unchecked || own === undefined || !("values" in own)) return [];
        const [old, stored] = [cylinderValues(was), cylinderValues(now)];
        if (!Object.keys(changedValues(old, stored)).some((name) => name !== "created" && !Object.hasOwn(own.values, name))) return [];
        // As it was, but for what was changed here: a plan must not go back to a pressure that the diver has just replaced.
        const mine = cylinderOf({ kind: "cylinder", id, revision: was.revision, fields: stamped({ ...old, ...Object.fromEntries(Object.keys(own.values).map((name) => [name, stored[name]])) }, unknownTime("x")) });
        return mine === undefined ? [] : [[id, mine] as const];
      }));
      if (others.size > 0) emit({ kind: "arrived", cylinders: others });
    }).then(() => isStored);
  };
  const refusal = (key: string): StorageResult<never> | undefined => (broken === undefined ? undefined : unreadable(diagnostic("STORAGE_UNAVAILABLE", key, broken)));


  /** An old key that cannot be read counts only while the database has nothing of its kind. */
  const lost = (kind: "cylinder" | "savedPlan", error: StorageDiagnostic | undefined) => ([...rows.values()].some((row) => row.kind === kind) ? undefined : error);
  const unreadable = (error: StorageDiagnostic): StorageResult<never> => ({ ok: false, error, diagnostics: [error] });
  const deletions = (kind: "cylinder" | "savedPlan", known: ReadonlyMap<string, unknown>, kept: ReadonlySet<string>): Operation[] =>
    [...known.keys()].filter((id) => !kept.has(id)).map((id) => ({ kind, id, deleted: true, told }));

  const readTanks = ({ cylinders }: Records) => (): StorageResult<readonly StoredEntry<TankRecord>[]> => {
      const refused = refusal(TANK_BANK_KEY);
      if (refused) return refused;
      const error = lost("cylinder", legacy.errors.cylinders);
      if (error) return unreadable(error);
      const entries = [...[...cylinders.values()].sort(byCreation).map((record): StoredEntry<TankRecord> => ({ valid: true, record })), ...legacy.cylinders];
      return { ok: true, value: entries, diagnostics: quarantineDiagnostics(TANK_BANK_KEY, entries) };
  };
  const tankSource: RecordSource<StoredEntry<TankRecord>> = {
    read: readTanks(working),
    stored: { read: readTanks(shown), done: () => lastStored },
    write: (entries) => {
      const refused = refusal(TANK_BANK_KEY);
      if (refused) return refused;
      const records = entries.flatMap((entry) => (entry.valid ? [entry.record] : []));
      const { cylinders } = working;
      const operations = deletions("cylinder", cylinders, new Set(records.map((record) => record.id)));
      for (const record of records) {
        const known = cylinders.get(record.id);
        if (known === record) continue;
        const values = cylinderValues(record);
        if (known === undefined) operations.push({ kind: "cylinder", id: record.id, values, create: true });
        else {
          const changed = Object.fromEntries(Object.entries(changedValues(cylinderValues(known), values)).filter(([name]) => name !== "created"));
          // Saved with nothing changed: a setting of the name to itself still counts it as a revision, as before.
          operations.push({ kind: "cylinder", id: record.id, values: Object.keys(changed).length > 0 ? changed : { name: record.name }, was: cylinderValues(known).fill });
        }
        cylinders.set(record.id, structuredClone(record));
      }
      for (const operation of operations) if ("deleted" in operation) cylinders.delete(operation.id);
      store(operations);
      return { ok: true, value: undefined, diagnostics: [] };
    },
  };
  const readPlans = ({ plans }: Records) => (): StorageResult<readonly SavedPlanRecord[]> => {
      const error = lost("savedPlan", legacy.errors.plans);
      if (error) return unreadable(error);
      const diagnostics = legacy.plans.map((_, index) => diagnostic("STORAGE_RECORD_QUARANTINED", SAVED_PLANS_KEY, `Saved plan ${index + 1} of an earlier version failed validation and was left as it was.`));
      return { ok: true, value: [...plans.values()].sort(byCreation), diagnostics };
  };
  const planSource: RecordSource<SavedPlanRecord> = {
    shared: true,
    read: readPlans(working),
    stored: { read: readPlans(shown), done: () => lastStored },
    write: (records) => {
      const refused = refusal(SAVED_PLANS_KEY);
      if (refused) return refused;
      const { plans } = working;
      const operations = deletions("savedPlan", plans, new Set(records.map((record) => record.id)));
      for (const record of records) {
        const known = plans.get(record.id);
        if (known === record) continue;
        const state = planStateValues(record);
        if (known === undefined) {
          operations.push({ kind: "savedPlan", id: record.id, values: planValues(record), create: true }, { kind: "savedPlanState", id: record.id, values: state, create: true });
        } else operations.push({ kind: "savedPlanState", id: record.id, values: changedValues(planStateValues(known), state), create: true });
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
    savePreferences: (seen, chosen) => {
      if (broken !== undefined) throw new Error(broken);
      const values = changedValues(seen, chosen);
      preferences = { ...preferences, ...values };
      store(Object.keys(values).length === 0 ? [] : [{ kind: "settings", id: SETTINGS_ID, values, create: true }]);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    database,
    arrived: async (keys) => {
      if (keys.length > 0) tell(keys);
      // Not only these: a tab that was closed in the middle of a sync told nobody what it stored.
      await reconcile();
      // Then what is stored is not what the screens have, and no sync may call itself done.
      if (broken !== undefined) throw new Error(broken);
    },
    discarded: async (what) => {
      if (what.keys.length === 0) return;
      tell({ discarded: what });
      await readAgain(what.keys, what.fills);
      if (broken !== undefined) throw new Error(broken);
    },
    syncChanged: () => tell("sync"),
    reconcile,
    notices: said,
    older: olderNow,
    olderSeen: ({ changes }) => next(async () => {
      if (broken !== undefined) return;
      const keys = changes.map(([kind, id]): RecordKey => [kind, id]);
      try {
        await database.olderSeen(changes);
        tell(keys);
        await take(keys);
      } catch { cannotRead(); }
    }),
    asides: () => [...rows.values()].flatMap((row) => {
      const here = otherFill(row);
      // Not while a later one is here that cannot be read: nobody could choose that.
      const inUse = row.kind !== "cylinder" || (here === undefined && !row.unsure) || (isUnread(row) && row.unread! > (row.pending?.s ?? "")) ? undefined : cylinderHeld(row);
      return inUse === undefined ? [] : [{ id: row.id, name: inUse.name, inUse, version: versionOf(row), ...(here === undefined ? {} : { here: here as Fill }), ...(row.unsure ? { unsure: true as const } : {}), ...(row.mend ? { mend: true as const } : {}) }];
    }),
    inDoubt: () => new Map([...rows.values()].flatMap((row) => (row.kind === "cylinder" && row.deleted === undefined && (row.unsure === true || isOutdated(row))
      ? [[row.id, cylinderHeld(row)?.name ?? "A cylinder"] as const] : []))),
    settleAside: ({ id, version }, use) => next(async () => {
      if (broken !== undefined) return;
      const keys: RecordKey[] = [["cylinder", id]];
      try {
        const stored = await database.settleAside(id, use, version);
        tell(keys);
        keep(keys, [stored]);
        emit({ kind: "written", keys });
      } catch (error) {
        try { await takeMissed(); } catch { return cannotRead(); }
        emit({ kind: "failed", message: error instanceof FillChanged ? `${error.message} Your choice was not saved. Look at the values again.` : "Your choice was not saved. Reload this page and try again." });
      }
    }),
    partial: () => [...rows.values()].filter((row) => row.deleted === undefined && !isOutdated(row) && (row.kind === "cylinder" ? !shown.cylinders.has(row.id)
      : row.kind === "savedPlan" ? !shown.plans.has(row.id) : row.kind === "savedPlanState" && !rows.has(pathOf("savedPlan", row.id)))).length,
    tellsOfSync: (tells) => { told = tells; },
    settled: () => last,
    close,
  };
}
