import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { barGauge, fraction, liters } from "../domain/units";
import { savedPlanIssues } from "./planShape";
import { MOVED_KEY, PREFERENCES_KEY, RecordsLost, openLibrary, type Library, type LibraryEvent } from "./library";
import { SAVED_PLANS_KEY, SavedPlansStore } from "./savedPlans";
import { TANK_BANK_KEY, TankBankStore } from "./tankBank";
import { MemoryStorage, cavePlan, ccrPlan, ocPlan, tank } from "./testing/fixtures";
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
    expect(library.notices).toEqual([]);
    value(library.tankBank.edit(record.id, { waterVolumeL: liters(24), currentPressureBar: barGauge(100) }));
    await library.settled();
    library.close();
    value(tanks.edit(record.id, { currentPressureBar: barGauge(220) }));
    for (let again = 0; again < 2; again += 1) {
      now += 1000;
      library = await open();
      expect(value(library.tankBank.get(record.id))).toMatchObject({ waterVolumeL: 24, currentPressureBar: 100 });
      // Once is enough.
      expect(library.notices).toEqual(again === 0 ? [expect.stringContaining("“Back gas”")] : []);
      library.close();
    }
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
  it("show a change at once and keep it", async () => {
    let library = await open();
    const events = heard(library);
    const made = value(library.tankBank.create(tank()));
    const plan = value(library.savedPlans.create(ocPlan()));
    expect(value(library.tankBank.list())).toHaveLength(1);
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
    const editor = tank();
    value(library.tankBank.edit(made.id, { waterVolumeL: liters(24), currentPressureBar: barGauge(80) }));
    value(library.tankBank.edit(made.id, { ...editor, name: "Left twin" }, editor));
    expect(value(library.tankBank.get(made.id))).toMatchObject({ name: "Left twin", waterVolumeL: 24, currentPressureBar: 80 });
    // Gas, pressure, and size are one group: what is set of it comes whole from the editor.
    value(library.tankBank.edit(made.id, { ...editor, gas: { ...editor.gas, oxygen: fraction(0.32) } }, editor));
    expect(value(library.tankBank.get(made.id))).toMatchObject({ name: "Left twin", waterVolumeL: 12, currentPressureBar: 200, gas: { oxygen: 0.32 } });
  });

  it("say that a change was not saved, and show what is stored", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    await library.settled();
    const events = heard(library);
    library.database!.write = () => Promise.reject(Object.assign(new Error("full"), { name: "QuotaExceededError" }));
    value(library.tankBank.edit(made.id, { name: "Lost" }));
    expect(value(library.tankBank.get(made.id))?.name).toBe("Lost");
    expect(await library.tankBank.stored()).toBe(false);
    expect(events).toEqual([{ kind: "failed", message: "Your last change was not saved. This device has no room left for the app's data." }]);
    expect(value(library.tankBank.get(made.id))?.name).toBe("Back gas");
  });

  it("show the last that was stored, and take no more, when the browser stops answering", async () => {
    const library = await open();
    const made = value(library.tankBank.create(tank()));
    expect(await library.tankBank.stored()).toBe(true);
    library.database!.write = () => Promise.reject(new Error("gone"));
    library.database!.rows = () => Promise.reject(new Error("gone"));
    value(library.tankBank.edit(made.id, { name: "Lost" }));
    value(library.savedPlans.create(ocPlan()));
    await library.settled();
    expect(value(library.tankBank.list())).toMatchObject([{ name: "Back gas" }]);
    expect(value(library.savedPlans.list())).toEqual([]);
    expect(library.tankBank.edit(made.id, { name: "Again" })).toMatchObject({ ok: false, error: { code: "STORAGE_UNAVAILABLE" } });
    expect(() => library.savePreferences(library.preferences(), library.preferences())).toThrow("Reload");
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
    if (record.caveInputSnapshot === undefined) return;
    expect(without((copy) => { delete copy.caveInputSnapshot.route[0].accessibleCylinderIds; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveInputSnapshot.reserve = { kind: "custom" }; })).toEqual(["caveInputSnapshot"]);
    expect(without((copy) => { copy.caveResultSnapshot.exitTimeline = [{}]; })).toEqual(["caveResultSnapshot"]);
  });
});
