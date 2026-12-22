import { describe, expect, it } from "vitest";
import { barGauge } from "../domain/units";
import { tank } from "../storage/testing/fixtures";
import type { TankRecord } from "../storage/types";
import { NO_PINS, cylindersIn, keepPins, pinChanged, withPins } from "./pinnedTanks";
import { DEFAULT_PLAN_DRAFT } from "./planning";

const record = (id: string, pressure = 200): TankRecord => ({ ...tank(id), id, currentPressureBar: barGauge(pressure), revision: 1, archived: false, createdAt: "a", updatedAt: "a" });

describe("cylinders pinned to their values from before", () => {
  it("are those in use, and keep the first values through a second change", () => {
    const used = cylindersIn({ ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "a" } });
    let pins = pinChanged(NO_PINS, new Map([["a", record("a")], ["b", record("b")]]), used);
    expect([...pins.keys()]).toEqual(["a"]);
    pins = pinChanged(pins, new Map([["a", record("a", 90)]]), used);
    expect(withPins([record("a", 50), record("b")], pins)).toEqual([record("a"), record("b")]);
  });
  it("stay in the list when deleted elsewhere, and go when let go", () => {
    const pins = new Map([["a", record("a")]]);
    expect(withPins([], pins)).toEqual([record("a")]);
    expect(keepPins(pins, () => true)).toBe(pins);
    expect(withPins([], keepPins(pins, () => false))).toEqual([]);
  });
});
