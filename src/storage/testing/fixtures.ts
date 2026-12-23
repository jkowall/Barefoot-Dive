/** Records and plans for the storage and sync tests. The plans are calculated, so they have every part a real one has. */
import { IDBKeyRange as FakeKeyRange } from "fake-indexeddb";
import { calculateCavePlan, type CavePlanInput } from "../../cave";
import { AIR, DEFAULT_ENVIRONMENT, DEFAULT_PLANNER_SETTINGS, DEFAULT_RESERVE_POLICY, DEFAULT_RMV, EAN50 } from "../../domain/defaults";
import type { DivePlanInput, OcDiveInput } from "../../domain/types";
import { barAbsolute, barGauge, fraction, liters, meters, seconds } from "../../domain/units";
import { calculateDivePlan } from "../../engine/planner";
import type { SavedPlanDraft, StorageLike, TankDraft } from "../types";

// Browsers have it beside the database, and the tests give only the database.
globalThis.IDBKeyRange ??= FakeKeyRange;

export class MemoryStorage implements StorageLike {
  public readonly values = new Map<string, string>();
  public getItem(key: string): string | null { return this.values.get(key) ?? null; }
  public setItem(key: string, value: string): void { this.values.set(key, value); }
  public removeItem(key: string): void { this.values.delete(key); }
}

export const tank = (name = "Back gas"): TankDraft => ({
  name, waterVolumeL: liters(12), workingPressureBar: barGauge(232), currentPressureBar: barGauge(200), minimumPressureBar: barGauge(35), maximumPPO2: barAbsolute(1.4), role: "bottom",
  gas: { id: "air", name: "Air", oxygen: fraction(0.21), helium: fraction(0), role: "bottom" },
});

export const openWater: OcDiveInput = {
  mode: "oc", environment: "open-water", depthM: meters(45), bottomTimeSeconds: seconds(25 * 60), bottomGas: { ...AIR, role: "bottom" }, decoGases: [{ ...EAN50, role: "deco", switchDepthM: meters(21) }],
  cylinders: [], settings: DEFAULT_PLANNER_SETTINGS, environmentSettings: DEFAULT_ENVIRONMENT, rmv: DEFAULT_RMV, reservePolicy: DEFAULT_RESERVE_POLICY,
};
const closed: DivePlanInput = {
  mode: "ccr", environment: "open-water", depthM: meters(45), bottomTimeSeconds: seconds(30 * 60), diluent: { ...AIR, id: "dil", role: "diluent" }, setpointBar: barAbsolute(1.3), setpointActivationDepthM: meters(6),
  bailoutGases: [{ id: "bo", name: "Tx18/45", oxygen: fraction(0.18), helium: fraction(0.45), role: "bailout" }, { ...EAN50, id: "bo50", role: "bailout", switchDepthM: meters(21) }],
  cylinders: [], settings: DEFAULT_PLANNER_SETTINGS, environmentSettings: DEFAULT_ENVIRONMENT, rmv: DEFAULT_RMV, reservePolicy: DEFAULT_RESERVE_POLICY,
};

function draftOf(title: string, input: DivePlanInput): SavedPlanDraft {
  const calculated = calculateDivePlan(input);
  if (!calculated.ok) throw new Error(calculated.errors.map((item) => item.code).join(", "));
  return { title, normalizedInputSnapshot: input, calculatedPlan: calculated.value, warnings: calculated.warnings };
}

const cave: CavePlanInput = {
  mode: "oc", reserve: { kind: "thirds" },
  dive: {
    ...openWater, depthM: meters(30), bottomTimeSeconds: seconds(60), bottomGas: AIR, decoGases: [],
    cylinders: [{ id: "back", name: "Back gas", waterVolumeL: liters(24), workingPressureBar: barGauge(232), currentPressureBar: barGauge(200), gas: AIR, maximumPPO2: barAbsolute(1.4), revision: 1 }],
  },
  route: [{ id: "in", startDepthM: meters(0), endDepthM: meters(30), durationSeconds: seconds(60), distanceM: meters(20), propulsion: "scooter", accessibleCylinderIds: ["back"] }],
  maximumPenetrationDistanceM: meters(100), maximumPenetrationTimeSeconds: seconds(600), turnPressureBar: barGauge(70),
};

export const ocPlan = (title = "Wreck"): SavedPlanDraft => draftOf(title, openWater);
export const ccrPlan = (title = "Wall"): SavedPlanDraft => draftOf(title, closed);
const closedCave: CavePlanInput = {
  mode: "ccr", reserve: { kind: "custom", reserveVolumeL: liters(500) },
  dive: {
    ...closed, depthM: meters(30), bottomTimeSeconds: seconds(300), bailoutGases: [{ ...AIR, id: "bo", name: "Bailout air", role: "bailout", cylinderId: "bailout" }],
    diluent: { ...AIR, id: "dil", role: "diluent", cylinderId: "diluent" },
    cylinders: [{ id: "diluent", name: "Diluent", waterVolumeL: liters(3), workingPressureBar: barGauge(200), currentPressureBar: barGauge(200), gas: { ...AIR, id: "dil", role: "diluent" }, maximumPPO2: barAbsolute(1.4), revision: 1 }, { id: "bailout", name: "Bailout", waterVolumeL: liters(11), workingPressureBar: barGauge(200), currentPressureBar: barGauge(200), gas: { ...AIR, id: "bo", name: "Bailout air", role: "bailout" }, maximumPPO2: barAbsolute(1.6), revision: 1 }],
  },
  route: [{ id: "in", startDepthM: meters(10), endDepthM: meters(30), durationSeconds: seconds(300), distanceM: meters(60), propulsion: "fins", accessibleCylinderIds: ["diluent", "bailout"] }],
};
function caveDraftOf(title: string, input: CavePlanInput): SavedPlanDraft {
  const calculated = calculateCavePlan(input);
  if (!calculated.ok) throw new Error(calculated.errors.map((item) => `${item.code} ${item.message}`).join(", "));
  return { title, normalizedInputSnapshot: input.dive, calculatedPlan: calculated.value.base, warnings: calculated.warnings, caveInputSnapshot: input, caveResultSnapshot: calculated.value };
}
export const cavePlan = (title = "Cave"): SavedPlanDraft => caveDraftOf(title, cave);
export const ccrCavePlan = (title = "Sump", change: Partial<CavePlanInput> = {}): SavedPlanDraft => caveDraftOf(title, { ...closedCave, ...change });

/** Numbers that look random and are the same on every run. */
export function seeded(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * below);
  };
}
