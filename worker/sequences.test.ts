import { beforeEach, describe, expect, it } from "vitest";
import { barGauge } from "../src/domain/units";
import { tank } from "../src/storage/testing/fixtures";
import { World, offline, settle, value, type Device } from "./testing/devices";

/**
 * Random sequences of what two devices can meet: edits, lost answers, a wrong clock, another
 * account, and no connection. However they are mixed, both end with one pressure. It is the last one
 * typed, or the diver is asked about that one, and what is in use meanwhile is the other device's last.
 * One case is left out, since nothing tells it (documentation/sync.md): the tablet changed a cylinder and
 * did not sync before the phone corrected what it had changed under a wrong clock.
 * A failure names its seed: `SEQUENCES=<seed>` runs that one alone, and `SEQUENCES=1-5000` a range.
 */
const range = ((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SEQUENCES ?? "1-150").split("-").map(Number);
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
    /** The phone changed the pressure under a wrong clock, and the server does not have that yet. */
    let undated = false;
    const typed = new Map<Device, number>();
    let latest = 200;
    let pressure = 60;
    const type = async (device: Device, name: string) => {
      pressure += 1;
      value(device.library.tankBank.edit(id, { currentPressureBar: barGauge(pressure), ...(next(4) === 0 ? { name: `Named ${pressure}` } : {}) }));
      await device.library.settled();
      typed.set(device, pressure);
      latest = pressure;
      steps.push(`${name} types ${pressure}`);
    };
    const sync = async (device: Device, name: string) => {
      const ended = await device.sync();
      steps.push(`${name} syncs: ${ended}`);
      if (device === phone && ended === "done" && (await phone.library.database!.overview()).unclaimed === 0) undated = false;
    };
    const claim = async (device: Device) => {
      const database = device.library.database!;
      await database.claim("account-1", (await database.overview()).unclaimedChanges);
    };
    for (let step = 0; step < 14; step += 1) {
      world.now += 1_000 + next(5) * 1_000;
      switch (next(9)) {
        case 0: case 1: await type(phone, "phone"); undated ||= phone.skew > 0; break;
        case 2: await type(tablet, "tablet"); if (undated) await sync(tablet, "tablet"); break;
        case 3: await sync(phone, "phone"); break;
        case 4: await sync(tablet, "tablet"); break;
        case 5:
          phone.network = async (send) => { await send(); return offline(); };
          await sync(phone, "phone, its answer lost,");
          phone.network = (send) => send();
          break;
        case 6:
          phone.skew = phone.skew === 0 ? 3_600_000 : 0;
          steps.push(`the phone's clock is ${phone.skew === 0 ? "right" : "ahead"}`);
          break;
        case 7:
          phone.accountId = "account-2";
          phone.cookie = await world.cookie("account-2");
          await sync(phone, "phone, with another account,");
          phone.accountId = "account-1";
          phone.cookie = await world.cookie("account-1");
          break;
        default:
          await claim(phone);
          steps.push("the diver confirms what waits on the phone");
      }
    }
    phone.skew = 0;
    world.now += 1_000;
    for (let round = 0; round < 2; round += 1) {
      await sync(phone, "phone");
      await claim(phone);
      await sync(phone, "phone");
      await sync(tablet, "tablet");
    }
    const [here, there] = [phone, tablet].map((device) => value(device.library.tankBank.get(id))!.currentPressureBar);
    const asked = phone.library.asides()[0]?.here?.currentPressureBar;
    const story = `Seed ${seed}: ${steps.join("; ")}. Phone ${here}, tablet ${there}, last typed ${latest}, asked about ${asked}.`;
    expect(here, story).toBe(there);
    if (asked === undefined) expect(here, story).toBe(latest);
    else expect([asked, here].includes(latest) && here === (typed.get(tablet) ?? 200), story).toBe(true);
    expect(tablet.library.asides(), story).toEqual([]);
  }

  it("end with one pressure, the last one typed, or ask", async () => {
    for (let seed = first; seed <= last; seed += 1) await play(seed);
  }, 600_000);

  it("keep asking when a change from before the question arrives after it", async () => {
    for (const seed of [353, 3251]) await play(seed);
  });
});
