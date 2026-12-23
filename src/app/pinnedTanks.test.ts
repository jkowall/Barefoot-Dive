import { describe, expect, it } from "vitest";
import { barGauge, meters } from "../domain/units";
import { tank } from "../storage/testing/fixtures";
import type { TankRecord } from "../storage/types";
import { NO_PINS, NONE_REPLACED, cylindersIn, noteDiscarded, pinChanged, pinnedRecords, pinsInUse, replacedRecords, withPins, withoutPins } from "./pinnedTanks";
import { DEFAULT_PLAN_DRAFT, withTankSourceSelection } from "./planning";
import { offeredTanks } from "./PlanPage";

const record = (id: string, pressure = 200): TankRecord => ({ ...tank(id), id, currentPressureBar: barGauge(pressure), revision: 1, archived: false, createdAt: "a", updatedAt: "a" });

const draft = (uses: { readonly bottomGas?: string; readonly travelGas?: string; readonly diluent?: string }) => ({
  ...DEFAULT_PLAN_DRAFT,
  ...Object.fromEntries(Object.entries(uses).map(([gas, cylinderId]) => [gas, { ...DEFAULT_PLAN_DRAFT[gas as keyof typeof uses], cylinderId }])),
});

describe("cylinders whose values were discarded", () => {
  const used = cylindersIn(draft({ bottomGas: "a" }));
  const noted = noteDiscarded(NONE_REPLACED, new Map([["a", record("a", 120)], ["b", record("b", 120)]]), used);
  it("are named once the account's version is here and is another", () => {
    expect([...noted.keys()]).toEqual(["a"]);
    expect(replacedRecords(noted, [], NO_PINS)).toEqual([]);
    expect(replacedRecords(noted, [record("a", 120)], NO_PINS)).toEqual([]);
    expect(replacedRecords(noted, [record("a", 70), record("b", 70)], NO_PINS)).toEqual([record("a", 70)]);
  });
  it("are not named twice when the plan keeps its own values, nor once the plan lets go of them", () => {
    expect(replacedRecords(noted, [record("a", 70)], pinChanged(NO_PINS, new Map([["a", record("a", 90)]]), used))).toEqual([]);
    expect(pinsInUse(noted, cylindersIn(draft({ bottomGas: "b" }))).size).toBe(0);
  });
});

describe("cylinders pinned to their values from before", () => {
  it("are those in use, and keep the first values through a second change", () => {
    const used = cylindersIn(draft({ bottomGas: "a" }));
    let pins = pinChanged(NO_PINS, new Map([["a", record("a")], ["b", record("b")]]), used);
    expect([...pins.keys()]).toEqual(["a"]);
    pins = pinChanged(pins, new Map([["a", record("a", 90)]]), used);
    expect(withPins([record("a", 50), record("b")], pinnedRecords(pins))).toEqual([record("a"), record("b")]);
  });
  it("stay in the list when deleted elsewhere, and go when let go", () => {
    const used = cylindersIn(draft({ bottomGas: "a" }));
    const pins = pinChanged(NO_PINS, new Map([["a", record("a")]]), used);
    expect(withPins([], pinnedRecords(pins))).toEqual([record("a")]);
    expect(withoutPins(pins, () => false)).toBe(pins);
    expect(withPins([], pinnedRecords(withoutPins(pins, (id) => id === "a")))).toEqual([]);
  });
  it("hold only for the gases that used the cylinder then", () => {
    const pins = pinChanged(NO_PINS, new Map([["a", record("a")]]), cylindersIn(draft({ bottomGas: "a", travelGas: "a" })));
    expect(pinsInUse(pins, cylindersIn(draft({ bottomGas: "a", travelGas: "a" })))).toBe(pins);
    // Chosen for the diluent since: as it is now, for every gas.
    expect(pinsInUse(pins, cylindersIn(draft({ bottomGas: "a", travelGas: "a", diluent: "a" }))).size).toBe(0);
    expect(pinsInUse(pins, cylindersIn(draft({ diluent: "a" }))).size).toBe(0);
    // Let go of for one gas and chosen again for it: that is a new choice too.
    const fewer = pinsInUse(pins, cylindersIn(draft({ bottomGas: "a" })));
    expect(fewer.size).toBe(1);
    expect(pinsInUse(fewer, cylindersIn(draft({ bottomGas: "a", travelGas: "a" }))).size).toBe(0);
  });
});

it("a gas chooses from the cylinders as they are now, and keeps the one it has", () => {
  const before = { ...record("a"), gas: { ...record("a").gas, switchDepthM: meters(21) } };
  const now = { ...record("a", 70), gas: { ...before.gas, switchDepthM: meters(30) } };
  expect(offeredTanks("a", [before], [now, record("b")])).toEqual([before, record("b")]);
  expect(offeredTanks(undefined, [before], [now])).toEqual([now]);
  expect(offeredTanks("a", [before], [])).toEqual([before]);
  // Chosen for a bailout gas: the depth and the mix of one time.
  const bailout = { ...DEFAULT_PLAN_DRAFT.diluent, role: "bailout" as const, cylinderId: undefined };
  expect(withTankSourceSelection(bailout, "a", offeredTanks(undefined, [before], [now])).switchDepthM).toBe(30);
});
