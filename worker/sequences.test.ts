import { beforeEach, describe, expect, it } from "vitest";
import { barGauge } from "../src/domain/units";
import { tank } from "../src/storage/testing/fixtures";
import { World, offline, settle, value, type Device } from "./testing/devices";

/**
 * Random sequences of what two devices can meet: edits, lost answers, a wrong clock, another
 * account, answers to a question, and a move to another account. However they are mixed, both end with
 * one pressure. It is the last one the diver gave, or a device asks about that one. A question is only
 * ever between the last pressures the diver gave on each device.
 * A failure names its seed: `SEQUENCES=<seed>` runs that one alone, and `SEQUENCES=1-5000` a range.
 */
const range = ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SEQUENCES ?? "1-500").split("-").map(Number);
const [first, last = first] = range;

function random(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

describe("random sequences on two devices", () => {
  let world: World;
  let phone: Device;
  let tablet: Device;
  beforeEach(() => { world = new World(); });

  async function play(seed: number): Promise<void> {
    world = new World();
    [phone, tablet] = [await world.device(), await world.device()];
    world.account("account-2");
    const next = random(seed);
    const { id } = value(phone.library.tankBank.create(tank()));
    await settle(phone, tablet);
    const steps: string[] = [];
    const given = new Map<Device, number>([[phone, 200], [tablet, 200]]);
    let latest = 200;
    let pressure = 60;
    const type = async (device: Device, name: string) => {
      pressure += 1;
      value(device.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure), ...(next(4) === 0 ? { name: `Named ${pressure}` } : {}) }));
      await device.library.settled();
      given.set(device, pressure);
      latest = pressure;
      steps.push(`${name} types ${pressure}`);
    };
    const sync = async (device: Device, name: string) => {
      const ended = await device.sync();
      steps.push(`${name} syncs: ${ended}`);
    };
    const claim = async (device: Device) => {
      const database = device.library.database!;
      await database.claim(device.accountId, (await database.overview()).unclaimedChanges);
    };
    const answer = async (device: Device, name: string) => {
      const [aside] = device.library.asides();
      if (aside === undefined) return;
      const use = aside.here !== undefined && next(2) === 0;
      latest = (use ? aside.here! : aside.inUse).currentPressureBar;
      given.set(device, latest);
      await device.library.settleAside(aside, use);
      steps.push(`the diver chooses ${latest} on the ${name}`);
    };
    // Off by less than a step takes, so that the order of the stamps is still the order of the changes.
    const slightly = () => next(3) * 450;
    phone.skew = slightly();
    tablet.skew = slightly();
    const moves = next(3) === 0;
    for (let step = 0; step < 14; step += 1) {
      world.now += 1_000 + next(5) * 1_000;
      switch (next(10)) {
        case 0: case 1: await type(phone, "phone"); break;
        case 2: await type(tablet, "tablet"); break;
        case 3: await sync(phone, "phone"); break;
        case 4: await sync(tablet, "tablet"); break;
        case 5:
          phone.network = async (send) => { await send(); return offline(); };
          await sync(phone, "phone, its answer lost,");
          phone.network = (send) => send();
          break;
        case 6:
          phone.skew = phone.skew < 3_600_000 ? 3_600_000 : slightly();
          steps.push(`the phone's clock is ${phone.skew < 3_600_000 ? "right" : "ahead"}`);
          break;
        case 7:
          phone.accountId = "account-2";
          phone.cookie = await world.cookie("account-2");
          await sync(phone, "phone, with another account,");
          phone.accountId = "account-1";
          phone.cookie = await world.cookie("account-1");
          break;
        case 8:
          await answer(phone, "phone");
          await answer(tablet, "tablet");
          break;
        default:
          await claim(phone);
          steps.push("the diver confirms what waits on the phone");
      }
    }
    phone.skew = Math.min(phone.skew, slightly());
    world.now += 1_000;
    if (moves) for (const [device, name] of [[phone, "phone"], [tablet, "tablet"]] as const) {
      device.accountId = "account-2";
      device.cookie = await world.cookie("account-2");
      steps.push(`${name} moves to another account: ${await device.sync({ replace: true })}`);
    }
    for (let round = 0; round < 2; round += 1) {
      await sync(phone, "phone");
      await claim(phone);
      await sync(phone, "phone");
      await sync(tablet, "tablet");
    }
    const held = [phone, tablet].map((device) => device.library.asides()[0]);
    const shown = [phone, tablet].map((device, index) => (held[index]?.inUse ?? value(device.library.tankBank.get(id))!).currentPressureBar);
    const asked = held.flatMap((aside) => (aside?.here === undefined ? [] : [aside.here.currentPressureBar]));
    const story = `Seed ${seed}: ${steps.join("; ")}. In use ${shown.join(" and ")}, last given ${latest}, asked about ${asked.join(" and ") || "none"}.`;
    // A cylinder that waits for the diver's word after a move is not sent, so the other device can still have another.
    if (!held.some((aside) => aside?.unsure)) expect(shown[0], story).toBe(shown[1]);
    if (asked.length === 0) expect(shown, story).toEqual([latest, latest]);
    else {
      expect([...asked, ...shown], story).toContain(latest);
      // After a move the diver has to look at the cylinder anyway, and what it had before counts as one of the two.
      if (!held.some((aside) => aside?.unsure)) for (const one of [...asked, ...shown]) expect([...given.values()], story).toContain(one);
    }
  }

  it("end with one pressure, the last one typed, or ask", async () => {
    for (let seed = first; seed <= last; seed += 1) await play(seed);
  }, 600_000);

  it("keep asking when a change from before the question arrives after it", async () => {
    for (const seed of [353, 3251]) await play(seed);
  });
});
