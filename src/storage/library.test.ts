import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { barGauge, fraction, liters, meters } from "../domain/units";
import { RecordDatabase } from "./database";
import { savedPlanIssues } from "./planShape";
import { MOVED_KEY, PREFERENCES_KEY, RecordsLost, openLibrary, type Library, type LibraryEvent } from "./library";
import { SAVED_PLANS_KEY, SavedPlansStore } from "./savedPlans";
import { TANK_BANK_KEY, TankBankStore } from "./tankBank";
import { MemoryStorage, cavePlan, ccrCavePlan, ccrPlan, ocPlan, tank } from "./testing/fixtures";
import type { StorageResult } from "./types";

let storage: MemoryStorage;
let factory: IDBFactory;
let now: number;
beforeEach(() => {
  storage = new MemoryStorage();
  factory = new IDBFactory();
  now = Date.UTC(2026, 11, 22);
});

const value = <T,>(result: StorageResult<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const opened: Library[] = [];
async function open(): Promise<Library> {
  const library = await openLibrary({ storage, factory, now: () => now, clock: () => new Date(now).toISOString() });
  opened.push(library);
  return library;
}
afterEach(() => { for (const library of opened.splice(0)) library.close(); });
/** What the version before this one wrote. */
function older() {
  let next = 0;
  const options = { storage, clock: () => `2026-10-0${(next % 9) + 1}T08:00:00.000Z`, idGenerator: (kind: "cylinder" | "plan") => `${kind}-${(next += 1)}` };
  return { tanks: new TankBankStore(options), plans: new SavedPlansStore(options) };
}
const heard = (library: Library) => {
  const events: LibraryEvent[] = [];
  library.subscribe((event) => { events.push(event); });
  return events;
};

describe("the move from localStorage", () => {
  it("keeps every record as it was, and leaves the old keys as they were", async () => {
    const { tanks, plans } = older();
    const first = value(tanks.create(tank("One")));
    const second = value(tanks.create({ ...tank("Two"), minimumPressureBar: undefined, role: undefined }));
    value(tanks.archive(second.id));
    for (const draft of [ocPlan(), ccrPlan(), cavePlan()]) value(plans.create(draft));
    value(plans.rename(value(plans.list())[0].id, "Renamed"));
    storage.setItem(PREFERENCES_KEY, JSON.stringify({ depth: "metric", pressure: "psi", cylinderCapacity: "imperial" }));
    const before = new Map(storage.values);
    const [cylinders, saved] = [value(tanks.list()), value(plans.list())];

    const library = await open();
    const shown = value(library.tankBank.list());
    expect(shown.map((record) => ({ ...record, revision: 0, role: record.role }))).toEqual(cylinders.map((record) => ({ ...record, revision: 0, role: record.role })));
    expect(shown[0].id).toBe(first.id);
    expect(JSON.parse(JSON.stringify(value(library.savedPlans.list())))).toEqual(JSON.parse(JSON.stringify(saved)));
    expect(library.preferences()).toEqual({ depth: "metric", pressure: "psi", cylinderCapacity: "imperial" });
    for (const [key, text] of before) expect(storage.getItem(key)).toBe(text);
    expect(storage.getItem(MOVED_KEY)).toMatch(/^moved \S+ 2026-12-22T/);
  });

  it("happens once: a record deleted since does not come back when the app opens again", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    const library = await open();
    value(library.tankBank.delete(record.id));
    await library.settled();
    library.close();
    expect(value((await open()).tankBank.list())).toEqual([]);
  });

  it("takes over what a tab with the older version writes later, and not over a change made here since", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    let library = await open();
    value(library.tankBank.edit(record.id, { name: "Named here" }));
    await library.settled();
    library.close();
    value(tanks.edit(record.id, { currentPressureBar: barGauge(150) }));
    value(tanks.create(tank("Made there")));
    now += 1000;
    library = await open();
    const shown = value(library.tankBank.list());
    expect(shown.map((one) => one.name).sort()).toEqual(["Made there", "Named here"]);
    expect(shown.find((one) => one.id === record.id)?.currentPressureBar).toBe(150);
  });

  it("keeps what was changed here when a tab with the older version changed the same later, and says so", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    let library = await open();
    expect(library.older()).toBeUndefined();
    value(library.tankBank.edit(record.id, { waterVolumeL: liters(24), currentPressureBar: barGauge(100) }));
    await library.settled();
    library.close();
    value(tanks.edit(record.id, { currentPressureBar: barGauge(220) }));
    for (let again = 0; again < 3; again += 1) {
      now += 1000;
      library = await open();
      expect(value(library.tankBank.get(record.id))).toMatchObject({ waterVolumeL: 24, currentPressureBar: 100 });
      // Until the diver says that they know.
      if (again === 2) expect(library.older()).toBeUndefined();
      else expect(library.older()?.message).toContain("“Back gas”");
      if (again === 1) await library.olderSeen(library.older()!);
      library.close();
    }
  });

  it("notices that an older tab changed a pressure and set it back to what was taken over before", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    const library = await open();
    value(tanks.edit(record.id, { currentPressureBar: barGauge(65) }));
    await library.reconcile();
    value(library.tankBank.edit(record.id, { currentPressureBar: barGauge(200) }));
    await library.settled();
    for (const pressure of [205, 65]) value(tanks.edit(record.id, { currentPressureBar: barGauge(pressure) }));
    await library.reconcile();
    expect(value(library.tankBank.get(record.id))?.currentPressureBar).toBe(200);
    const first = library.older()!;
    expect(first.message).toContain("“Back gas”");
    // A later change is another one: an answer to the first does not count for it.
    value(tanks.edit(record.id, { currentPressureBar: barGauge(40) }));
    await library.reconcile();
    await library.olderSeen(first);
    expect(library.older()?.message).toContain("“Back gas”");
    await library.olderSeen(library.older()!);
    expect(library.older()).toBeUndefined();
  });

  it("takes over what an older tab writes while this one is open, before a new plan can use the value from before", async () => {
    const { tanks } = older();
    const [record, other] = [value(tanks.create(tank())), value(tanks.create(tank("Other")))];
    const library = await open();
    const events = heard(library);
    value(tanks.edit(record.id, { currentPressureBar: barGauge(65) }));
    const added = value(tanks.create(tank("New there")));
    await library.reconcile();
    expect(value(library.tankBank.get(record.id))?.currentPressureBar).toBe(65);
    expect(value(library.tankBank.get(added.id))?.name).toBe("New there");
    // A plan on screen keeps what it was made with, as after any other tab's change.
    expect(events).toMatchObject([{ kind: "arrived", cylinders: new Map([[record.id, expect.objectContaining({ currentPressureBar: 200 })]]) }]);
    // Nothing is taken twice, and a value changed here since stays.
    await library.reconcile();
    expect(events).toHaveLength(1);
    value(library.tankBank.edit(other.id, { currentPressureBar: barGauge(100) }));
    await library.settled();
    value(tanks.edit(other.id, { currentPressureBar: barGauge(220) }));
    await library.reconcile();
    expect(value(library.tankBank.get(other.id))?.currentPressureBar).toBe(100);
    expect(events.at(-1)?.kind).toBe("arrived");
    expect(library.older()?.message).toContain("“Other”");
    // This tab may be in the background. The next one says it too, and an answer in one counts for all.
    const next = await open();
    expect(next.older()?.message).toContain("“Other”");
    await next.olderSeen(next.older()!);
    await library.reconcile();
    for (const one of [library, next]) expect(one.older()).toBeUndefined();
  });

  it("takes a unit set back to the default in an older tab, and none that was never chosen", async () => {
    storage.setItem(PREFERENCES_KEY, JSON.stringify({ depth: "metric", pressure: "psi", cylinderCapacity: "imperial" }));
    let library = await open();
    expect((await library.database!.rows()).find((row) => row.kind === "settings")?.fields).toEqual({ depth: { s: expect.any(String) as string, x: "metric" } });
    library.close();
    storage.setItem(PREFERENCES_KEY, JSON.stringify({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }));
    library = await open();
    expect(library.preferences().depth).toBe("imperial");
  });

  it("says that the browser lost the records, and opens the old copy only when asked", async () => {
    const { tanks } = older();
    value(tanks.create(tank()));
    const library = await open();
    value(library.tankBank.create(tank("Since")));
    await library.settled();
    library.close();
    factory = new IDBFactory();
    for (let again = 0; again < 2; again += 1) await expect(open()).rejects.toThrow(RecordsLost);
    const restored = await openLibrary({ storage, factory, now: () => now, restore: true });
    opened.push(restored);
    expect(value(restored.tankBank.list()).map((one) => one.name)).toEqual(["Back gas"]);
    restored.close();
    expect(value((await open()).tankBank.list())).toHaveLength(1);
  });

  it("takes the end of the move as open while it could not be noted, and never as not begun", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (key, text) => { if (text.startsWith("moved")) throw new Error("full"); setItem(key, text); };
    const library = await open();
    value(library.tankBank.edit(record.id, { currentPressureBar: barGauge(65) }));
    await library.settled();
    library.close();
    const broken = { open: () => { throw new Error("no database"); } } as unknown as IDBFactory;
    await expect(openLibrary({ storage, factory: broken })).rejects.toThrow(RecordsLost);
    // Asked for, the old copy opens, and with the database back the records are there.
    const old = await openLibrary({ storage, factory: broken, restore: true });
    expect(value(old.tankBank.get(record.id))?.currentPressureBar).toBe(200);
    expect(value((await open()).tankBank.get(record.id))?.currentPressureBar).toBe(65);
  });

  it("asks before it goes on with a database that is not the one the records moved to", async () => {
    const { tanks } = older();
    value(tanks.create(tank()));
    (await open()).close();
    const mark = storage.getItem(MOVED_KEY)!;
    storage.setItem(MOVED_KEY, mark.replace(/^moved \S+/, "moved another"));
    await expect(open()).rejects.toThrow(RecordsLost);
    expect(storage.getItem(MOVED_KEY)).toContain("another");
    // As a build from before the release marked it.
    storage.setItem(MOVED_KEY, "true");
    await expect(open()).rejects.toMatchObject({ movedAt: "" });
    // Asked for the old copy, it opens that and nothing of the other database.
    const other = await openLibrary({ storage: new MemoryStorage(), factory, now: () => now }).catch(() => undefined);
    value(other!.tankBank.create(tank("Not from here")));
    await other!.settled();
    other!.close();
    const restored = await openLibrary({ storage, factory, now: () => now, restore: true });
    opened.push(restored);
    expect(value(restored.tankBank.list())).toMatchObject([{ name: "Back gas", currentPressureBar: 200 }]);
    expect(storage.getItem(MOVED_KEY)).toMatch(/^moved /);
    expect(storage.getItem(MOVED_KEY)?.split(" ")[1]).not.toBe(mark.split(" ")[1]);
    restored.close();
    expect(value((await open()).tankBank.list())).toHaveLength(1);
  });

  it("changes nothing when the old copy cannot be opened in place of another database, and says when the latest opened instead", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    let library = await open();
    value(library.tankBank.edit(record.id, { currentPressureBar: barGauge(65) }));
    await library.settled();
    library.close();
    const mark = storage.getItem(MOVED_KEY)!;
    const other = mark.replace(/^moved \S+/, "moved another");
    storage.setItem(MOVED_KEY, other);
    const setItem = storage.setItem.bind(storage);
    storage.setItem = () => { throw new Error("full"); };
    const restore = () => openLibrary({ storage, factory, now: () => now, restore: true });
    await expect(restore()).rejects.toThrow("full");
    storage.setItem = setItem;
    expect(storage.getItem(MOVED_KEY)).toBe(other);
    // The database is as it was, and is the right one after all.
    storage.setItem(MOVED_KEY, mark);
    library = await restore();
    opened.push(library);
    expect(value(library.tankBank.get(record.id))?.currentPressureBar).toBe(65);
    expect(library.notices).toEqual([expect.stringContaining("latest records after all")]);
  });

  it.each([["is another", false], ["is gone", true]])("says that the old copy is in use when it could not be shown after the diver chose it, and the database %s", async (_name, gone) => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    (await open()).close();
    if (gone) factory = new IDBFactory();
    else storage.setItem(MOVED_KEY, storage.getItem(MOVED_KEY)!.replace(/^moved \S+/, "moved another"));
    const rows = vi.spyOn(RecordDatabase.prototype, "rows").mockRejectedValueOnce(new Error("The database refused a request."));
    await expect(openLibrary({ storage, factory, now: () => now, restore: true })).rejects.toThrow("refused");
    rows.mockRestore();
    let library = await open();
    expect(value(library.tankBank.get(record.id))?.currentPressureBar).toBe(200);
    expect(library.notices).toEqual([expect.stringContaining("The old copy of the records that you chose is in use")]);
    library.close();
    library = await open();
    expect(library.notices).toEqual([]);
  });

  it("says so when the move cannot be noted, and that the old copy may be old when there is no note", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    let library = await open();
    expect(library.notices).toEqual([]);
    value(library.tankBank.edit(record.id, { currentPressureBar: barGauge(65) }));
    await library.settled();
    library.close();
    storage.removeItem(MOVED_KEY);
    const setItem = storage.setItem.bind(storage);
    storage.setItem = () => { throw new Error("full"); };
    library = await open();
    expect(value(library.tankBank.get(record.id))?.currentPressureBar).toBe(65);
    expect(library.notices).toEqual([expect.stringContaining("no room to note")]);
    library.close();
    const broken = { open: () => { throw new Error("no database"); } } as unknown as IDBFactory;
    expect((await openLibrary({ storage, factory: broken })).notices).toEqual([expect.stringContaining("check its pressure and gas")]);
    expect((await openLibrary({ storage: new MemoryStorage(), factory: broken })).notices).toEqual([]);
    storage.setItem = setItem;
    expect((await open()).notices).toEqual([]);
  });

  it("does not fall back to the old copy when another tab moved the records while this one waited", async () => {
    const { tanks } = older();
    const record = value(tanks.create(tank()));
    let fail: () => void = () => undefined;
    const slow = { open: () => { const request: { onerror?: () => void; error: Error } = { error: new Error("no database") }; fail = () => request.onerror?.(); return request; } } as unknown as IDBFactory;
    const late = openLibrary({ storage, factory: slow });
    const refused = expect(late).rejects.toThrow("no database");
    // The lock would make this wait. A browser without locks does not have it.
    storage.setItem(MOVED_KEY, "moved elsewhere 2026-12-22T00:00:00.000Z");
    await new Promise((resolve) => setTimeout(resolve, 5));
    fail();
    await refused;
    expect(value(tanks.get(record.id))?.currentPressureBar).toBe(200);
  });

  it("shows and changes nothing in localStorage any more once another tab moved the records", async () => {
    const { tanks } = older();
    value(tanks.create(tank()));
    const broken = { open: () => { throw new Error("no database"); } } as unknown as IDBFactory;
    const staying = await openLibrary({ storage, factory: broken });
    expect(value(staying.tankBank.list())).toHaveLength(1);
    await open();
    expect(staying.tankBank.list()).toMatchObject({ ok: false, error: { code: "STORAGE_UNAVAILABLE" } });
    expect(() => staying.savePreferences(staying.preferences(), staying.preferences())).toThrow("Reload this page");
  });

  it.each([["damaged", "{"], ["gone", undefined], ["of another kind", JSON.stringify({ depth: 3, pressure: "furlongs" })]])("keeps the units it has when the old ones are %s", async (_name, text) => {
    const metric = { depth: "metric", pressure: "bar", cylinderCapacity: "metric" } as const;
    storage.setItem(PREFERENCES_KEY, JSON.stringify(metric));
    (await open()).close();
    if (text === undefined) storage.removeItem(PREFERENCES_KEY);
    else storage.setItem(PREFERENCES_KEY, text);
    let library = await open();
    expect(library.preferences()).toEqual(metric);
    library.close();
    // One value that can be read is taken, and the others stay.
    storage.setItem(PREFERENCES_KEY, JSON.stringify({ depth: "imperial" }));
    library = await open();
    expect(library.preferences()).toEqual({ ...metric, depth: "imperial" });
  });

  it("stays with localStorage when there is no room to note the move", async () => {
    value(older().tanks.create(tank()));
    storage.setItem = () => { throw Object.assign(new Error("full"), { name: "QuotaExceededError" }); };
    const library = await open();
    expect(library.database).toBeUndefined();
    expect(value(library.tankBank.list())).toHaveLength(1);
  });

  it("finishes a move that was cut short, and never falls back to the old copy after it", async () => {
    value(older().tanks.create(tank()));
    const library = await open();
    library.close();
    storage.setItem(MOVED_KEY, storage.getItem(MOVED_KEY)!.replace("moved", "moving"));
    (await open()).close();
    expect(storage.getItem(MOVED_KEY)).toMatch(/^moved /);
  });

  it("leaves a cylinder that fails the checks where it is, and goes on naming it", async () => {
    const { tanks } = older();
    value(tanks.create(tank()));
    const envelope = JSON.parse(storage.getItem(TANK_BANK_KEY)!) as { records: unknown[] };
    envelope.records.push({ id: "bad", name: "Deco 50", gas: { oxygen: "0.5" } });
    storage.setItem(TANK_BANK_KEY, JSON.stringify(envelope));
    const library = await open();
    const listed = library.tankBank.list();
    expect(value(listed)).toHaveLength(1);
    expect(listed.diagnostics[0]).toMatchObject({ code: "STORAGE_RECORD_QUARANTINED", record: { id: "bad" } });
    // A change here does not touch it either.
    value(library.tankBank.create(tank("Next")));
    expect(library.tankBank.list().diagnostics).toHaveLength(1);
  });

  it("reports a key it cannot read and changes nothing", async () => {
    storage.setItem(SAVED_PLANS_KEY, "{");
    const library = await open();
    expect(library.savedPlans.list().ok).toBe(false);
    expect(library.savedPlans.create(ocPlan()).ok).toBe(false);
    expect(value(library.tankBank.list())).toEqual([]);
    expect(storage.getItem(SAVED_PLANS_KEY)).toBe("{");
  });

  it("shows the records it has though an old key is damaged since", async () => {
    let library = await open();
    value(library.tankBank.create(tank()));
    value(library.savedPlans.create(ocPlan()));
    await library.settled();
    library.close();
    storage.setItem(TANK_BANK_KEY, "{");
    storage.setItem(SAVED_PLANS_KEY, "{");
    library = await open();
    expect(value(library.tankBank.list())).toHaveLength(1);
    expect(value(library.savedPlans.list())).toHaveLength(1);
    expect(storage.getItem(TANK_BANK_KEY)).toBe("{");
  });

  it("goes on with localStorage where the browser has no database, and never shows the old copy once the records moved", async () => {
    const broken = { open: () => { throw new Error("no database"); } } as unknown as IDBFactory;
    const { tanks } = older();
    value(tanks.create(tank()));
    const library = await openLibrary({ storage, factory: broken });
    expect(library.database).toBeUndefined();
    value(library.tankBank.create(tank("Second")));
    expect(value(tanks.list())).toHaveLength(2);
    (await open()).close();
    await expect(openLibrary({ storage, factory: broken })).rejects.toThrow("no database");
  });
});

describe("records in the database", () => {
  it("show a change once it is stored, and keep it", async () => {
    let library = await open();
    const events = heard(library);
    const made = value(library.tankBank.create(tank()));
    const plan = value(library.savedPlans.create(ocPlan()));
    expect(value(library.tankBank.list())).toEqual([]);
    now += 1000;
    value(library.tankBank.edit(made.id, { currentPressureBar: barGauge(90) }));
    value(library.savedPlans.archive(plan.id));
    library.savePreferences(library.preferences(), { ...library.preferences(), pressure: "bar" });
    await library.settled();
    expect(events.every((event) => event.kind === "written")).toBe(true);
    const shown = [value(library.tankBank.list()), value(library.savedPlans.list()), library.preferences()];
    library.close();
    library = await open();
    expect(JSON.parse(JSON.stringify([value(library.tankBank.list()), value(library.savedPlans.list()), library.preferences()]))).toEqual(JSON.parse(JSON.stringify(shown)));
    expect(value(library.tankBank.list())[0]).toMatchObject({ currentPressureBar: 90 });
    expect(value(library.savedPlans.list())[0].archived).toBe(true);
  });

  it("change only what the diver changed since the editor opened", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    const editor = { record: made, draft: tank() };
    value(library.tankBank.edit(made.id, { waterVolumeL: liters(24), currentPressureBar: barGauge(80) }));
    value(library.tankBank.edit(made.id, { ...editor.draft, name: "Left twin" }, editor));
    await library.settled();
    const now = value(library.tankBank.get(made.id))!;
    expect(now).toMatchObject({ name: "Left twin", waterVolumeL: 24, currentPressureBar: 80 });
    // Gas, pressure, and size are one group, and somebody else set it since: it is not set over that unasked.
    const nitrox = { ...editor.draft, gas: { ...editor.draft.gas, oxygen: fraction(0.32) } };
    expect(library.tankBank.edit(made.id, nitrox, editor)).toMatchObject({ ok: false, error: { code: "STORAGE_CONFLICT" } });
    value(library.tankBank.edit(made.id, nitrox, { ...editor, record: now }));
    await library.settled();
    expect(value(library.tankBank.get(made.id))).toMatchObject({ name: "Left twin", waterVolumeL: 12, currentPressureBar: 200, gas: { oxygen: 0.32 } });
  });

  it("say that a change was not saved, and show what is stored", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    await library.settled();
    const events = heard(library);
    library.database!.write = () => Promise.reject(Object.assign(new Error("full"), { name: "QuotaExceededError" }));
    value(library.tankBank.edit(made.id, { name: "Lost" }));
    expect(value(library.tankBank.get(made.id))?.name).toBe("Back gas");
    expect(await library.tankBank.stored()).toBe(false);
    expect(events).toEqual([{ kind: "failed", message: "Your last change was not saved. This device has no room left for the app's data." }]);
    expect(value(library.tankBank.get(made.id))?.name).toBe("Back gas");
  });

  it("offer no cylinder, and take no change, when the browser stops answering", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    expect(await library.tankBank.stored()).toBe(true);
    library.database!.write = () => Promise.reject(new Error("gone"));
    library.database!.versions = () => Promise.reject(new Error("gone"));
    value(library.tankBank.edit(made.id, { name: "Lost" }));
    value(library.savedPlans.create(ocPlan()));
    await library.settled();
    // Another tab may have changed its pressure by now.
    expect(library.tankBank.list()).toMatchObject({ ok: false, error: { code: "STORAGE_UNAVAILABLE" } });
    expect(value(library.savedPlans.list())).toEqual([]);
    expect(library.tankBank.edit(made.id, { name: "Again" })).toMatchObject({ ok: false, error: { code: "STORAGE_UNAVAILABLE" } });
    expect(() => library.savePreferences(library.preferences(), library.preferences())).toThrow("Reload");
  });

  it("use a pressure from the moment it is stored, whatever the browser answers after that", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    await library.settled();
    library.database!.read = () => Promise.reject(new Error("gone"));
    value(library.tankBank.edit(made.id, { currentPressureBar: barGauge(65) }));
    expect(await library.tankBank.stored()).toBe(true);
    expect(value(library.tankBank.get(made.id))?.currentPressureBar).toBe(65);
    // One stored elsewhere that cannot be read leaves nothing to plan with.
    await library.database!.write([{ kind: "cylinder", id: made.id, values: { name: "Elsewhere" } }]);
    await expect(library.arrived([["cylinder", made.id]])).rejects.toThrow("could not be read");
    expect(library.tankBank.get(made.id).ok).toBe(false);
  });

  /** Two tabs that hear nothing of each other until they look. */
  async function tabs(): Promise<readonly [Library, Library]> {
    const silent = () => openLibrary({ storage, factory, now: () => now, channel: () => undefined });
    const pair = [await silent(), await silent()] as const;
    opened.push(...pair);
    return pair;
  }

  it("never offer a pressure that was not saved, nor pin a plan to it", async () => {
    const [here, there] = await tabs();
    const { id } = value(here.tankBank.create({ ...tank(), currentPressureBar: barGauge(80) }));
    await here.settled();
    await there.reconcile();
    const events = heard(here);
    value(there.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await there.settled();
    // The other tab's change is being read while this one makes its own, which then fails.
    const { read } = here.database!;
    let answer: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    here.database!.read = async (keys) => { await held; return read.call(here.database, keys); };
    const caughtUp = here.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 5));
    here.database!.write = () => Promise.reject(new Error("refused"));
    value(here.tankBank.edit(id, { currentPressureBar: barGauge(200) }));
    expect(value(here.tankBank.get(id))?.currentPressureBar).toBe(80);
    answer();
    await caughtUp;
    expect(await here.tankBank.stored()).toBe(false);
    expect(value(here.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(events.map((event) => event.kind)).toEqual(["arrived", "failed"]);
    expect(events[0].kind === "arrived" && events[0].cylinders.get(id)?.currentPressureBar).toBe(80);
  });

  it("refuse a fill made on top of one this tab has not heard of, and show that one", async () => {
    const [here, there] = await tabs();
    const { id } = value(here.tankBank.create(tank()));
    await here.settled();
    await there.reconcile();
    value(there.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await there.settled();
    const events = heard(here);
    value(here.tankBank.edit(id, { waterVolumeL: liters(24) }));
    expect(await here.tankBank.stored()).toBe(false);
    expect(value(here.tankBank.get(id))).toMatchObject({ waterVolumeL: 12, currentPressureBar: 65 });
    expect(events).toMatchObject([{ kind: "arrived" }, { kind: "failed", message: expect.stringContaining("another tab") as string }]);
    expect(events[0].kind === "arrived" && events[0].cylinders.get(id)?.currentPressureBar).toBe(200);
  });

  it("tell a plan of another tab's pressure that a change here brought along", async () => {
    const [here, there] = await tabs();
    const { id } = value(here.tankBank.create(tank()));
    await here.settled();
    await there.reconcile();
    value(there.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await there.settled();
    const events = heard(here);
    value(here.tankBank.edit(id, { name: "Left twin" }));
    expect(await here.tankBank.stored()).toBe(true);
    expect(value(here.tankBank.get(id))).toMatchObject({ name: "Left twin", currentPressureBar: 65 });
    expect(events.map((event) => event.kind)).toEqual(["written", "arrived"]);
    expect(events[1].kind === "arrived" && events[1].cylinders.get(id)?.currentPressureBar).toBe(200);
  });

  it("keep a pressure stored here in the plan when another tab renamed the cylinder at the same time", async () => {
    const [here, there] = await tabs();
    const { id } = value(here.tankBank.create(tank()));
    await here.settled();
    await there.reconcile();
    value(there.tankBank.edit(id, { name: "Renamed" }));
    await there.settled();
    const events = heard(here);
    value(here.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await here.settled();
    expect(value(here.tankBank.get(id))).toMatchObject({ name: "Renamed", currentPressureBar: 65 });
    expect(events.map((event) => event.kind)).toEqual(["written", "arrived"]);
    expect(events[1].kind === "arrived" && events[1].cylinders.get(id)).toMatchObject({ name: "Back gas", currentPressureBar: 65 });
  });

  it("take a pressure another tab stored right after one stored here for that tab's", async () => {
    const [here, there] = await tabs();
    const made = value(here.tankBank.create(tank()));
    await here.settled();
    await there.reconcile();
    const write = here.database!.write.bind(here.database!);
    here.database!.write = async (operations) => {
      const stored = await write(operations);
      await there.reconcile();
      value(there.tankBank.edit(made.id, { currentPressureBar: barGauge(200) }));
      await there.settled();
      return stored;
    };
    const events = heard(here);
    value(here.tankBank.edit(made.id, { currentPressureBar: barGauge(65) }));
    await here.settled();
    expect(value(here.tankBank.get(made.id))?.currentPressureBar).toBe(65);
    await here.reconcile();
    expect(events.map((event) => event.kind)).toEqual(["written", "arrived"]);
    expect(events[1]).toMatchObject({ cylinders: new Map([[made.id, expect.objectContaining({ currentPressureBar: 65 })]]) });
  });

  it("catch up in a tab that slept through the other one's changes", async () => {
    const [here, there] = [await openLibrary({ storage, factory, now: () => now, channel: () => undefined }), await openLibrary({ storage, factory, now: () => now, channel: () => undefined })];
    opened.push(here, there);
    const [kept, gone] = [value(here.tankBank.create(tank("Kept"))), value(here.tankBank.create(tank("Gone")))];
    await here.settled();
    await there.reconcile();
    expect(value(there.tankBank.list())).toHaveLength(2);
    const events = heard(there);
    await there.reconcile();
    expect(events).toEqual([]);
    value(here.tankBank.edit(kept.id, { currentPressureBar: barGauge(60) }));
    value(here.tankBank.delete(gone.id));
    await here.settled();
    await there.reconcile();
    expect(value(there.tankBank.list())).toMatchObject([{ name: "Kept", currentPressureBar: 60 }]);
    expect(events).toHaveLength(1);
    expect(events[0].kind === "arrived" && events[0].cylinders.get(kept.id)?.currentPressureBar).toBe(200);
  });

  it("reach another tab also when only the start of a sync is told", async () => {
    const [here, there] = [await open(), await open()];
    const made = value(here.tankBank.create(tank()));
    await here.settled();
    await there.reconcile();
    await here.database!.write([{ kind: "cylinder", id: made.id, values: { name: "From the start" } }]);
    here.syncChanged();
    while (value(there.tankBank.get(made.id))?.name !== "From the start") await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it("reach another tab, with the values the cylinder had there", async () => {
    const [here, there] = [await open(), await open()];
    const events = heard(there);
    const waitFor = async (count: number) => { while (events.length < count) await new Promise((resolve) => setTimeout(resolve, 5)); };
    const made = value(here.tankBank.create(tank()));
    await waitFor(1);
    value(here.tankBank.edit(made.id, { currentPressureBar: barGauge(60) }));
    await waitFor(2);
    expect(value(there.tankBank.get(made.id))?.currentPressureBar).toBe(60);
    expect(events[1].kind === "arrived" && events[1].cylinders.get(made.id)?.currentPressureBar).toBe(200);
    // Deleted here and edited there before it heard: the edit is refused, and says so.
    value(here.tankBank.delete(made.id));
    await here.settled();
    value(there.tankBank.edit(made.id, { name: "Too late" }));
    await there.settled();
    expect(events.some((event) => event.kind === "failed" && event.message.includes("deleted on another device or in another tab"))).toBe(true);
  });
});

describe("the check of a plan from another device", () => {
  it.each([["open circuit", ocPlan], ["CCR", ccrPlan], ["cave", cavePlan]])("passes a real %s plan and not one with a part missing", (_name, draft) => {
    const record = JSON.parse(JSON.stringify(value(older().plans.create(draft())))) as Record<string, unknown>;
    expect(savedPlanIssues(record)).toEqual([]);
    const without = (change: (copy: any) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const copy = structuredClone(record);
      change(copy);
      return savedPlanIssues(copy);
    };
    expect(without((copy) => { delete copy.calculatedPlan.segments[0].tissuesAfter; })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.segments = []; })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.segments = copy.calculatedPlan.segments.filter((segment: { kind: string }) => segment.kind !== "bottom" && segment.kind !== "penetration"); })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.summary.runtimeSeconds += 60; })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.finalTissues.compartments.pop(); })).toEqual(["calculatedPlan"]);
    // It ends at depth.
    expect(without((copy) => {
      const { calculatedPlan: plan } = copy;
      const last = plan.segments.findIndex((segment: { kind: string }) => segment.kind === "ascent");
      plan.segments = plan.segments.slice(0, last);
      plan.stops = [];
      plan.summary = { ...plan.summary, runtimeSeconds: plan.segments.at(-1).startRuntimeSeconds + plan.segments.at(-1).durationSeconds, decompressionSeconds: 0 };
    })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.segments[0].gasId = "unknown"; })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.segments[0].gasName = "Oxygen"; })).toEqual(["calculatedPlan"]);
    expect(without((copy) => { copy.calculatedPlan.summary.ttsSeconds -= 7; })).toEqual(["calculatedPlan"]);
    // The way out of this cave ends at the surface, so its time to surface is zero.
    if (record.caveInputSnapshot === undefined) expect(without((copy) => { copy.calculatedPlan.summary.ttsSeconds = 0; })).toEqual(["calculatedPlan"]);
    if (record.caveInputSnapshot !== undefined || (record.normalizedInputSnapshot as { mode: string }).mode === "oc") expect(without((copy) => { copy.calculatedPlan.gasLedger = []; })).toEqual(["calculatedPlan"]);
    // The cave plan has no stops to leave out.
    if (record.caveInputSnapshot === undefined) {
      expect(without(({ calculatedPlan: { stops } }) => { stops[0].durationSeconds += stops.at(-1).durationSeconds - 1; stops.at(-1).durationSeconds = 1; })).toEqual(["calculatedPlan"]);
      expect(without(({ calculatedPlan: { stops } }) => { stops.reverse(); })).toEqual(["calculatedPlan"]);
    }
    if (record.caveInputSnapshot === undefined) expect(without((copy) => { copy.calculatedPlan.stops = []; copy.calculatedPlan.summary.decompressionSeconds = 0; })).toEqual(["calculatedPlan"]);
    if (record.caveInputSnapshot === undefined) return;
    expect(without((copy) => { delete copy.caveInputSnapshot.route[0].accessibleCylinderIds; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveInputSnapshot.reserve = { kind: "custom" }; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveInputSnapshot.route = []; copy.caveResultSnapshot.exitTimeline = []; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveResultSnapshot.exitTimeline[0].durationSeconds += 60; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveResultSnapshot.exitTimeline[0].accessibleCylinderIds = ["unknown"]; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveResultSnapshot.gasLedger = []; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveResultSnapshot.exitTimeline = [{}]; })).toEqual(["caveResultSnapshot"]);
  });

  it("passes a real CCR cave plan, and not one whose bailout does not fit it", () => {
    const record = JSON.parse(JSON.stringify(value(older().plans.create(ccrCavePlan())))) as Record<string, unknown>;
    expect(savedPlanIssues(record)).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const after = (change: (result: any) => void) => {
      const copy = structuredClone(record);
      change(copy.caveResultSnapshot);
      return savedPlanIssues(copy);
    };
    expect(after((result) => { result.scenarios[0].plan.summary.ttsSeconds = 0; })).toEqual(["caveResultSnapshot"]);
    expect(after((result) => { result.gasLedger = []; })).toEqual(["caveResultSnapshot"]);
    expect(after((result) => { result.gasLedger[0].gasId = "unknown"; })).toEqual(["caveResultSnapshot"]);
    expect(after((result) => { result.gasLedger[0].totalUsedL = 1; })).toEqual(["caveResultSnapshot"]);
  });

  it("passes a CCR cave plan whose loop fails just before the end, and one with no failure to show", () => {
    for (const scenarios of [[{ kind: "ccr-loop-failure" as const, targetDistanceM: meters(59.9) }], [{ kind: "ccr-loop-failure" as const, targetDistanceM: meters(30) }], []]) {
      expect(savedPlanIssues(JSON.parse(JSON.stringify(value(older().plans.create(ccrCavePlan("Sump", { scenarios }))))))).toEqual([]);
    }
  });

  it("passes a gas whose own name looks like a setpoint", () => {
    const draft = JSON.parse(JSON.stringify(ocPlan()).replaceAll(`"${ocPlan().calculatedPlan.segments[0].gasName}"`, '"CCR 1.30 / Air"')) as ReturnType<typeof ocPlan>;
    expect(savedPlanIssues(JSON.parse(JSON.stringify(value(older().plans.create(draft)))))).toEqual([]);
  });
});
