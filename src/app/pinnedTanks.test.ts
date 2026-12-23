import { describe, expect, it } from "vitest";
import { barGauge } from "../domain/units";
import { tank } from "../storage/testing/fixtures";
import type { TankRecord } from "../storage/types";
import { NO_PINS, cylindersIn, pinChanged, pinnedRecords, pinsInUse, withPins, withoutPins } from "./pinnedTanks";
import { DEFAULT_PLAN_DRAFT } from "./planning";

const record = (id: string, pressure = 200): TankRecord => ({ ...tank(id), id, currentPressureBar: barGauge(pressure), revision: 1, archived: false, createdAt: "a", updatedAt: "a" });

const draft = (uses: { readonly bottomGas?: string; readonly travelGas?: string; readonly diluent?: string }) => ({
  ...DEFAULT_PLAN_DRAFT,
  ...Object.fromEntries(Object.entries(uses).map(([gas, cylinderId]) => [gas, { ...DEFAULT_PLAN_DRAFT[gas as keyof typeof uses], cylinderId }])),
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
