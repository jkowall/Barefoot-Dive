/** Two and more devices that sync through the real Worker. */
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { barGauge, liters } from "../src/domain/units";
import { formatHlc, parseHlc } from "../src/storage/hlc";
import { DATABASE_NAME } from "../src/storage/database";
import type { LibraryEvent } from "../src/storage/library";
import { SavedPlansStore } from "../src/storage/savedPlans";
import { TankBankStore } from "../src/storage/tankBank";
import { MemoryStorage, cavePlan, ccrPlan, ocPlan, seeded, tank } from "../src/storage/testing/fixtures";
import { ACCOUNT_HEADER, MAX_CHANGES_PER_PUSH } from "../src/sync/transport";
import { World, offline, settle, value, type Device } from "./testing/devices";

let world: World;
let phone: Device;
let tablet: Device;
beforeEach(async () => {
  world = new World();
  phone = await world.device();
  tablet = await world.device();
});

describe("two devices", () => {
  it("end with the same cylinders, plans, and units, and then send nothing again", async () => {
    value(phone.library.tankBank.create(tank("Phone's")));
    for (const draft of [ocPlan(), ccrPlan(), cavePlan()]) value(phone.library.savedPlans.create(draft));
    phone.library.savePreferences(phone.library.preferences(), { ...phone.library.preferences(), pressure: "bar" });
    world.now += 5;
    value(tablet.library.tankBank.create(tank("Tablet's")));
    tablet.library.savePreferences(tablet.library.preferences(), { ...tablet.library.preferences(), depth: "metric" });
    await settle(phone, tablet);
    expect(phone.shown()).toEqual(tablet.shown());
    expect(phone.shown()).toMatchObject({ cylinders: [{ name: "Phone's" }, { name: "Tablet's" }], units: { depth: "metric", pressure: "bar", cylinderCapacity: "imperial" } });
    expect(phone.shown().plans).toHaveLength(3);
    const before = phone.sent.length + tablet.sent.length;
    await settle(phone, tablet);
    expect(phone.sent.length + tablet.sent.length).toBe(before);
  });

  it("keep both edits of one cylinder, and of the gas and its pressure the later one whole", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.now += 5;
    value(phone.library.tankBank.edit(id, { name: "Left" }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(100) }));
    await phone.library.settled();
    world.now += 5;
    const nitrox = { ...tank().gas, name: "EAN32", oxygen: 0.32 } as ReturnType<typeof tank>["gas"];
    value(tablet.library.tankBank.edit(id, { gas: nitrox, currentPressureBar: barGauge(180) }));
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))).toMatchObject({ name: "Left", gas: { oxygen: 0.32 }, currentPressureBar: 180 });
  });

  it("delete everywhere, also against an edit made while offline", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const plan = value(phone.library.savedPlans.create(ocPlan()));
    await settle(phone, tablet);
    value(phone.library.tankBank.delete(id));
    value(phone.library.savedPlans.delete(plan.id));
    world.now += 60_000;
    value(tablet.library.tankBank.edit(id, { name: "Edited later" }));
    value(tablet.library.savedPlans.rename(plan.id, "Renamed later"));
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(device.shown()).toMatchObject({ cylinders: [], plans: [] });
    // Nothing of a deleted record is left at the server but that it was deleted.
    expect(world.rows().filter((row) => row.deleted === 0 && row.record_id !== "settings")).toEqual([]);
  });

  it("rename and archive a plan without sending it again", async () => {
    const plan = value(phone.library.savedPlans.create(ccrPlan()));
    await settle(phone, tablet);
    const from = phone.sent.length;
    world.now += 5;
    value(phone.library.savedPlans.rename(plan.id, "New name"));
    value(tablet.library.savedPlans.archive(plan.id));
    await settle(phone, tablet);
    expect(phone.sent.slice(from).map((change) => change.kind)).toEqual(["savedPlanState"]);
    for (const device of [phone, tablet]) expect(value(device.library.savedPlans.get(plan.id))).toMatchObject({ title: "New name", archived: true });
  });

  it("never put one device's size with the other's pressure", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.now += 5;
    value(phone.library.tankBank.edit(id, { waterVolumeL: liters(24), currentPressureBar: barGauge(100) }));
    await phone.library.settled();
    world.now += 5;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(220) }));
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))).toMatchObject({ waterVolumeL: 12, currentPressureBar: 220 });
  });

  it("send nothing while a clock is ahead, and everything, in its order, once it is right", async () => {
    const shared = value(tablet.library.tankBank.create(tank("Shared")));
    await settle(phone, tablet);
    phone.skew = 3_600_000;
    const { id } = value(phone.library.tankBank.create(tank("Ahead")));
    value(phone.library.tankBank.edit(id, { name: "Ahead, renamed" }));
    value(phone.library.tankBank.edit(shared.id, { name: "Named ahead" }));
    const plan = value(phone.library.savedPlans.create(ocPlan()));
    value(phone.library.savedPlans.delete(plan.id));
    expect(await phone.sync()).toBe("clock");
    expect(world.rows()).toHaveLength(1);
    expect((await phone.library.database!.overview()).waiting).toBeGreaterThan(0);
    phone.skew = 0;
    world.now += 5;
    await settle(phone, tablet);
    expect(tablet.shown().cylinders.map((one) => one.name).sort()).toEqual(["Ahead, renamed", "Named ahead"]);
    // What the other device changes next is the later change.
    world.now += 5;
    value(tablet.library.tankBank.edit(id, { name: "Corrected" }));
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))?.name).toBe("Corrected");
  });

  it("keep aside a change dated more than a day ahead until its time", async () => {
    await tablet.sync();
    const { id } = value(phone.library.tankBank.create(tank("Future")));
    await phone.sync();
    // The server takes no such change now. One could be there from before it asked.
    const [{ body }] = world.rows();
    const ahead = formatHlc(world.now + 3 * 86_400_000, 0, "other");
    world.db.raw.prepare("UPDATE planner_versions SET hlc = ?, body = ? WHERE record_id = ?").run(ahead, body!.replace(/"s":"[^"]+"/g, `"s":"${ahead}"`), id);
    await tablet.sync();
    expect(tablet.shown().cylinders).toEqual([]);
    expect((await tablet.library.database!.overview()).held).toEqual(["ahead"]);
    world.now += 3 * 86_400_000;
    await tablet.sync();
    expect(tablet.shown().cylinders).toHaveLength(1);
    expect((await tablet.library.database!.overview()).held).toEqual([]);
  });

  it("take a deletion whatever its date, also on a clock that is behind", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    tablet.skew = -3 * 86_400_000;
    value(phone.library.tankBank.delete(id));
    await phone.sync();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toEqual([]);
    expect((await tablet.library.database!.overview()).held).toEqual([]);
  });

  it("ask the diver, and use the other device's pressure meanwhile, when one was changed under a clock that was ahead", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.skew = 3 * 86_400_000;
    value(phone.library.tankBank.edit(id, { name: "Named ahead", currentPressureBar: barGauge(190) }));
    expect(await phone.sync()).toBe("clock");
    world.now += 3_600_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await tablet.sync();
    phone.skew = 0;
    await settle(phone, tablet);
    const third = await world.device();
    await third.sync();
    for (const device of [phone, tablet, third]) expect(value(device.library.tankBank.get(id))).toMatchObject({ name: "Named ahead", currentPressureBar: 65 });
    expect(phone.library.asides()).toMatchObject([{ id, name: "Named ahead", here: { currentPressureBar: 190 }, inUse: { currentPressureBar: 65 } }]);
    expect(tablet.library.asides()).toEqual([]);
    const [aside] = phone.library.asides();
    const events: LibraryEvent[] = [];
    phone.library.subscribe((event) => { events.push(event); });
    // Filled again elsewhere since the question was shown: the choice was not about that.
    world.now += 5;
    await phone.library.settleAside({ ...aside, version: "x" }, true);
    expect(events).toMatchObject([{ kind: "failed" }]);
    expect(phone.library.asides()).toHaveLength(1);
    // A change made here, so that a plan does not keep the fill the diver turned down.
    await phone.library.settleAside(aside, true);
    expect(events.slice(1)).toEqual([{ kind: "written", keys: [["cylinder", id]] }]);
    expect(value(phone.library.tankBank.get(id))?.currentPressureBar).toBe(190);
    expect(phone.library.asides()).toEqual([]);
    await settle(phone, tablet);
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(190);
  });

  it("ask the diver also when a refused change would get through by now, with its wrong date", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.skew = 15 * 60_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(190) }));
    expect(await phone.sync()).toBe("clock");
    world.now += 6 * 60_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await tablet.sync();
    // The clock is still wrong, and the change is only nine minutes ahead: it does not go out.
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(phone.library.asides()).toMatchObject([{ here: { currentPressureBar: 190 }, inUse: { currentPressureBar: 65 } }]);
    // What the other device changes under a right clock keeps its date.
    world.now += 5;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
    await settle(tablet, phone);
    expect(value(phone.library.tankBank.get(id))?.currentPressureBar).toBe(60);
  });

  it("note that a change was refused for its date also when the sync was stopped meanwhile", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.skew = 15 * 60_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(190) }));
    let stopped = false;
    phone.network = async (send) => { const answer = await send(); stopped = true; return answer; };
    expect(await phone.sync({ stopped: () => stopped })).toBe("stopped");
    phone.network = (send) => send();
    world.now += 6 * 60_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await tablet.sync();
    phone.skew = 0;
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(phone.library.asides()).toHaveLength(1);
  });

  it.each([["at once", false], ["after a try without the server", true]])("carry a cylinder that was not shown to another account with its latest pressure, %s", async (_name, retried) => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.now += 86_400_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.sync();
    tablet.skew = -36 * 3_600_000;
    const events: LibraryEvent[] = [];
    tablet.library.subscribe((event) => { events.push(event); });
    expect(await tablet.sync()).toBe("done");
    // It was here before. A plan that uses it does not go on with the old pressure.
    expect(events.filter((event) => event.kind === "arrived")).toEqual([{ kind: "arrived", cylinders: new Map(), hidden: new Set([id]) }]);
    tablet.skew = 0;
    if (retried) {
      tablet.network = offline;
      await tablet.sync();
      tablet.network = (send) => send();
    }
    world.account("account-2");
    tablet.accountId = "account-2";
    tablet.cookie = await world.cookie("account-2");
    expect(await tablet.sync({ replace: true })).toBe("done");
    await tablet.sync();
    const fresh = await world.device("account-2");
    await fresh.sync();
    for (const device of [tablet, fresh]) expect(device.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
  });

  // The first page brings the first of these pressures, and the last one is on the next.
  it.each([
    ["right", 0, 65, undefined], ["behind", -36 * 3_600_000, 65, undefined], ["right", 0, 220, 200], ["behind", -36 * 3_600_000, 220, 200],
  ])("ask about a cylinder when the account changes after a cut-off answer, with a clock that is %s", async (_name, skew, came, last) => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.now += 86_400_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(came) }));
    await phone.sync();
    value(phone.library.tankBank.edit(id, last === undefined ? { name: "Renamed" } : { currentPressureBar: barGauge(last) }));
    await phone.sync();
    world.pageBytes = 1;
    tablet.skew = skew;
    let calls = 0;
    tablet.network = (send) => { calls += 1; return calls > 1 ? offline() : send(); };
    expect(await tablet.sync()).toBe("offline");
    expect(calls).toBe(2);
    expect((await tablet.library.database!.overview()).state).toMatchObject({ cutOff: true });
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 200 }]);
    world.pageBytes = undefined;
    tablet.network = (send) => send();
    world.account("account-2");
    tablet.accountId = "account-2";
    tablet.cookie = await world.cookie("account-2");
    expect(await tablet.sync({ replace: true })).toBe("done");
    const fresh = await world.device("account-2");
    await fresh.sync();
    // Neither is certain, so neither is offered or sent.
    for (const device of [tablet, fresh]) expect(device.shown().cylinders).toEqual([]);
    tablet.skew = 0;
    await settle(tablet, fresh);
    for (const device of [tablet, fresh]) expect(device.shown().cylinders).toEqual([]);
    const [aside] = tablet.library.asides();
    expect(aside).toMatchObject({ id, unsure: true, here: { currentPressureBar: came }, inUse: { currentPressureBar: 200 } });
    await tablet.library.settleAside(aside, last === undefined);
    expect(tablet.library.asides()).toEqual([]);
    await settle(tablet, fresh);
    for (const device of [tablet, fresh]) expect(device.shown().cylinders).toMatchObject([{ currentPressureBar: last ?? came }]);
    expect(fresh.shown()).toEqual(tablet.shown());
  });

  /** The tablet moves to the second account after one answer of several from the first. */
  const cutOff = async () => {
    world.pageBytes = 1;
    let calls = 0;
    tablet.network = (send) => { calls += 1; return calls > 1 ? offline() : send(); };
    expect(await tablet.sync()).toBe("offline");
    world.pageBytes = undefined;
    tablet.network = (send) => send();
    world.account("account-2");
    tablet.accountId = "account-2";
    tablet.cookie = await world.cookie("account-2");
    expect(await tablet.sync({ replace: true })).toBe("done");
  };

  it("ask whether a cylinder is right when what came of it says the same, or nothing came of it", async () => {
    const [{ id }, other] = [value(phone.library.tankBank.create(tank())), value(phone.library.tankBank.create(tank("Other")))];
    await settle(phone, tablet);
    // The first page brings the pressure the tablet has, and the later one is on the next.
    for (const pressure of [200, 65]) {
      value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
      if (pressure === 200) value(phone.library.tankBank.edit(id, { minimumPressureBar: barGauge(0) }));
      await phone.sync();
    }
    await cutOff();
    expect(tablet.shown().cylinders).toEqual([]);
    const asides = tablet.library.asides();
    expect(asides.map((aside) => aside.id).sort()).toEqual([id, other.id].sort());
    const untouched = asides.find((aside) => aside.id === other.id)!;
    expect(untouched).toMatchObject({ unsure: true, inUse: { currentPressureBar: 200 } });
    expect(untouched.here).toBeUndefined();
    await tablet.sync();
    expect(tablet.library.asides()).toHaveLength(2);
    for (const aside of asides) await tablet.library.settleAside(aside, false);
    expect(tablet.library.asides()).toEqual([]);
    const fresh = await world.device("account-2");
    await settle(tablet, fresh);
    expect(tablet.shown().cylinders).toHaveLength(2);
    expect(fresh.shown()).toEqual(tablet.shown());
  });

  it("send nothing of a cylinder that waits for the diver, also when its time is put right", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    for (const pressure of [100, 65]) {
      value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
      await phone.sync();
    }
    await cutOff();
    const before = world.rows().length;
    await tablet.library.database!.repairClock("account-2", world.now - 3_600_000);
    await settle(tablet);
    expect(world.rows()).toHaveLength(before);
    expect(tablet.library.asides()).toHaveLength(1);
  });

  it("let no older version take the place of a later one that waits for the diver", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const third = await world.device("account-2");
    for (const pressure of [100, 65]) {
      value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
      await phone.sync();
    }
    await cutOff();
    expect(tablet.library.asides()).toMatchObject([{ here: { currentPressureBar: 100 } }]);
    const record = world.rows().find((row) => row.kind === "cylinder" && row.record_id === id)!;
    const body = JSON.parse(record.body!) as { fields: { fill: { s: string; x: { currentPressureBar: number } } } };
    const send = async (stamp: string, currentPressureBar: number) => {
      const { fill } = body.fields;
      const fields = { fill: { s: stamp, x: { ...fill.x, currentPressureBar } } };
      const push = { deviceId: "thirddevice1", cursor: 0, changes: [{ kind: "cylinder", id, hlc: stamp, deleted: false, body: JSON.stringify({ ...body, fields }) }] };
      expect((await world.send({ headers: { [ACCOUNT_HEADER]: "account-2" }, body: JSON.stringify(push) }, third.cookie)).status).toBe(200);
      expect(await tablet.sync()).toBe("done");
    };
    const at = (ms: number) => formatHlc(ms, 0, "thirddevice1");
    const { ms } = parseHlc(body.fields.fill.s)!;
    await send(at(ms - 1000), 220);
    expect(tablet.library.asides()).toMatchObject([{ here: { currentPressureBar: 100 } }]);
    // The later one is that of here once more. It still has to be asked.
    world.now += 60_000;
    await send(at(world.now), 200);
    expect(tablet.library.asides()).toMatchObject([{ here: { currentPressureBar: 200 }, inUse: { currentPressureBar: 200 } }]);
    expect(tablet.shown().cylinders).toEqual([]);
  });

  it("never show a pressure from in between when an upload of many changes breaks off", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.network = offline;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(220) }));
    // Given out once, so it may have arrived.
    expect(await phone.sync()).toBe("offline");
    for (let count = 0; count < MAX_CHANGES_PER_PUSH + 5; count += 1) value(phone.library.tankBank.create(tank(`Tank ${count}`)));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(150) }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    let calls = 0;
    phone.network = (send) => { calls += 1; return calls > 1 ? offline() : send(); };
    expect(await phone.sync()).toBe("offline");
    expect(calls).toBe(2);
    await tablet.sync();
    // The one from before all of it, as if nothing had been sent.
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(200);
    phone.network = (send) => send();
    await settle(phone, tablet);
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(phone.sent.filter((change) => change.body?.includes('"currentPressureBar":150'))).toEqual([]);
  });

  it("send one version of a cylinder however often an upload of it failed", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.network = offline;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(220) }));
    for (let count = 0; count < 20; count += 1) {
      expect(await phone.sync()).toBe("offline");
      value(phone.library.tankBank.edit(id, { name: `Name ${count}` }));
    }
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    phone.network = (send) => send();
    const before = world.rows().length;
    await settle(phone, tablet);
    expect(world.rows()).toHaveLength(before + 1);
    expect(tablet.shown().cylinders).toMatchObject([{ name: "Name 19", currentPressureBar: 65 }]);
  });

  it("send and plan with a cylinder the diver says is wrong only once they say that it is right", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    for (const pressure of [100, 90]) {
      value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
      await phone.sync();
    }
    await cutOff();
    const [asked] = tablet.library.asides();
    await tablet.library.settleAside(asked, "correct");
    // Another tab that has not heard of it says the opposite.
    await tablet.library.settleAside(asked, false);
    expect(tablet.shown().cylinders).toEqual([]);
    expect(value(tablet.library.tankBank.list({ unchecked: true }))).toMatchObject([{ unchecked: true, currentPressureBar: 200 }]);
    expect(tablet.library.tankBank.duplicate(id).ok).toBe(false);
    expect(tablet.library.asides()).toMatchObject([{ mend: true }]);
    const before = world.rows().length;
    value(tablet.library.tankBank.edit(id, { name: "Renamed" }));
    // A role is stored with the gas, so this changes the values too, but not the pressure.
    const held = value(tablet.library.tankBank.get(id, { unchecked: true }))!;
    value(tablet.library.tankBank.edit(id, { role: "deco", gas: { ...held.gas, role: "deco" } }));
    await tablet.sync();
    expect(world.rows()).toHaveLength(before);
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await tablet.sync();
    expect(world.rows()).toHaveLength(before);
    await tablet.library.settleAside(tablet.library.asides()[0], false);
    const fresh = await world.device("account-2");
    await settle(tablet, fresh);
    expect(tablet.library.asides()).toEqual([]);
    expect(fresh.shown().cylinders).toMatchObject([{ name: "Renamed", currentPressureBar: 65 }]);
  });

  it("send no pressure from an older tab for a cylinder that waits for the diver, but offer it", async () => {
    const storage = new MemoryStorage();
    const tanks = new TankBankStore({ storage });
    const record = value(tanks.create(tank()));
    tablet = await world.device("account-1", storage);
    await tablet.sync();
    await phone.sync();
    for (const pressure of [100, 90]) {
      value(phone.library.tankBank.edit(record.id, { currentPressureBar: barGauge(pressure) }));
      await phone.sync();
    }
    await cutOff();
    const before = world.rows().length;
    value(tanks.edit(record.id, { currentPressureBar: barGauge(150) }));
    await tablet.library.reconcile();
    await tablet.sync();
    expect(world.rows()).toHaveLength(before);
    expect(tablet.library.asides()).toMatchObject([{ here: { currentPressureBar: 150 }, inUse: { currentPressureBar: 200 } }]);
  });

  it("send what waited under a decoder from before, once this one can read it", async () => {
    const factory = new IDBFactory();
    const third = await world.device("account-1", undefined, factory);
    const { id } = value(phone.library.tankBank.create(tank()));
    await phone.sync();
    third.skew = -36 * 3_600_000;
    expect(await third.sync()).toBe("done");
    expect(third.shown().cylinders).toEqual([]);
    third.skew = 0;
    // As a build from before left it: refused by its checks, which only a newer build tries again.
    const set = (decoder: (now: number) => number) => new Promise<void>((resolve, reject) => {
      const opening = factory.open(DATABASE_NAME);
      opening.onerror = () => reject(opening.error!);
      opening.onsuccess = () => {
        const tx = opening.result.transaction("held", "readwrite");
        tx.oncomplete = () => { opening.result.close(); resolve(); };
        const cursor = tx.objectStore("held").openCursor();
        cursor.onsuccess = () => {
          if (!cursor.result) return;
          const held = cursor.result.value as { decoder: number };
          cursor.result.update({ ...held, reason: "invalid", decoder: decoder(held.decoder) });
          cursor.result.continue();
        };
      };
    });
    await set((now) => now);
    await third.sync();
    expect(third.shown().cylinders).toEqual([]);
    await set((now) => now - 1);
    await third.sync();
    expect(third.shown().cylinders).toMatchObject([{ id, currentPressureBar: 200 }]);
  });

  it("show in every tab a cylinder that was taken away and came back", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await tablet.sync();
    const other = await phone.tab();
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    value(other.tankBank.delete(id));
    await other.settled();
    phone.accountId = "account-1";
    const database = phone.library.database!;
    // Only the server's word on who is signed in ends the wait.
    expect(await database.beginAccount("account-1", false)).toBe("ask-again");
    expect(await database.beginAccount("account-1", false, (await database.overview()).state!.elsewhere)).toBe("continued");
    await database.keepDeleted("account-1", (await database.overview()).unclaimedDeletions);
    expect(await phone.sync()).toBe("done");
    expect(phone.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
    other.close();
  });

  it("show what a tab stored that was closed before it could tell the others", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.sync();
    const { arrived } = tablet.library;
    Object.assign(tablet.library, { arrived: async () => undefined });
    expect(await tablet.sync()).toBe("done");
    Object.assign(tablet.library, { arrived });
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 200 }]);
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
  });

  it("offer no cylinder while a later version of it cannot be used", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await phone.sync();
    world.now += 86_400_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.sync();
    tablet.skew = -36 * 3_600_000;
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toEqual([]);
    expect(await tablet.library.database!.overview()).toMatchObject({ held: ["ahead"], arriving: false });
    expect(tablet.library.partial()).toBe(0);
    // Nor on a device that already had it.
    const third = await world.device();
    third.network = (send) => send();
    await third.sync();
    expect(third.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
    // The date is right again, and the server out of reach: still not the old one.
    tablet.skew = 0;
    tablet.network = offline;
    await tablet.sync();
    expect(tablet.shown().cylinders).toEqual([]);
    tablet.network = (send) => send();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
  });

  it("do not call a sync done when the screens could not read what it brought", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.sync();
    const read = tablet.library.database!.read.bind(tablet.library.database!);
    tablet.library.database!.read = () => Promise.reject(new Error("gone"));
    expect(await tablet.sync()).toBe("storage");
    expect(tablet.library.tankBank.list().ok).toBe(false);
    tablet.library.database!.read = read;
    expect(await tablet.sync()).toBe("storage");
    tablet.library.close();
    await tablet.open();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
  });

  it("do not ask about a fill the change under the wrong clock was made to", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.skew = 3 * 86_400_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(190) }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(180) }));
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
    world.now += 5;
    await settle(phone, tablet);
    expect(phone.library.asides()).toEqual([]);
    for (const device of [phone, tablet]) expect(value(device.library.tankBank.get(id))?.currentPressureBar).toBe(180);
  });

  it("show no pressure that was kept aside for its date while a later one may be on its way", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await phone.sync();
    world.now += 5;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.sync();
    world.pageBytes = 1;
    tablet.skew = -3 * 86_400_000;
    let calls = 0;
    tablet.network = (send) => ((calls += 1) === 2 ? offline() : send());
    expect(await tablet.sync()).toBe("offline");
    expect((await tablet.library.database!.overview()).held).toEqual(["ahead"]);
    tablet.skew = 0;
    tablet.network = offline;
    expect(await tablet.sync()).toBe("offline");
    expect(tablet.shown().cylinders).toEqual([]);
    expect(await tablet.library.database!.overview()).toMatchObject({ held: [], arriving: true });
    tablet.network = (send) => send();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 65 }]);
  });

  it("show a saved plan only with its title and whether it is archived, and after any interruption", async () => {
    const plan = value(phone.library.savedPlans.create(ocPlan()));
    value(phone.library.savedPlans.archive(plan.id));
    await phone.sync();
    world.pageBytes = 1;
    const device = await world.device();
    let calls = 0;
    device.network = (send) => ((calls += 1) === 2 ? offline() : send());
    expect(await device.sync()).toBe("offline");
    expect(device.shown().plans).toEqual([]);
    expect((await device.library.database!.overview()).arriving).toBe(true);
    device.network = (send) => send();
    expect(await device.sync()).toBe("done");
    expect(value(device.library.savedPlans.list())).toMatchObject([{ title: plan.title, archived: true }]);
    // Stopped between the plan being put aside and the page being done.
    let asked = 0;
    expect(await tablet.sync({ stopped: () => (asked += 1) > 4 })).toBe("stopped");
    expect(tablet.shown().plans).toEqual([]);
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().plans).toHaveLength(1);
  });

  it("count a record of which a part never came", async () => {
    const plan = value(phone.library.savedPlans.create(ocPlan()));
    await phone.sync();
    world.db.raw.prepare("DELETE FROM planner_versions WHERE record_id = ? AND kind = 'savedPlanState'").run(plan.id);
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().plans).toEqual([]);
    expect(tablet.library.partial()).toBe(1);
    expect(phone.library.partial()).toBe(0);
    world.db.raw.prepare("UPDATE planner_versions SET kind = 'savedPlanState', body = ? WHERE record_id = ?").run(JSON.stringify({ v: 1, fields: { title: { s: formatHlc(world.now, 0, "other"), x: "Alone" } } }), plan.id);
    const third = await world.device();
    await third.sync();
    expect(third.library.partial()).toBe(1);
  });

  it("delete nothing further than the diver was told", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    // Another tab, where the question was on screen since before the first sync.
    phone.library.tellsOfSync(false);
    value(phone.library.tankBank.delete(id));
    expect(await phone.library.tankBank.stored()).toBe(false);
    expect(phone.shown().cylinders).toHaveLength(1);
    await settle(phone, tablet);
    expect(tablet.shown().cylinders).toHaveLength(1);
  });

  it("show no older pressure while the rest of a long answer is on its way", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    for (const pressure of [150, 100, 50]) {
      await phone.sync();
      world.now += 5;
      value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
    }
    await phone.sync();
    world.pageBytes = 1;
    let calls = 0;
    tablet.network = (send) => ((calls += 1) === 3 ? offline() : send());
    expect(await tablet.sync()).toBe("offline");
    expect(tablet.shown().cylinders).toEqual([]);
    expect(await tablet.library.database!.overview()).toMatchObject({ arriving: true, held: [] });
    tablet.network = (send) => send();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ currentPressureBar: 50 }]);
    expect((await tablet.library.database!.overview()).arriving).toBe(false);
  });
});

describe("a first sync", () => {
  /** A device with what the version before this one stored. */
  async function upgraded(name: string): Promise<Device> {
    const storage = new MemoryStorage();
    let next = 0;
    const options = { storage, idGenerator: (kind: "cylinder" | "plan") => `${kind}-${name}-${(next += 1)}` };
    value(new TankBankStore(options).create(tank(name)));
    value(new SavedPlansStore(options).create(ocPlan(name)));
    return world.device("account-1", storage);
  }

  it("brings together what two devices had before, and sends nothing until it starts", async () => {
    const [one, two] = [await upgraded("one"), await upgraded("two")];
    expect(world.rows()).toEqual([]);
    expect((await one.library.database!.overview()).waiting).toBe(0);
    await settle(one, two);
    expect(one.shown()).toEqual(two.shown());
    expect(one.shown().plans).toHaveLength(2);
  });

  it("lets a unit chosen since win over one from before the update", async () => {
    const storage = new MemoryStorage();
    storage.setItem("barefoot-dive:preferences", JSON.stringify({ depth: "metric", pressure: "bar", cylinderCapacity: "imperial" }));
    const old = await world.device("account-1", storage);
    phone.library.savePreferences({ depth: "metric", pressure: "bar", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "psi", cylinderCapacity: "imperial" });
    await settle(phone, old);
    expect(old.shown().units).toEqual({ depth: "metric", pressure: "psi", cylinderCapacity: "imperial" });
    expect(phone.shown().units).toEqual(old.shown().units);
  });

  it("sends more than one push holds", async () => {
    for (let count = 0; count < MAX_CHANGES_PER_PUSH + 5; count += 1) value(phone.library.tankBank.create(tank(`Tank ${count}`)));
    await settle(phone, tablet);
    expect(tablet.shown().cylinders).toHaveLength(MAX_CHANGES_PER_PUSH + 5);
  });
});

describe("a network that fails", () => {
  it.each([1, 2, 3])("at call %i, before or after the server stored it, loses and doubles nothing", async (failing) => {
    for (const lostAnswer of [false, true]) {
      value(phone.library.tankBank.create(tank(`Lost ${String(lostAnswer)}`)));
      value(phone.library.savedPlans.create(ocPlan()));
      world.pageBytes = 1;
      let calls = 0;
      phone.network = async (send) => {
        calls += 1;
        if (calls !== failing) return send();
        if (lostAnswer) await send();
        return offline();
      };
      expect(["done", "offline"]).toContain(await phone.sync());
      phone.network = (send) => send();
    }
    await settle(phone, tablet);
    expect(phone.shown()).toEqual(tablet.shown());
    expect(phone.shown().cylinders).toHaveLength(2);
    expect(world.rows()).toHaveLength(6);
  });

  it("keeps a change made while an answer was on its way", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    phone.network = async (send) => {
      const answer = await send();
      phone.network = (next) => next();
      value(phone.library.tankBank.edit(id, { name: "Meanwhile" }));
      await phone.library.settled();
      return answer;
    };
    await settle(phone, tablet);
    expect(tablet.shown().cylinders).toMatchObject([{ name: "Meanwhile" }]);
  });

  it("works without the server and catches up", async () => {
    phone.network = offline;
    value(phone.library.tankBank.create(tank("At the lake")));
    expect(await phone.sync()).toBe("offline");
    expect(phone.shown().cylinders).toHaveLength(1);
    expect((await phone.library.database!.overview()).waiting).toBe(1);
    phone.network = (send) => send();
    await settle(phone, tablet);
    expect(tablet.shown().cylinders).toHaveLength(1);
  });
});

describe("accounts", () => {
  it("never mix without the diver's word, and mix with it", async () => {
    value(phone.library.tankBank.create(tank("Mine")));
    await phone.sync();
    world.account("account-2");
    phone.accountId = "account-2";
    phone.cookie = await world.cookie("account-2");
    expect(await phone.sync()).toBe("other-account");
    const theirs = await world.device("account-2");
    await theirs.sync();
    expect(theirs.shown().cylinders).toEqual([]);
    expect(await phone.sync({ replace: true })).toBe("done");
    await theirs.sync();
    expect(theirs.shown().cylinders).toHaveLength(1);
  });

  it("wait for the diver with what was changed while another one was signed in", async () => {
    const { id } = value(phone.library.tankBank.create(tank("Mine")));
    await phone.sync();
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    value(phone.library.tankBank.edit(id, { name: "Changed meanwhile" }));
    value(phone.library.tankBank.create(tank("Made meanwhile")));
    phone.accountId = "account-1";
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(90) }));
    expect(await phone.sync()).toBe("done");
    // Changed after the return too, but on top of a change that waits.
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(80) }));
    value(phone.library.tankBank.create(tank("Made after")));
    expect(await phone.sync()).toBe("done");
    expect(await phone.library.database!.overview()).toMatchObject({ unclaimed: 2, waiting: 0 });
    await tablet.sync();
    expect(tablet.shown().cylinders.map((one) => one.name).sort()).toEqual(["Made after", "Mine"]);
    await phone.library.database!.claim("account-1", (await phone.library.database!.overview()).unclaimedChanges);
    await settle(phone, tablet);
    expect(tablet.shown()).toEqual(phone.shown());
    expect((await phone.library.database!.overview()).unclaimed).toBe(0);
  });

  it("hold back also what was changed before anybody noticed that another one was signed in", async () => {
    await phone.sync();
    value(phone.library.tankBank.create(tank("In between")));
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    expect(world.rows()).toEqual([]);
    expect(await phone.library.database!.overview()).toMatchObject({ unclaimed: 1, waiting: 0 });
  });

  it("delete what was deleted under another one only when asked to in so many words, or take it back", async () => {
    const [kept, gone] = [value(phone.library.tankBank.create(tank("Kept"))), value(phone.library.tankBank.create(tank("Gone")))];
    await settle(phone, tablet);
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    value(phone.library.tankBank.delete(kept.id));
    value(phone.library.tankBank.create(tank("Made")));
    phone.accountId = "account-1";
    await settle(phone, tablet);
    const { claim, keepDeleted, overview } = phone.library.database!;
    const database = phone.library.database!;
    expect(await overview.call(database)).toMatchObject({ unclaimed: 1, unclaimedDeletions: [{ name: "Kept" }] });
    // Adding what was made and changed deletes nothing.
    await claim.call(database, "account-1", (await overview.call(database)).unclaimedChanges);
    await settle(phone, tablet);
    expect(tablet.shown().cylinders.map((one) => one.name).sort()).toEqual(["Gone", "Kept", "Made"]);
    await keepDeleted.call(database, "account-1", (await overview.call(database)).unclaimedDeletions);
    await settle(phone, tablet);
    expect(phone.shown()).toEqual(tablet.shown());
    expect(phone.shown().cylinders).toHaveLength(3);
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    value(phone.library.tankBank.delete(gone.id));
    phone.accountId = "account-1";
    await settle(phone, tablet);
    const { unclaimedDeletions } = await overview.call(database);
    // Deleted in another tab while the question about the first was on screen.
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    value(phone.library.tankBank.delete(kept.id));
    phone.accountId = "account-1";
    await settle(phone, tablet);
    await claim.call(database, "account-1", unclaimedDeletions);
    await settle(phone, tablet);
    expect(await overview.call(database)).toMatchObject({ unclaimedDeletions: [{ name: "Kept" }] });
    expect(tablet.shown().cylinders.map((one) => one.name).sort()).toEqual(["Kept", "Made"]);
  });

  it("offer to bring back only what the server can have", async () => {
    await phone.sync();
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    const { id } = value(phone.library.tankBank.create(tank("Made and deleted")));
    const plan = value(phone.library.savedPlans.create(ocPlan()));
    value(phone.library.tankBank.delete(id));
    value(phone.library.savedPlans.delete(plan.id));
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    expect(await phone.library.database!.overview()).toMatchObject({ unclaimed: 0, unclaimedDeletions: [], waiting: 0 });
    expect(world.rows()).toEqual([]);
  });

  it("change nothing here once the diver signed out in another tab", async () => {
    value(tablet.library.tankBank.create(tank("Theirs")));
    await tablet.sync();
    phone.network = async (send) => {
      const answer = await send();
      await phone.library.database!.endSession();
      return answer;
    };
    expect(await phone.sync()).toBe("stopped");
    expect(phone.shown().cylinders).toEqual([]);
    phone.network = (send) => send();
    expect(await phone.sync()).toBe("done");
    expect(phone.shown().cylinders).toHaveLength(1);
  });

  it("are not told of what was deleted for the one before", async () => {
    const { id } = value(phone.library.tankBank.create(tank("Both")));
    await settle(phone, tablet);
    value(phone.library.tankBank.delete(id));
    await phone.library.settled();
    world.account("account-2");
    // The other account has the record too.
    tablet.accountId = "account-2";
    tablet.cookie = await world.cookie("account-2");
    expect(await tablet.sync({ replace: true })).toBe("done");
    phone.accountId = "account-2";
    phone.cookie = tablet.cookie;
    expect(await phone.sync({ replace: true })).toBe("done");
    await settle(phone, tablet);
    for (const device of [phone, tablet]) expect(device.shown().cylinders).toHaveLength(1);
  });

  it("change nothing here once the diver signed out, though an answer still comes", async () => {
    value(tablet.library.tankBank.create(tank("Theirs")));
    await tablet.sync();
    let stopped = false;
    phone.network = async (send) => {
      const answer = await send();
      stopped = true;
      return answer;
    };
    expect(await phone.sync({ stopped: () => stopped })).toBe("stopped");
    expect(phone.shown().cylinders).toEqual([]);
  });

  it("change nothing here, and note no time, when the diver signs out while an answer is stored", async () => {
    value(tablet.library.tankBank.create(tank("Theirs")));
    await tablet.sync();
    let stopped = false;
    const database = phone.library.database! as unknown as { publish: (tx: IDBTransaction) => Promise<unknown> };
    const publish = database.publish.bind(database);
    database.publish = (tx) => { stopped = true; return publish(tx); };
    expect(await phone.sync({ stopped: () => stopped })).toBe("stopped");
    expect(phone.shown().cylinders).toEqual([]);
    // Signed out in another tab: what is stored by then stays, and the sync is not called finished.
    stopped = false;
    database.publish = (tx) => { void phone.library.database!.endSession(); return publish(tx); };
    expect(await phone.sync()).toBe("stopped");
    expect((await phone.library.database!.overview()).state?.syncedAt).toBeUndefined();
  });

  it("stop when the browser signed in to another one meanwhile", async () => {
    await phone.sync();
    value(phone.library.tankBank.create(tank("Mine")));
    world.account("account-2");
    phone.cookie = await world.cookie("account-2");
    expect(await phone.sync()).toBe("account-changed");
    expect(world.rows()).toEqual([]);
  });

  it("leave the records on the device when the account is deleted", async () => {
    value(phone.library.tankBank.create(tank()));
    await phone.sync();
    world.db.raw.prepare("DELETE FROM users WHERE id = ?").run("account-1");
    expect(world.rows()).toEqual([]);
    expect(await phone.sync()).toBe("signed-out");
    expect(phone.shown().cylinders).toHaveLength(1);
  });
});

describe("what a device does not take or send", () => {
  it("keeps aside what it cannot read and goes on", async () => {
    await tablet.sync();
    const insert = world.db.raw.prepare("INSERT INTO planner_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at) VALUES ('account-1', ?, ?, ?, 'other', 0, ?, 1)");
    insert.run("cylinder", "a", "0000000000005-0000-other", JSON.stringify({ v: 2, fields: {} }));
    insert.run("cylinder", "b", "0000000000006-0000-other", JSON.stringify({ v: 1, fields: { fill: { s: "0000000000006-0000-other", x: { currentPressureBar: 5 } } } }));
    insert.run("savedPlan", "c", "0000000000007-0000-other", "not packed");
    insert.run("logbook", "d", "0000000000008-0000-other", "{}");
    value(phone.library.tankBank.create(tank("Good")));
    await phone.sync();
    expect(await tablet.sync()).toBe("done");
    expect(tablet.shown().cylinders).toMatchObject([{ name: "Good" }]);
    expect([...(await tablet.library.database!.overview()).held].sort()).toEqual(["invalid", "invalid", "newer", "unknown-kind"]);
  });

  it("leaves a plan that is too large on the device, says so, and sends the rest", async () => {
    const random = seeded(3);
    const draft = ocPlan();
    // Text that does not compress, so that the packed plan passes the limit.
    const noise = Array.from({ length: 1_200_000 }, () => String.fromCharCode(33 + random(90))).join("");
    value(phone.library.savedPlans.create({ ...draft, warnings: [{ code: "NOISE", message: noise, severity: "info" }] as unknown as typeof draft.warnings }));
    value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const { refused, waiting } = await phone.library.database!.overview();
    // Its title goes nowhere without it, and is not one more thing to tell.
    expect(world.rows().map((row) => row.kind)).toEqual(["cylinder"]);
    expect(refused).toMatchObject([{ kind: "savedPlan", reason: "too-large" }]);
    expect(waiting).toBe(0);
    expect(tablet.shown()).toMatchObject({ plans: [], cylinders: [{ name: "Back gas" }] });
  });

  it("sorts itself out when a browser profile was copied, so that two devices share an id", async () => {
    const original = new IDBFactory();
    const storage = new MemoryStorage();
    const [one, copy] = [await world.device("account-1", storage, original), await world.device("account-1", storage, original)];
    const { id } = value(one.library.tankBank.create(tank()));
    await settle(one);
    // The same stamp of the same device with two contents: what a copy that goes on by itself makes.
    vi.spyOn(copy.library.database!, "nextBatch").mockImplementationOnce(async (accountId) => {
      vi.restoreAllMocks();
      const batch = (await copy.library.database!.nextBatch(accountId))!;
      return { ...batch, changes: [{ ...one.sent[0], body: one.sent[0].body!.replace("Back gas", "Other") }] };
    });
    expect(await copy.sync()).toBe("done");
    expect(id).toBeTruthy();
  });
});

it("ends the same on three devices after any mix of changes and syncs", async () => {
  const random = seeded(11);
  for (let round = 0; round < 12; round += 1) {
    world = new World();
    const devices = [await world.device(), await world.device(), await world.device()];
    devices[1].skew = -5000;
    devices[2].skew = 9000;
    for (let step = 0; step < 24; step += 1) {
      world.now += random(3);
      const device = devices[random(3)];
      const { tankBank, savedPlans } = device.library;
      const cylinders = value(tankBank.list());
      const plans = value(savedPlans.list());
      const cylinder = cylinders[random(cylinders.length)]?.id;
      const plan = plans[random(plans.length)]?.id;
      const actions = [
        () => tankBank.create(tank(`New ${step}`)),
        () => cylinder && tankBank.edit(cylinder, { name: `Name ${step}` }),
        () => cylinder && tankBank.edit(cylinder, { currentPressureBar: barGauge(35 + random(195)) }),
        () => cylinder && tankBank.archive(cylinder),
        () => cylinder && random(3) === 0 && tankBank.delete(cylinder),
        () => plans.length < 2 && savedPlans.create(ocPlan(`Plan ${step}`)),
        () => plan && savedPlans.rename(plan, `Title ${step}`),
        () => plan && random(3) === 0 && savedPlans.delete(plan),
        () => device.library.savePreferences(device.library.preferences(), { ...device.library.preferences(), depth: random(2) === 0 ? "metric" : "imperial" }),
        () => device.sync(),
        () => device.sync(),
      ];
      await actions[random(actions.length)]();
    }
    await settle(...devices);
    expect(devices[1].shown()).toEqual(devices[0].shown());
    expect(devices[2].shown()).toEqual(devices[0].shown());
  }
}, 30_000);

describe("a full account", () => {
  it("still gets pressures and what others send, says that it is full, and takes the plans once a deletion made room", async () => {
    const first = value(phone.library.savedPlans.create(ocPlan("First")));
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.accountBytes = 5_000;
    const second = value(phone.library.savedPlans.create(ocPlan("Second")));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    value(tablet.library.tankBank.create(tank("From the tablet")));
    expect(await tablet.sync()).toBe("done");
    expect(await phone.sync()).toBe("full");
    expect(phone.shown().cylinders.map((one) => one.name)).toContain("From the tablet");
    expect((await phone.library.database!.overview()).waiting).toBeGreaterThan(0);
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    // Neither the plan nor its title alone.
    expect(world.rows().some((row) => row.record_id === second.id)).toBe(false);

    world.accountBytes = held() + 2_000;
    value(phone.library.savedPlans.delete(first.id));
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect(tablet.shown().plans.map((plan) => plan.id)).toEqual([second.id]);
  });

  it("with no room at all still takes deletions, and the rest waits", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.accountBytes = -5_000_000;
    // More than the deletion gives back.
    for (const name of ["Waits", "Waits too"]) value(phone.library.tankBank.create(tank(name)));
    expect(await phone.sync()).toBe("full");
    value(phone.library.tankBank.delete(id));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(tablet.shown().cylinders).toEqual([]);
    world.accountBytes = undefined;
    expect(await phone.sync()).toBe("done");
  });
  it("sends a pressure before anything else that would take its room", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.library.savePreferences({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "bar", cylinderCapacity: "metric" });
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    // Room for either, and not for both.
    world.accountBytes = held() + 900 - 5_000_000;
    expect(await phone.sync()).toBe("full");
    expect((await phone.library.database!.overview()).waitingKinds).toEqual(["settings"]);
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
  });

  it("takes a deletion together with those of cylinders it had refused", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.accountBytes = -5_000_000;
    const refused = ["One", "Two"].map((name) => value(phone.library.tankBank.create(tank(name))));
    expect(await phone.sync()).toBe("full");
    for (const one of [id, ...refused.map((record) => record.id)]) value(phone.library.tankBank.delete(one));
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect(tablet.shown().cylinders).toEqual([]);
  });

  it("sends a cylinder before the settings once a deletion makes room for one of them", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const other = value(phone.library.tankBank.create(tank("Goes")));
    await settle(phone, tablet);
    world.accountBytes = held() - 5_000_000;
    phone.library.savePreferences({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "bar", cylinderCapacity: "metric" });
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    value(phone.library.tankBank.delete(other.id));
    const size = held() / 2;
    world.accountBytes = held() - size + 900 - 5_000_000;
    expect(await phone.sync()).toBe("full");
    expect((await phone.library.database!.overview()).waitingKinds).toEqual(["settings"]);
  });

  it("sends a pressure before the settings also after an answer was lost, and never says that it was not sent", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const renamed = value(phone.library.tankBank.create(tank("Renamed")));
    await settle(phone, tablet);
    world.accountBytes = held() + 1_500 - 4_000_000;
    value(phone.library.tankBank.edit(renamed.id, { name: "Again" }));
    const losing = (lost: string) => async (send: () => Promise<Response>) => {
      const answer = await send();
      return answer.ok && phone.sent.at(-1)?.id === lost ? offline() : answer;
    };
    phone.network = losing(renamed.id);
    expect(await phone.sync()).toBe("offline");
    // Room for the pressure alone.
    world.accountBytes = held() + 900 - 5_000_000;
    phone.library.savePreferences({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "bar", cylinderCapacity: "metric" });
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    phone.network = losing(id);
    expect(await phone.sync()).toBe("offline");
    phone.network = (send) => send();
    expect(await phone.sync()).toBe("full");
    expect((await phone.library.database!.overview()).waitingKinds).toEqual(["settings"]);
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
  });

  it("sends a pressure before an earlier rename", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const other = value(phone.library.tankBank.create(tank("Other")));
    await settle(phone, tablet);
    world.accountBytes = held() + 900 - 5_000_000;
    value(phone.library.tankBank.edit(other.id, { name: "Renamed" }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(value(tablet.library.tankBank.get(other.id))?.name).toBe("Other");
  });

  it("keeps room that only pressures and archiving can use, whatever changes in between", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const other = value(phone.library.tankBank.create(tank("Other")));
    const third = value(phone.library.tankBank.create(tank("Third")));
    await settle(phone, tablet);
    // A pressure that arrives and one more change to that cylinder, before the phone knows it did.
    value(phone.library.tankBank.edit(other.id, { currentPressureBar: barGauge(150) }));
    phone.network = async (send) => { await send(); return offline(); };
    expect(await phone.sync()).toBe("offline");
    world.accountBytes = held() - 4_000_000;
    phone.library.savePreferences({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "bar", cylinderCapacity: "metric" });
    value(phone.library.tankBank.edit(third.id, { name: "Renamed" }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    // And one while the sync runs.
    let more = true;
    phone.network = async (send) => {
      const answer = await send();
      if (more) value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
      more = false;
      return answer;
    };
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(60);
    expect(value(tablet.library.tankBank.get(other.id))?.currentPressureBar).toBe(150);
    expect(value(tablet.library.tankBank.get(third.id))).toMatchObject({ name: "Third", archived: false });
    expect((await phone.library.database!.overview()).waitingKinds.toSorted()).toEqual(["cylinder", "settings"]);

    value(phone.library.tankBank.archive(other.id));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(other.id))?.archived).toBe(true);
    world.accountBytes = undefined;
    expect(await phone.sync()).toBe("done");
  });

  it("gives the last of the room to a pressure rather than to archiving, and archives what fits", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const other = value(phone.library.tankBank.create(tank("Other")));
    await settle(phone, tablet);
    world.accountBytes = held() + 900 - 5_000_000;
    value(phone.library.tankBank.archive(other.id));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(value(tablet.library.tankBank.get(other.id))?.archived).toBe(false);
    // A pressure that does not fit keeps no archiving back.
    world.accountBytes = held() + 700 - 5_000_000;
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(40) }));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(other.id))?.archived).toBe(true);
  });

  /** Another account is met, the diver comes back to the first one with no connection, and says that `change` belongs there. */
  const confirmAfterSwitch = async (change: () => unknown) => {
    const database = phone.library.database!;
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    phone.accountId = "account-1";
    change();
    await phone.library.settled();
    // Not while the device still thinks that another account is signed in.
    const { unclaimedChanges } = await database.overview();
    await database.claim("account-1", unclaimedChanges);
    expect((await database.overview()).waiting).toBe(0);
    phone.network = () => offline();
    expect(await phone.sync()).toBe("offline");
    await database.claim("account-1", unclaimedChanges);
    expect(await database.overview()).toMatchObject({ waiting: 1, unclaimed: 0 });
  };
  const fill = (id: string, pressure: number) => () => value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));

  it("sends no pressure that the diver has replaced since, also over two switches of accounts", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    await confirmAfterSwitch(fill(id, 120));
    await confirmAfterSwitch(fill(id, 60));
    world.accountBytes = held() + 900 - 5_000_000;
    phone.network = (send) => send();
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(60);
  });

  it("adds or discards what another account changed, one record at a time", async () => {
    const mine = value(phone.library.tankBank.create(tank("Mine")));
    const other = value(phone.library.tankBank.create(tank("Other")));
    const plan = value(phone.library.savedPlans.create(ocPlan("Wreck")));
    await settle(phone, tablet);
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    fill(mine.id, 120)();
    fill(other.id, 130)();
    value(phone.library.savedPlans.rename(plan.id, "Theirs"));
    const made = value(phone.library.tankBank.create(tank("Made there")));
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    // Typed in the right account, it waits with the rest of its cylinder.
    fill(mine.id, 60)();
    expect(await phone.sync()).toBe("done");
    const database = phone.library.database!;
    const { unclaimedRecords, session } = await database.overview();
    expect(unclaimedRecords).toMatchObject([{ id: other.id, fill: { currentPressureBar: 130 } }, { id: plan.id, name: "Theirs" }, { id: made.id }, { id: mine.id, fill: { currentPressureBar: 60 } }]);
    const changesOf = (id: string) => unclaimedRecords.find((record) => record.id === id)!.changes;
    await database.claim("account-1", changesOf(mine.id));
    const gone = await Promise.all([other.id, plan.id, made.id].map((id) => database.discard("account-1", changesOf(id), session)));
    const keys = gone.flatMap((one) => one.keys);
    const fills = new Map(gone.flatMap((one) => [...one.fills]));
    expect([...fills].map(([id, { currentPressureBar }]) => [id, currentPressureBar])).toEqual([[other.id, 130], [made.id, 200]]);
    const heard: unknown[] = [];
    phone.library.subscribe((event) => heard.push(event));
    await phone.library.discarded({ keys, fills });
    // No plan goes on with what was discarded, so nothing of it is given out as it was.
    expect(heard).toEqual([{ kind: "arrived", cylinders: new Map(), discarded: fills }]);
    expect(await database.overview()).toMatchObject({ waiting: 1, unclaimed: 0 });
    await settle(phone, tablet);
    expect(phone.shown()).toEqual(tablet.shown());
    expect(tablet.shown().plans.map(({ title }) => title)).toEqual(["Wreck"]);
    expect([mine.id, other.id, made.id].map((id) => value(tablet.library.tankBank.get(id))?.currentPressureBar)).toEqual([60, 200, undefined]);
  });

  it("discards nothing that changed again since the diver was asked, and nothing while another account is signed in or once signed out", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.accountId = "account-2";
    await phone.sync();
    fill(id, 120)();
    await phone.library.settled();
    const database = phone.library.database!;
    const { unclaimedChanges, session } = await database.overview();
    expect(await database.discard("account-1", unclaimedChanges, session)).toMatchObject({ keys: [] });
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    fill(id, 60)();
    await phone.library.settled();
    expect(await database.discard("account-1", unclaimedChanges, session)).toMatchObject({ keys: [] });
    const { unclaimedChanges: asked } = await database.overview();
    await database.endSession();
    expect(await database.discard("account-1", asked, session)).toMatchObject({ keys: [] });
    expect(value(phone.library.tankBank.get(id))?.currentPressureBar).toBe(60);
  });

  it("keeps in a plan what was not discarded, when only the name of its cylinder was", async () => {
    const { id } = value(phone.library.tankBank.create(tank("Twin")));
    await settle(phone, tablet);
    phone.accountId = "account-2";
    await phone.sync();
    value(phone.library.tankBank.edit(id, { name: "Theirs" }));
    await phone.library.settled();
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    const database = phone.library.database!;
    const { unclaimedChanges, session } = await database.overview();
    const what = await database.discard("account-1", unclaimedChanges, session);
    expect(what).toEqual({ keys: [["cylinder", id]], fills: new Map() });
    const heard: unknown[] = [];
    phone.library.subscribe((event) => heard.push(event));
    await phone.library.discarded(what);
    // Given out as it was, so that a plan stays with it and names the cylinder.
    expect(heard).toMatchObject([{ kind: "arrived", cylinders: new Map([[id, expect.objectContaining({ currentPressureBar: 200 })]]) }]);
  });

  it("claims only what the diver was shown", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.accountId = "account-2";
    await phone.sync();
    fill(id, 120)();
    await phone.library.settled();
    const database = phone.library.database!;
    const { unclaimedChanges } = await database.overview();
    fill(id, 60)();
    phone.accountId = "account-1";
    expect(await phone.sync()).toBe("done");
    await database.claim("account-1", unclaimedChanges);
    expect(await database.overview()).toMatchObject({ unclaimed: 1, waiting: 0 });
  });

  it("knows its own pressure again after a lost answer, a switch of accounts and a clock that was ahead", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    fill(id, 200)();
    fill(id, 180)();
    phone.network = async (send) => { await send(); return offline(); };
    expect(await phone.sync()).toBe("offline");
    phone.skew = 3_600_000;
    await confirmAfterSwitch(fill(id, 60));
    phone.network = (send) => send();
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect([phone, tablet].map((device) => value(device.library.tankBank.get(id))?.currentPressureBar)).toEqual([60, 60]);
    expect(phone.library.asides()).toEqual([]);
  });

  it("asks about no pressure that a later one has replaced on both devices, once a clock was ahead", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const elsewhere = async (pressure: number) => {
      world.now += 1_000;
      value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure) }));
      expect(await tablet.sync()).toBe("done");
      world.now += 1_000;
    };
    await elsewhere(180);
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    phone.accountId = "account-1";
    value(phone.library.tankBank.edit(id, { name: "Renamed", currentPressureBar: barGauge(155) }));
    expect(await phone.sync()).toBe("done");
    await elsewhere(100);
    expect(await phone.sync()).toBe("done");
    expect(value(phone.library.tankBank.get(id))).toMatchObject({ name: "Renamed", currentPressureBar: 100 });
    const { unclaimedChanges } = await phone.library.database!.overview();
    await phone.library.database!.claim("account-1", unclaimedChanges);
    phone.skew = 3_600_000;
    fill(id, 60)();
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect([phone, tablet].map((device) => value(device.library.tankBank.get(id))?.currentPressureBar)).toEqual([60, 60]);
    expect(phone.library.asides()).toEqual([]);
  });

  it("asks about no pressure that its own later one replaced, whose answer was lost", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.now += 1_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(180) }));
    expect(await tablet.sync()).toBe("done");
    world.now += 1_000;
    phone.accountId = "account-2";
    expect(await phone.sync()).toBe("other-account");
    phone.accountId = "account-1";
    fill(id, 155)();
    expect(await phone.sync()).toBe("done");
    const { unclaimedChanges } = await phone.library.database!.overview();
    await phone.library.database!.claim("account-1", unclaimedChanges);
    fill(id, 100)();
    phone.network = async (send) => { await send(); return offline(); };
    expect(await phone.sync()).toBe("offline");
    phone.network = (send) => send();
    phone.skew = 3_600_000;
    fill(id, 60)();
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect([phone, tablet].map((device) => value(device.library.tankBank.get(id))?.currentPressureBar)).toEqual([60, 60]);
    expect(phone.library.asides()).toEqual([]);
  });

  const pressures = () => [phone, tablet].map((device) => value(device.library.tankBank.get(value(device.library.tankBank.list())[0].id))?.currentPressureBar);
  /** The phone sets this an hour ahead, and is refused. */
  const ahead = async (id: string, pressure: number) => {
    phone.skew = 3_600_000;
    fill(id, pressure)();
    // Refused, and then it only takes what the server has.
    expect(await phone.sync()).toBe("clock");
    expect(await phone.sync()).toBe("clock");
    phone.skew = 0;
  };

  it("keeps the diver's answer when the other device's clock is a little ahead", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    await ahead(id, 60);
    tablet.skew = 10_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(180) }));
    expect(await tablet.sync()).toBe("done");
    expect(await phone.sync()).toBe("done");
    const [aside] = phone.library.asides();
    expect(aside).toMatchObject({ here: { currentPressureBar: 60 }, inUse: { currentPressureBar: 180 } });
    // Another change to the cylinder is no answer.
    value(phone.library.tankBank.edit(id, { name: "Renamed" }));
    await phone.library.settled();
    expect(phone.library.asides()).toHaveLength(1);
    await phone.library.settleAside(phone.library.asides()[0], true);
    await settle(phone, tablet);
    expect(pressures()).toEqual([60, 60]);
    expect([...phone.library.asides(), ...tablet.library.asides()]).toEqual([]);
  });

  it("ends with one pressure when its own clock was a little ahead before it was far ahead", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.skew = 10_000;
    fill(id, 180)();
    expect(await phone.sync()).toBe("done");
    await ahead(id, 60);
    await settle(phone, tablet);
    expect(pressures()).toEqual([60, 60]);
  });

  it("asks on a device that was offline while another corrected its clock, and tells the first", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    await ahead(id, 180);
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
    await tablet.library.settled();
    world.now += 1_000;
    expect(await phone.sync()).toBe("done");
    expect(await tablet.sync()).toBe("done");
    expect(tablet.library.asides()).toMatchObject([{ here: { currentPressureBar: 60 }, inUse: { currentPressureBar: 180 } }]);
    await tablet.library.settleAside(tablet.library.asides()[0], true);
    await settle(tablet, phone);
    expect(pressures()).toEqual([60, 60]);
    expect([...phone.library.asides(), ...tablet.library.asides()]).toEqual([]);
  });

  it("sends the answer that the values in use are right, so that no earlier one replaces them", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
    expect(await tablet.sync()).toBe("done");
    await ahead(id, 90);
    expect(await phone.sync()).toBe("done");
    world.now += 1_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(180) }));
    await tablet.library.settled();
    world.now += 1_000;
    const [aside] = phone.library.asides();
    expect(aside).toMatchObject({ inUse: { currentPressureBar: 60 } });
    await phone.library.settleAside(aside, false);
    await settle(tablet, phone);
    expect(pressures()).toEqual([60, 60]);
  });

  it("asks before a pressure from a wrong clock goes to another account, when another device had changed it", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    fill(id, 190)();
    await phone.library.settled();
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
    expect(await tablet.sync()).toBe("done");
    await ahead(id, 180);
    world.account("account-2");
    phone.accountId = "account-2";
    phone.cookie = await world.cookie("account-2");
    expect(await phone.sync({ replace: true })).toBe("done");
    expect(phone.library.asides()).toMatchObject([{ unsure: true, inUse: { currentPressureBar: 60 }, here: { currentPressureBar: 180 } }]);
    expect(phone.shown().cylinders).toEqual([]);
  });

  it("asks when a copy of this browser's profile changed the pressure meanwhile, though it has the same id", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const meta = (device: Device) => (device.library.database as unknown as { readonly db: IDBDatabase }).db.transaction("meta", "readwrite").objectStore("meta");
    const clock = await new Promise((resolve) => { const read = meta(phone).get("clock"); read.onsuccess = () => resolve(read.result); });
    await new Promise((resolve) => { meta(tablet).put(clock, "clock").onsuccess = resolve; });
    phone.skew = 3_600_000;
    fill(id, 190)();
    expect(await phone.sync()).toBe("clock");
    world.now += 60_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(60) }));
    expect(await tablet.sync()).toBe("done");
    phone.skew = 0;
    expect(await phone.sync()).toBe("done");
    await tablet.sync();
    expect([phone, tablet].map((device) => value(device.library.tankBank.get(id))?.currentPressureBar)).toEqual([60, 60]);
    expect(phone.library.asides()).toMatchObject([{ here: { currentPressureBar: 190 }, inUse: { currentPressureBar: 60 } }]);
  });

  it("gives no room to a pressure that became outdated between two tries", async () => {
    const [outdated, latest, third] = ["Outdated", "Latest", "Third"].map((name) => value(phone.library.tankBank.create(tank(name))).id);
    await settle(phone, tablet);
    fill(outdated, 155)();
    fill(latest, 65)();
    fill(third, 90)();
    await phone.library.settled();
    world.now += 1_000;
    // Room for two: the tablet takes a part of it before the phone's second try.
    world.accountBytes = held() + 2_000 - 5_000_000;
    phone.network = async (send) => {
      if (phone.sent.length > 3) {
        value(tablet.library.tankBank.edit(outdated, { currentPressureBar: barGauge(150) }));
        expect(await tablet.sync()).toBe("done");
        phone.network = (next) => next();
      }
      return send();
    };
    phone.sent.length = 0;
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect([outdated, latest].map((id) => value(tablet.library.tankBank.get(id))?.currentPressureBar)).toEqual([150, 65]);
    expect(value(phone.library.tankBank.get(outdated))?.currentPressureBar).toBe(150);
  });

  it("does not begin with an account once the browser was signed out", async () => {
    const database = phone.library.database!;
    value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const { session } = await database.overview();
    await database.endSession();
    expect(await database.beginAccount("account-2", true, undefined, session)).toBe("signed-out");
    expect((await database.overview()).state?.accountId).toBe("account-1");
  });

  it("says which records wait for the diver, and which pressures", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    phone.accountId = "account-2";
    await phone.sync();
    fill(id, 60)();
    value(phone.library.savedPlans.create(ocPlan("Wreck")));
    await phone.library.settled();
    expect((await phone.library.database!.overview()).unclaimedRecords).toMatchObject([{ kind: "cylinder", id, fill: { currentPressureBar: 60 } }, { name: "Wreck" }]);
  });

  it("sends of a cylinder only what the server lacks, once it knows that the rest arrived", async () => {
    await settle(phone, tablet);
    const { id } = value(phone.library.tankBank.create(tank("A cylinder with a rather long name, which takes some room")));
    phone.network = async (send) => { await send(); return offline(); };
    expect(await phone.sync()).toBe("offline");
    phone.network = (send) => send();
    fill(id, 60)();
    world.accountBytes = held() + 800 - 5_000_000;
    expect(await phone.sync()).toBe("done");
    expect(phone.sent.at(-1)!.body).not.toContain("rather long name");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))).toMatchObject({ currentPressureBar: 60, name: "A cylinder with a rather long name, which takes some room" });
  });

  it("makes new changes wait from the moment the server refuses this account", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    await world.device("account-2");
    phone.cookie = await world.cookie("account-2");
    fill(id, 120)();
    expect(await phone.sync()).toBe("account-changed");
    fill(id, 60)();
    await phone.library.settled();
    expect(await phone.library.database!.overview()).toMatchObject({ waiting: 0, unclaimed: 1 });
  });

  it("gives no room to an outdated pressure that waits with a rename", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    const other = value(phone.library.tankBank.create(tank("Other")));
    await settle(phone, tablet);
    value(phone.library.tankBank.edit(other.id, { name: "Renamed" }));
    value(phone.library.tankBank.edit(other.id, { currentPressureBar: barGauge(155) }));
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    await phone.library.settled();
    world.now += 1_000;
    value(tablet.library.tankBank.edit(other.id, { currentPressureBar: barGauge(150) }));
    expect(await tablet.sync()).toBe("done");
    world.accountBytes = held() + 900 - 5_000_000;
    phone.library.savePreferences({ depth: "imperial", pressure: "psi", cylinderCapacity: "imperial" }, { depth: "metric", pressure: "bar", cylinderCapacity: "metric" });
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(value(tablet.library.tankBank.get(id))?.currentPressureBar).toBe(65);
    expect(value(phone.library.tankBank.get(other.id))?.currentPressureBar).toBe(150);
  });

  it("goes on waiting with a change when another with its stamp comes back", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    // As a copy of this browser's profile would have sent it: the same stamp, another pressure.
    phone.network = async (send) => {
      const change = phone.sent.at(-1)!;
      world.db.raw.prepare("INSERT INTO planner_versions (user_id, kind, record_id, hlc, device_id, deleted, body, received_at) VALUES ('account-1', ?, ?, ?, 'copy', 0, ?, 0)").run(change.kind, change.id, change.hlc, change.body!.replace("65", "66"));
      void send;
      return offline();
    };
    expect(await phone.sync()).toBe("offline");
    world.accountBytes = held() - 5_000_000;
    phone.network = (send) => send();
    expect(await phone.sync()).toBe("full");
    expect((await phone.library.database!.overview()).waiting).toBe(1);
  });

  it("knows its own change again when another with its stamp comes back after it", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    value(phone.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    phone.network = async (send) => { await send(); return offline(); };
    expect(await phone.sync()).toBe("offline");
    // Only what comes back tells, and nothing is sent.
    const batch = (await phone.library.database!.nextBatch("account-1", "nothing"))!;
    const own = phone.sent.at(-1)!;
    const back = [own.body!, own.body!.replace("65", "66")].map((body, at) => ({ seq: 90 + at, kind: own.kind, id: own.id, hlc: own.hlc, deviceId: at === 0 ? "phone" : "copy", deleted: false, body }));
    await phone.library.database!.applyPage(batch, { accepted: 0, changes: back, cursor: 91, more: false, now: world.now });
    expect((await phone.library.database!.overview()).waiting).toBe(0);
  });

  it("knows a plan again that arrived though the answer was lost, and sends its title", async () => {
    await settle(phone, tablet);
    const plan = value(phone.library.savedPlans.create(ocPlan("Arrived")));
    phone.network = async (send) => {
      const answer = await send();
      return answer.ok && phone.sent.some((change) => change.kind === "savedPlan") ? offline() : answer;
    };
    expect(await phone.sync()).toBe("offline");
    phone.network = (send) => send();
    value(phone.library.savedPlans.rename(plan.id, "Later"));
    // No room for another plan, so the server is asked for nothing it could name.
    world.accountBytes = held() - 1_000;
    value(phone.library.savedPlans.create(ocPlan("Waits")));
    expect(await phone.sync()).toBe("full");
    await tablet.sync();
    expect(tablet.shown().plans.map(({ title }) => title)).toEqual(["Later"]);
  });

  it("keeps a deletion of what the account never had, so that a late device does not bring it back", async () => {
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    world.accountBytes = -5_000_000;
    value(tablet.library.tankBank.edit(id, { currentPressureBar: barGauge(65) }));
    value(phone.library.tankBank.delete(id));
    expect(await phone.sync()).toBe("done");
    expect(await tablet.sync()).toBe("done");
    expect([phone.shown().cylinders, tablet.shown().cylinders]).toEqual([[], []]);
  });

  const held = () => world.rows().reduce((sum, row) => sum + (row.deleted ? 0 : 512 + (row.body?.length ?? 0)), 0);
});
