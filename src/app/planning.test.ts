import { describe, expect, it } from "vitest";
import { calculateCavePlan, type CavePlanInput, type CavePlanResult } from "../cave";
import type { DivePlanInput } from "../domain/types";
import { barAbsolute, barGauge, fraction, liters, meters, seconds } from "../domain/units";
import { compareGasPreference, isSwitchEligible } from "../domain/validation";
import { createInitialCaveWorkspaceSession } from "./caveWorkspace";
import { applyToolPlanPatch, draftFromCylinder } from "./toolUse";
import type { StorageResult, TankRecord } from "../storage";
import { switchDepthToCanonical } from "./helpers";
import { calculateDivePlan } from "../engine/planner";
import { STOP_GRID_PRESETS } from "../domain/defaults";
import {
  DEFAULT_PLAN_DRAFT,
  planStopIncrementM,
  resolvePlanInput,
  selectableTanks,
  selectedTankSources,
  sharedTankSourceDiagnostics,
  sharedTankSourceText,
  tankBankSnapshot,
  tankSourceOptionLabel,
  tankSourceSignature,
  tankSourcesChanged,
  reviewGasDisplayName,
  reviewStaysOpen,
  withGasIncluded,
  applyGasToDraft,
  mixNameOf,
  staleCopies,
  withCurrentGas,
  withKeptCopy,
  withGasPlanning,
  withStopGrid,
  withTankSourceSelection,
  withTyped,
  type GasDraft,
  type PlanDraft,
  type ResolvedPlanInput,
  type TankBankSnapshot,
} from "./planning";

/** The calculable input of a draft whose Tank Bank sources all resolve. */
/** The entries of a `tankSourceSignature`. */
function sourcesOf(signature: string): { gasKey: string; tankId: string | null; revision: number | null; active: boolean }[] {
  return JSON.parse(signature) as { gasKey: string; tankId: string | null; revision: number | null; active: boolean }[];
}

function calculable(resolved: ResolvedPlanInput): DivePlanInput {
  if (!resolved.ok) throw new Error(resolved.diagnostics.map((item) => item.message).join(" "));
  return resolved.input;
}

describe("stop grid selection", () => {
  it("defaults to the 3 m grid and leaves existing plan resolution unchanged", () => {
    expect(DEFAULT_PLAN_DRAFT.stopGridId).toBe("3m");
    expect(planStopIncrementM(DEFAULT_PLAN_DRAFT)).toBe(STOP_GRID_PRESETS["3m"].stopIncrementM);
    const resolved = calculable(resolvePlanInput(DEFAULT_PLAN_DRAFT, []));
    expect(resolved.settings.stopIncrementM).toBe(STOP_GRID_PRESETS["3m"].stopIncrementM);
    expect(resolved.settings.lastStopDepthM).toBe(STOP_GRID_PRESETS["3m"].lastStopDepthM);
    const oxygen = resolved.mode === "oc" ? resolved.decoGases.find((gas) => gas.name === "Oxygen") : undefined;
    expect(oxygen?.switchDepthM).toBe(6);
  });

  it("switches to the 10 ft grid and remaps last-stop-aligned oxygen and CCR depths", () => {
    const withTravel: PlanDraft = {
      ...DEFAULT_PLAN_DRAFT,
      travelGasEnabled: true,
      bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, switchDepthM: 6 },
    };
    const next = withStopGrid(withTravel, "10ft");
    expect(next.stopGridId).toBe("10ft");
    expect(planStopIncrementM(next)).toBe(STOP_GRID_PRESETS["10ft"].stopIncrementM);
    expect(next.decoGases.find((gas) => gas.key === "deco-o2")?.switchDepthM)
      .toBe(STOP_GRID_PRESETS["10ft"].lastStopDepthM);
    expect(next.decoGases.find((gas) => gas.key === "deco-50")?.switchDepthM).toBe(21);
    expect(next.setpointActivationDepthM).toBe(STOP_GRID_PRESETS["10ft"].lastStopDepthM);
    expect(next.setpointDeactivationDepthM).toBe(STOP_GRID_PRESETS["10ft"].lastStopDepthM);
    // Travel-to-bottom and travel gas depths are exact; they must not follow the stop grid.
    expect(next.bottomGas.switchDepthM).toBe(6);
    expect(next.travelGas.switchDepthM).toBe(withTravel.travelGas.switchDepthM);
    const resolved = calculable(resolvePlanInput(next, []));
    expect(resolved.settings.stopIncrementM).toBe(STOP_GRID_PRESETS["10ft"].stopIncrementM);
    expect(resolved.settings.lastStopDepthM).toBe(STOP_GRID_PRESETS["10ft"].lastStopDepthM);
    const back = withStopGrid(next, "3m");
    expect(back.decoGases.find((gas) => gas.key === "deco-o2")?.switchDepthM).toBe(6);
    expect(back.setpointActivationDepthM).toBe(6);
    expect(back.bottomGas.switchDepthM).toBe(6);
  });

  it("calculates the default draft on the 10 ft grid with oxygen at 20 ft", () => {
    const draft = withStopGrid(DEFAULT_PLAN_DRAFT, "10ft");
    const result = calculateDivePlan(calculable(resolvePlanInput(draft, [])));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.diagnostics.some((item) => item.code === "OXYGEN_AT_20FT_STOP_POLICY")).toBe(true);
    expect(result.value.stops.some((stop) =>
      Math.abs(stop.depthM - STOP_GRID_PRESETS["10ft"].lastStopDepthM) <= 1e-9,
    )).toBe(true);
  });
});

describe("plan input resolution", () => {
  it("creates distinct immutable ad hoc cylinders for every active OC gas", () => {
    const resolved = resolvePlanInput(DEFAULT_PLAN_DRAFT, []);
    expect(calculable(resolved).mode).toBe("oc");
    expect(resolved.gases).toHaveLength(3);
    expect(resolved.cylinders).toHaveLength(3);
    expect(new Set(resolved.cylinders.map((cylinder) => cylinder.id)).size).toBe(3);
    expect(resolved.cylinders.every((cylinder) =>
      resolved.gases.some((gas) => gas.cylinderId === cylinder.id && gas.id === cylinder.gas.id)
    )).toBe(true);
  });

  it("snapshots a selected Tank Bank gas and cylinder without mutating the bank", () => {
    const tank: TankRecord = {
      id: "bank-1",
      name: "Double 12",
      waterVolumeL: liters(24),
      workingPressureBar: barGauge(232),
      currentPressureBar: barGauge(210),
      gas: { id: "bank-air", name: "Analyzed air", oxygen: fraction(0.21), helium: fraction(0), role: "bottom" },
      maximumPPO2: barAbsolute(1.4),
      role: "bottom",
      revision: 2,
      archived: false,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const draft = { ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: tank.id } };
    const resolved = resolvePlanInput(draft, [tank]);
    const input = calculable(resolved);
    expect(input.mode === "oc" && input.bottomGas).toMatchObject({
      id: "bank-air",
      oxygen: 0.21,
      cylinderId: tank.id,
    });
    expect(resolved.cylinders[0]).not.toBe(tank);
    expect(tank.gas.cylinderId).toBeUndefined();
  });

  it("builds CCR bailout trigger and all bailout cylinders", () => {
    const resolved = resolvePlanInput({
      ...DEFAULT_PLAN_DRAFT,
      mode: "ccr",
      bailoutTriggerMinutes: 10,
    }, [], "cave");
    const input = calculable(resolved);
    expect(input.mode).toBe("ccr");
    if (input.mode !== "ccr") return;
    expect(input.environment).toBe("cave");
    expect(input.bailoutTriggerSecondsAtDepth).toBe(600);
    expect(input.bailoutGases).toHaveLength(2);
    expect(resolved.cylinders).toHaveLength(3);
  });

  it("excludes a switched-off deco gas and its cylinder without deleting the draft entry", () => {
    const draft = structuredClone(DEFAULT_PLAN_DRAFT);
    const disabled = { ...draft.decoGases[1]!, enabled: false as const };
    const resolved = resolvePlanInput({ ...draft, decoGases: [draft.decoGases[0]!, disabled] }, []);
    const input = calculable(resolved);
    expect(resolved.gases.map((gas) => gas.name)).toEqual([draft.bottomGas.name, draft.decoGases[0]!.name]);
    expect(resolved.cylinders).toHaveLength(2);
    expect(input.mode === "oc" ? input.decoGases : []).toHaveLength(1);
  });

  it("keeps a switched-off bailout gas out of the CCR bailout list", () => {
    const draft = structuredClone(DEFAULT_PLAN_DRAFT);
    const bailout = draft.bailoutGases.map((gas, index) => index === 0 ? { ...gas, enabled: false as const } : gas);
    const input = calculable(resolvePlanInput({ ...draft, mode: "ccr", bailoutGases: bailout }, []));
    expect(input.mode === "ccr" ? input.bailoutGases.length : -1).toBe(draft.bailoutGases.length - 1);
  });

  it("resolves gas-only plans without cylinders or Tank Bank sources and keeps per-gas PPO₂ ceilings", () => {
    const draft: PlanDraft = {
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      gasPlanning: "gas-only",
      bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "bank-doubles" },
    };
    const resolved = resolvePlanInput(draft, []);
    const input = calculable(resolved);
    expect(resolved.cylinders).toEqual([]);
    expect(input.cylinders).toEqual([]);
    expect(input.gasOnly).toBe(true);
    expect(resolved.gases.every((gas) => gas.cylinderId === undefined)).toBe(true);
    expect(resolved.gases[0]).toMatchObject({ id: "plan-gas-bottom", oxygen: 0.18, helium: 0.45, maximumPPO2: 1.4 });
    // Gas-only plans take no Tank Bank source.
    expect(sourcesOf(tankSourceSignature(draft, [])).every((entry) => entry.tankId === null)).toBe(true);
  });

  it("ignores gas-only planning in Cave and does not emit gas-only fields for cylinder plans", () => {
    const draft: PlanDraft = { ...structuredClone(DEFAULT_PLAN_DRAFT), gasPlanning: "gas-only" };
    const cave = resolvePlanInput(draft, [], "cave");
    expect(calculable(cave).gasOnly).toBeUndefined();
    expect(cave.cylinders.length).toBeGreaterThan(0);
    const cylinders = resolvePlanInput(DEFAULT_PLAN_DRAFT, []);
    expect("gasOnly" in calculable(cylinders)).toBe(false);
    expect(cylinders.gases.every((gas) => gas.maximumPPO2 === undefined)).toBe(true);
  });

  it("emits the low setpoint, switch-down depth, and ambient-limited ascent mode for every new CCR plan and dil-out only when enabled", () => {
    const ccr = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), mode: "ccr" }, []));
    expect(ccr.mode).toBe("ccr");
    if (ccr.mode !== "ccr") return;
    expect(ccr.lowSetpointBar).toBe(0.7);
    expect(ccr.setpointDeactivationDepthM).toBe(6);
    expect(ccr.ascentSetpointMode).toBe("ambient-limited-high");
    expect("diluentBailout" in ccr).toBe(false);
    expect("diluentPreBailoutUseL" in ccr).toBe(false);
    const dilOut = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), mode: "ccr", diluentBailout: true, diluentPreBailoutUseL: 150 }, []));
    expect(dilOut).toMatchObject({ diluentBailout: true, diluentPreBailoutUseL: 150 });
    const blank = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), mode: "ccr", diluentBailout: true }, []));
    expect("diluentPreBailoutUseL" in blank).toBe(false);
  });

  it("charges the bottom RMV until the first stop for new open-water OC plans only", () => {
    const oc = calculable(resolvePlanInput(DEFAULT_PLAN_DRAFT, []));
    expect(oc.mode === "oc" && oc.decoRmvFrom).toBe("first-stop");
    const gasOnly = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), gasPlanning: "gas-only" }, []));
    expect(gasOnly.mode === "oc" && gasOnly.decoRmvFrom).toBe("first-stop");
    const off = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), bottomRmvUntilFirstStop: false }, []));
    expect("decoRmvFrom" in off).toBe(false);
    expect("decoRmvFrom" in calculable(resolvePlanInput(DEFAULT_PLAN_DRAFT, [], "cave"))).toBe(false);
    expect("decoRmvFrom" in calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), mode: "ccr" }, []))).toBe(false);
  });

  it("emits opt-in CCR bailout RMV modes and problem-solving time only for open-water CCR", () => {
    const legacy = calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), mode: "ccr" }, []));
    expect(legacy.mode).toBe("ccr");
    if (legacy.mode !== "ccr") return;
    expect("bailoutRmvMode" in legacy).toBe(false);
    expect("problemSolvingTimeSeconds" in legacy).toBe(false);

    const staticMode = calculable(resolvePlanInput({
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      mode: "ccr",
      bailoutRmvMode: "static",
      problemSolvingTimeMinutes: 2,
    }, []));
    expect(staticMode).toMatchObject({
      bailoutRmvMode: "static",
      problemSolvingTimeSeconds: 120,
    });
    expect("bailoutRmvSwitchSeconds" in staticMode).toBe(false);

    const timed = calculable(resolvePlanInput({
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      mode: "ccr",
      bailoutRmvMode: "timed",
      bailoutRmvSwitchMinutes: 4,
    }, []));
    expect(timed).toMatchObject({
      bailoutRmvMode: "timed",
      bailoutRmvSwitchSeconds: 240,
    });

    const cave = calculable(resolvePlanInput({
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      mode: "ccr",
      bailoutRmvMode: "static",
      problemSolvingTimeMinutes: 2,
    }, [], "cave"));
    expect("bailoutRmvMode" in cave).toBe(false);
    expect("problemSolvingTimeSeconds" in cave).toBe(false);
  });

  it("adds only the default draft's climb volume to its bottom gas", () => {
    const legacy = calculateDivePlan(calculable(resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), bottomRmvUntilFirstStop: false }, [])));
    const current = calculateDivePlan(calculable(resolvePlanInput(DEFAULT_PLAN_DRAFT, [])));
    if (!legacy.ok || !current.ok) throw new Error("plan failed");
    expect(current.value.segments).toEqual(legacy.value.segments);
    // 40 m to a 21 m first stop in 127 s at a mean 4.05 bar: 5 L/min x 127/60 min x 4.05 bar.
    const [bottomGas, ean50, oxygen] = current.value.gasLedger;
    expect(bottomGas.totalUsedL - legacy.value.gasLedger[0].totalUsedL).toBeCloseTo(42.8625, 8);
    expect(ean50.totalUsedL).toBe(legacy.value.gasLedger[1].totalUsedL);
    expect(oxygen.totalUsedL).toBe(legacy.value.gasLedger[2].totalUsedL);
    expect(current.value.gasLedger.map((entry) => entry.reserveL)).toEqual(legacy.value.gasLedger.map((entry) => entry.reserveL));
  });
});

describe("unavailable Tank Bank sources", () => {
  // Deliberately unlike the draft's ad hoc bottom-gas fields (Tx18/45, 24 L, 232/210/35 bar, 1.4 bar).
  const doubles: TankRecord = {
    id: "bank-doubles",
    name: "Doubles 12 L",
    waterVolumeL: liters(12),
    workingPressureBar: barGauge(200),
    currentPressureBar: barGauge(180),
    minimumPressureBar: barGauge(50),
    gas: { id: "tank-tx2135", name: "Tx21/35", oxygen: fraction(0.21), helium: fraction(0.35), role: "bottom" },
    maximumPPO2: barAbsolute(1.2),
    role: "bottom",
    revision: 3,
    archived: false,
    createdAt: "2026-09-23T00:00:00.000Z",
    updatedAt: "2026-09-24T00:00:00.000Z",
  };
  const spare: TankRecord = {
    ...doubles,
    id: "bank-spare",
    name: "Spare doubles",
    gas: { ...doubles.gas, id: "tank-air", name: "Air", oxygen: fraction(0.21), helium: fraction(0) },
    revision: 1,
  };
  const sourced: PlanDraft = { ...structuredClone(DEFAULT_PLAN_DRAFT), bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: doubles.id } };
  const adHocBottom = calculable(resolvePlanInput(DEFAULT_PLAN_DRAFT, []));

  it.each<[string, TankBankSnapshot | readonly TankRecord[], Record<string, unknown>, RegExp]>([
    ["archived", [{ ...doubles, archived: true }], { reason: "archived", cylinderName: "Doubles 12 L" }, /“Doubles 12 L” is archived in Tank Bank\./],
    ["deleted", [spare], { reason: "missing" }, /The selected Tank Bank cylinder is not in Tank Bank now\./],
    [
      "quarantined",
      { readable: true, records: [spare], quarantined: [{ id: doubles.id, name: "Doubles 12 L" }] },
      { reason: "quarantined", cylinderName: "Doubles 12 L" },
      /“Doubles 12 L” failed validation and is quarantined in Tank Bank\./,
    ],
    [
      "unreadable",
      { readable: false, message: "Stored data failed runtime validation." },
      { reason: "unreadable", detail: "Stored data failed runtime validation." },
      /Tank Bank could not be read, so the selected cylinder cannot be loaded: Stored data failed runtime validation\./,
    ],
  ])("withholds the input when the selected record is %s instead of using the ad hoc fields", (_label, bank, expected, message) => {
    const resolved = resolvePlanInput(sourced, bank);
    expect(resolved.ok).toBe(false);
    expect(resolved.input).toBeUndefined();
    expect(resolved.unavailableSources).toHaveLength(1);
    const [source] = resolved.unavailableSources;
    expect(source).toMatchObject({ gasKey: "bottom", role: "bottom", cylinderId: doubles.id, ...expected });
    if (expected.cylinderName === undefined) expect(source).not.toHaveProperty("cylinderName");
    expect(resolved.diagnostics).toEqual([expect.objectContaining({ code: "TANK_SOURCE_UNAVAILABLE", severity: "error", cylinderId: doubles.id })]);
    expect(resolved.diagnostics[0]!.message).toMatch(/^Bottom gas Tx18\/45: /);
    expect(resolved.diagnostics[0]!.message).toMatch(message);
    expect(resolved.diagnostics[0]!.message).toMatch(/Choose another cylinder or detach it to ad hoc values before calculating\.$/);
    expect(tankSourceSignature(sourced, bank)).toContain(`"tankId":"${doubles.id}"`);
  });

  it("previews exactly the ad hoc gas and cylinder that detaching calculates, never the record's values", () => {
    const resolved = resolvePlanInput(sourced, [{ ...doubles, archived: true }]);
    const source = resolved.unavailableSources[0]!;
    expect(source.adHoc.gas).toMatchObject({ id: "plan-gas-bottom", name: "Tx18/45", oxygen: 0.18, helium: 0.45, cylinderId: "plan-cylinder-bottom" });
    expect(source.adHoc.cylinder).toMatchObject({ id: "plan-cylinder-bottom", waterVolumeL: 24, workingPressureBar: 232, currentPressureBar: 210, minimumPressureBar: 35, maximumPPO2: 1.4 });
    // Display lists carry the preview in place of the source; there is still no input to calculate.
    expect(resolved.gases[0]).toEqual(source.adHoc.gas);
    expect(resolved.cylinders[0]).toEqual(source.adHoc.cylinder);

    const detached: PlanDraft = { ...sourced, bottomGas: { ...sourced.bottomGas, cylinderId: undefined } };
    const after = resolvePlanInput(detached, [{ ...doubles, archived: true }]);
    const input = calculable(after);
    expect(input.mode === "oc" && input.bottomGas).toEqual(source.adHoc.gas);
    expect(after.cylinders[0]).toEqual(source.adHoc.cylinder);
    expect(input).toEqual(adHocBottom);
    expect(sourcesOf(tankSourceSignature(detached, [])).every((entry) => entry.tankId === null)).toBe(true);
  });

  it("resolves again when the diver re-selects a loaded cylinder or the record loads again", () => {
    const reselected: PlanDraft = { ...sourced, bottomGas: { ...sourced.bottomGas, cylinderId: spare.id } };
    const input = calculable(resolvePlanInput(reselected, [{ ...doubles, archived: true }, spare]));
    expect(input.mode === "oc" && input.bottomGas).toMatchObject({ id: "tank-air", name: "Air", cylinderId: spare.id });
    expect(input.cylinders[0]).toMatchObject({ id: spare.id, waterVolumeL: 12, currentPressureBar: 180 });
    expect(calculable(resolvePlanInput(sourced, [doubles])).cylinders[0]).toMatchObject({ id: doubles.id, waterVolumeL: 12 });
  });

  it("prefers a loaded record over a quarantined entry that reuses its id", () => {
    const resolved = resolvePlanInput(sourced, { readable: true, records: [doubles], quarantined: [{ id: doubles.id }] });
    expect(calculable(resolved).cylinders[0]).toMatchObject({ id: doubles.id });
  });

  it("reports every active gas with an unavailable source, including Cave and CCR bailout gases", () => {
    const bank: TankBankSnapshot = { readable: false, message: "Unable to read local storage." };
    const multi: PlanDraft = {
      ...sourced,
      decoGases: sourced.decoGases.map((gas) => ({ ...gas, cylinderId: "bank-deco" })),
    };
    const oc = resolvePlanInput(multi, bank, "cave");
    expect(oc.ok).toBe(false);
    expect(oc.unavailableSources.map((source) => [source.gasKey, source.reason])).toEqual([
      ["bottom", "unreadable"],
      ["deco-50", "unreadable"],
      ["deco-o2", "unreadable"],
    ]);
    expect(oc.diagnostics.map((item) => item.message.split(":")[0])).toEqual(["Bottom gas Tx18/45", "Deco gas EAN50", "Deco gas Oxygen"]);

    const ccr: PlanDraft = {
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      mode: "ccr",
      bailoutGases: DEFAULT_PLAN_DRAFT.bailoutGases.map((gas, index) => index === 1 ? { ...gas, cylinderId: "bank-stage" } : gas),
    };
    const bailout = resolvePlanInput(ccr, [doubles], "cave");
    expect(bailout.unavailableSources).toMatchObject([{ gasKey: "bailout-50", role: "bailout", reason: "missing" }]);
    expect(bailout.diagnostics[0]!.message).toMatch(/^Bailout gas EAN50 bailout: /);
  });

  it("ignores sources that take no part in the calculation", () => {
    const excluded: PlanDraft = {
      ...structuredClone(DEFAULT_PLAN_DRAFT),
      decoGases: DEFAULT_PLAN_DRAFT.decoGases.map((gas, index) => index === 0 ? { ...gas, cylinderId: "bank-gone", enabled: false } : gas),
      travelGas: { ...DEFAULT_PLAN_DRAFT.travelGas, cylinderId: "bank-gone" },
      diluent: { ...DEFAULT_PLAN_DRAFT.diluent, cylinderId: "bank-gone" },
    };
    expect(resolvePlanInput(excluded, []).ok).toBe(true);
    expect(resolvePlanInput({ ...excluded, travelGasEnabled: true }, []).unavailableSources.map((source) => source.gasKey)).toEqual(["travel"]);
    expect(resolvePlanInput({ ...sourced, gasPlanning: "gas-only" }, []).ok).toBe(true);
  });

  it("reads a Tank Bank result into a snapshot that keeps archived records and names an unreadable bank", () => {
    const archived = { ...doubles, archived: true };
    const loaded: StorageResult<readonly TankRecord[]> = { ok: true, value: [archived, spare], diagnostics: [] };
    const snapshot = tankBankSnapshot(loaded);
    expect(snapshot).toEqual({ readable: true, records: [archived, spare] });
    expect(selectableTanks(snapshot)).toEqual([spare]);
    expect(sourcesOf(tankSourceSignature(sourced, snapshot))[0]).toEqual({ gasKey: "bottom", tankId: doubles.id, revision: 3, active: true });

    const error = { code: "STORAGE_INVALID", key: "barefoot-dive:tank-bank", message: "Stored data failed runtime validation." } as const;
    const unreadable = tankBankSnapshot({ ok: false, error, diagnostics: [error] });
    expect(unreadable).toEqual({ readable: false, message: "Stored data failed runtime validation." });
    expect(selectableTanks(unreadable)).toEqual([]);
    expect(sourcesOf(tankSourceSignature(sourced, unreadable))[0]).toEqual({ gasKey: "bottom", tankId: doubles.id, revision: null, active: true });
    expect(tankBankSnapshot(undefined)).toEqual({ readable: false, message: "Local storage is unavailable." });
  });

  it("carries each quarantined record's id and name from the Tank Bank read into the snapshot", () => {
    const quarantined = (index: number, record: { readonly id?: string; readonly name?: string }) => ({
      code: "STORAGE_RECORD_QUARANTINED",
      key: "barefoot-dive:tank-bank",
      message: `Stored record ${index + 1} failed validation (gas.oxygen) and was quarantined unchanged.`,
      record: { index, ...record, fields: ["gas.oxygen"] },
    } as const);
    const read: StorageResult<readonly TankRecord[]> = {
      ok: true,
      value: [spare],
      diagnostics: [quarantined(0, { id: doubles.id, name: "Doubles 12 L" }), quarantined(2, {})],
    };
    const snapshot = tankBankSnapshot(read);
    expect(snapshot).toEqual({ readable: true, records: [spare], quarantined: [{ id: doubles.id, name: "Doubles 12 L" }, {}] });
    expect(resolvePlanInput(sourced, snapshot).unavailableSources).toMatchObject([{ reason: "quarantined", cylinderName: "Doubles 12 L" }]);
    expect(selectableTanks(snapshot)).toEqual([spare]);
  });
});

describe("one Tank Bank cylinder selected for several gases", () => {
  const record = (id: string, name: string, waterVolumeL: number, gas: Pick<TankRecord["gas"], "id" | "name" | "oxygen">): TankRecord => ({
    id,
    name,
    waterVolumeL: liters(waterVolumeL),
    workingPressureBar: barGauge(232),
    currentPressureBar: barGauge(232),
    minimumPressureBar: barGauge(35),
    gas: { ...gas, helium: fraction(0), role: "bottom" },
    maximumPPO2: barAbsolute(1.6),
    role: "bottom",
    revision: 1,
    archived: false,
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: "2026-09-25T00:00:00.000Z",
  });
  // Tank Bank's new-cylinder defaults; it names a record's gas id after the gas, so this one breathes "air".
  const newCylinder = record("bank-new", "New cylinder", 24, { id: "air", name: "Air", oxygen: fraction(0.21) });
  const stage = record("bank-stage", "Stage 11 L", 11, { id: "ean50", name: "EAN50", oxygen: fraction(0.5) });
  const bank = [newCylinder, stage];

  /** Selects `cylinderId` as the source of each draft gas in `keys`, in either breathing mode. */
  function withSource(draft: PlanDraft, keys: readonly string[], cylinderId: string | undefined): PlanDraft {
    const set = (gas: GasDraft): GasDraft => keys.includes(gas.key) ? { ...gas, cylinderId } : gas;
    return {
      ...draft,
      bottomGas: set(draft.bottomGas),
      travelGas: set(draft.travelGas),
      decoGases: draft.decoGases.map(set),
      diluent: set(draft.diluent),
      bailoutGases: draft.bailoutGases.map(set),
    };
  }
  const shared = withSource(DEFAULT_PLAN_DRAFT, ["bottom", "deco-o2"], newCylinder.id);
  const messages = (
    draft: PlanDraft,
    tankBank: TankBankSnapshot | readonly TankRecord[] = bank,
    environment?: DivePlanInput["environment"],
  ) => sharedTankSourceDiagnostics(draft, tankBank, environment).map((item) => item.message);

  it("names both gases and the record where the planner reports only a duplicated gas identifier", () => {
    expect(sharedTankSourceDiagnostics(shared, bank)).toEqual([{
      code: "TANK_SOURCE_SHARED",
      severity: "error",
      message: "Bottom gas Tx18/45 and deco gas Oxygen both use Tank Bank cylinder “New cylinder”. Choose another cylinder for one of them; a plan needs one cylinder per gas.",
      cylinderId: newCylinder.id,
    }]);

    // Resolution and domain validation are unchanged: both gases resolve to the record's own gas and to one
    // cylinder, and the planner rejects that input with the bare identifier message Plan used to show.
    const resolved = resolvePlanInput(shared, bank);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "plan-gas-deco-50", "air"]);
    expect(resolved.cylinders.map((cylinder) => cylinder.id)).toEqual([newCylinder.id, "plan-cylinder-deco-50"]);
    const result = calculateDivePlan(calculable(resolved));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([expect.objectContaining({ code: "GAS_ID_DUPLICATE", message: "Gas identifier air is duplicated.", field: "gases.2.id" })]);
  });

  it("names every gas on each shared record in plan order, in both breathing modes and in Cave", () => {
    expect(messages(withSource(DEFAULT_PLAN_DRAFT, ["bottom", "deco-50", "deco-o2"], newCylinder.id))).toEqual([
      "Bottom gas Tx18/45, deco gas EAN50 and deco gas Oxygen all use Tank Bank cylinder “New cylinder”. Choose another cylinder for all but one of them; a plan needs one cylinder per gas.",
    ]);
    const twoRecords = withSource(
      withSource({ ...DEFAULT_PLAN_DRAFT, travelGasEnabled: true }, ["deco-50", "deco-o2"], stage.id),
      ["bottom", "travel"],
      newCylinder.id,
    );
    expect(sharedTankSourceDiagnostics(twoRecords, bank).map((item) => [item.cylinderId, item.message])).toEqual([
      [newCylinder.id, "Bottom gas Tx18/45 and travel gas Travel air both use Tank Bank cylinder “New cylinder”. Choose another cylinder for one of them; a plan needs one cylinder per gas."],
      [stage.id, "Deco gas EAN50 and deco gas Oxygen both use Tank Bank cylinder “Stage 11 L”. Choose another cylinder for one of them; a plan needs one cylinder per gas."],
    ]);
    expect(messages(withSource({ ...DEFAULT_PLAN_DRAFT, mode: "ccr" }, ["diluent", "bailout-50"], newCylinder.id))).toEqual([
      "Diluent Tx18/45 diluent and bailout gas EAN50 bailout both use Tank Bank cylinder “New cylinder”. Choose another cylinder for one of them; a plan needs one cylinder per gas.",
    ]);
    expect(messages(shared, bank, "cave")).toEqual([
      "Bottom gas Tx18/45 and deco gas Oxygen both use Tank Bank cylinder “New cylinder”. Choose another cylinder for one of them; a cave plan needs one cylinder per gas.",
    ]);
  });

  it("lists every loaded record an active gas selects so each source control can name the other gases", () => {
    const draft = withSource(withSource(DEFAULT_PLAN_DRAFT, ["bottom"], newCylinder.id), ["deco-50"], stage.id);
    const [ean50, oxygen] = draft.decoGases as [GasDraft, GasDraft];
    expect(selectedTankSources(draft, bank)).toEqual([
      { record: newCylinder, gases: [draft.bottomGas] },
      { record: stage, gases: [ean50] },
    ]);
    expect(sharedTankSourceDiagnostics(draft, bank)).toEqual([]);
    expect(selectedTankSources(shared, bank)).toEqual([{ record: newCylinder, gases: [shared.bottomGas, shared.decoGases[1]] }]);

    expect(tankSourceOptionLabel(stage, [])).toBe("Stage 11 L · EAN50");
    expect(tankSourceOptionLabel(newCylinder, [draft.bottomGas])).toBe("New cylinder · Air · used by bottom gas Tx18/45");
    expect(tankSourceOptionLabel(newCylinder, [draft.bottomGas, ean50])).toBe("New cylinder · Air · used by bottom gas Tx18/45 and deco gas EAN50");
    expect(sharedTankSourceText([oxygen])).toBe("Deco gas Oxygen also uses this cylinder. Give each gas its own cylinder.");
    expect(sharedTankSourceText([draft.bottomGas, { ...ean50, name: " " }])).toBe(
      "Bottom gas Tx18/45 and deco gas Plan gas also use this cylinder. Give each gas its own cylinder.",
    );
  });

  it("ignores gases that take no part in the calculation and sources that do not load", () => {
    const withoutOxygen: PlanDraft = { ...shared, decoGases: shared.decoGases.map((gas) => gas.key === "deco-o2" ? { ...gas, enabled: false } : gas) };
    expect(messages(withoutOxygen)).toEqual([]);
    expect(selectedTankSources(withoutOxygen, bank)).toEqual([{ record: newCylinder, gases: [shared.bottomGas] }]);

    const travel = withSource(DEFAULT_PLAN_DRAFT, ["bottom", "travel"], newCylinder.id);
    expect(messages(travel)).toEqual([]);
    expect(messages({ ...travel, travelGasEnabled: true })).toHaveLength(1);

    const loop = withSource(DEFAULT_PLAN_DRAFT, ["diluent", "bailout-bottom"], newCylinder.id);
    expect(messages(loop)).toEqual([]);
    expect(messages({ ...loop, mode: "ccr" })).toHaveLength(1);

    // Gas-only plans carry no cylinders, but Cave always plans with them.
    const gasOnly: PlanDraft = { ...shared, gasPlanning: "gas-only" };
    expect(messages(gasOnly)).toEqual([]);
    expect(resolvePlanInput(gasOnly, bank).gases.map((gas) => gas.id)).toEqual(["plan-gas-bottom", "plan-gas-deco-50", "plan-gas-deco-o2"]);
    expect(messages(gasOnly, bank, "cave")).toHaveLength(1);

    // A record that does not load is reported once per gas as an unavailable source, never as shared.
    const unloaded: readonly (TankBankSnapshot | readonly TankRecord[])[] = [
      [{ ...newCylinder, archived: true }, stage],
      [stage],
      { readable: true, records: [stage], quarantined: [{ id: newCylinder.id, name: "New cylinder" }] },
      { readable: false, message: "Stored data failed runtime validation." },
    ];
    for (const tankBank of unloaded) {
      expect(messages(shared, tankBank)).toEqual([]);
      expect(resolvePlanInput(shared, tankBank).unavailableSources.map((source) => source.gasKey)).toEqual(["bottom", "deco-o2"]);
    }
  });

  it("resolves and calculates once each gas has its own cylinder", () => {
    for (const separated of [
      withSource(shared, ["deco-o2"], undefined),
      withSource(shared, ["deco-o2"], stage.id),
      withSource(shared, ["bottom"], undefined),
    ]) {
      expect(sharedTankSourceDiagnostics(separated, bank)).toEqual([]);
      expect(calculateDivePlan(calculable(resolvePlanInput(separated, bank))).ok).toBe(true);
    }
  });
});

describe("gas-planning mode and switch-depth entry", () => {
  const tank: TankRecord = {
    id: "doubles",
    name: "Doubles",
    waterVolumeL: liters(24),
    workingPressureBar: barGauge(232),
    currentPressureBar: barGauge(210),
    gas: { id: "tank-tx2135", name: "Tx21/35", oxygen: fraction(0.21), helium: fraction(0.35), role: "bottom" },
    maximumPPO2: barAbsolute(1.2),
    revision: 1,
    createdAt: "2026-09-23T00:00:00.000Z",
    updatedAt: "2026-09-23T00:00:00.000Z",
  };

  it("carries a Tank Bank mix, name, and maximum PPO₂ into gas-only planning", () => {
    const draft: PlanDraft = { ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "doubles" } };
    const next = withGasPlanning(draft, "gas-only", [tank]);
    expect(next.gasPlanning).toBe("gas-only");
    expect(next.bottomGas).toMatchObject({ name: "Tx21/35", oxygenPercent: 21, heliumPercent: 35, maximumPPO2Bar: 1.2, cylinderId: "doubles" });
    const resolved = calculable(resolvePlanInput(next, [tank]));
    expect(resolved.gasOnly).toBe(true);
    expect(resolved.mode === "oc" && resolved.bottomGas).toMatchObject({ oxygen: 0.21, helium: 0.35, maximumPPO2: 1.2 });
    expect(next.decoGases).toEqual(draft.decoGases);
    expect(withGasPlanning(next, "cylinders", [tank])).toEqual({ ...next, gasPlanning: "cylinders" });
  });

  describe("a copy of what a cylinder had", () => {
    const draft = withGasPlanning({ ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "doubles" } }, "gas-only", [tank]);
    const { key } = draft.bottomGas;
    const now = { ...tank, gas: { ...tank.gas, name: "Tx18/45", oxygen: fraction(0.18), helium: fraction(0.45) } };
    const lower = { ...tank, maximumPPO2: barAbsolute(1.1) };
    const states = (of: PlanDraft, tanks: readonly TankRecord[] | undefined, doubt = new Set<string>()) => staleCopies(of, tanks, doubt).map(({ state }) => state);

    it("asks when it is not what Tank Bank has now, and when nobody can tell", () => {
      expect(states(draft, [tank])).toEqual([]);
      expect(states(draft, [{ ...tank, gas: { ...tank.gas, name: "Other" }, currentPressureBar: barGauge(50) }])).toEqual([]);
      expect(states(draft, [now])).toEqual(["changed"]);
      expect(states(draft, [{ ...lower, archived: true }])).toEqual(["changed"]);
      expect(states(draft, [])).toEqual(["gone"]);
      expect(states(draft, undefined)).toEqual(["unknown"]);
      expect(states(draft, [tank], new Set([tank.id]))).toEqual(["in-doubt"]);
      expect(states(withKeptCopy(draft, key), [])).toEqual([]);
      expect(withKeptCopy(draft, key).bottomGas.cylinderId).toBe(tank.id);
    });

    it("still asks after one value was typed, and does not keep the name of another mix", () => {
      const typed = { ...draft, bottomGas: withTyped(draft.bottomGas, "heliumPercent", 0) };
      expect(typed.bottomGas).toMatchObject({ name: "O₂ 21%", oxygenPercent: 21 });
      expect(states(typed, [{ ...tank, gas: { ...tank.gas, name: "EAN36", oxygen: fraction(0.36), helium: fraction(0) } }])).toEqual(["changed"]);
      // Back digit by digit to what it was, it has its own name again, and no name of a mix in between.
      const through = (values: readonly number[]) => values.reduce((gas, value) => withTyped(gas, "heliumPercent", value), draft.bottomGas).name;
      expect([through([3]), through([3, 0]), through([3, 0, 1]), through([3, 0, 1, 35])]).toEqual(["Tx21/3", "O₂ 21%", "Tx21/1", "Tx21/35"]);
      // Also after the diver kept the plan's own values.
      const kept = withKeptCopy({ ...draft, bottomGas: withTyped(draft.bottomGas, "heliumPercent", 0) }, key);
      expect(states(kept, [now])).toEqual([]);
      expect(withTyped(kept.bottomGas, "heliumPercent", 35).name).toBe("Tx21/35");
      expect(withTyped(withTyped(kept.bottomGas, "name", "Mine"), "heliumPercent", 35).name).toBe("Mine");
      // A typed name is the diver's.
      const named = withTyped(withTyped(draft.bottomGas, "name", "Left twin"), "oxygenPercent", 32);
      expect(named.name).toBe("Left twin");
      expect(states({ ...draft, bottomGas: withTyped(withTyped(typed.bottomGas, "oxygenPercent", 32), "maximumPPO2Bar", 1.3) }, [now])).toEqual([]);
    });

    it("stays one when the plan goes back to cylinders and has one of its own", () => {
      const cylinders = withGasPlanning(draft, "cylinders", [lower]);
      expect(states(cylinders, [lower])).toEqual([]);
      const adHoc = { ...cylinders, bottomGas: withTankSourceSelection(cylinders.bottomGas, undefined, [lower]) };
      expect(states(adHoc, [lower])).toEqual(["changed"]);
      expect(withCurrentGas(adHoc, key, lower).bottomGas).toMatchObject({ maximumPPO2Bar: 1.1, cylinderId: undefined });
      const started = draftFromCylinder(tank);
      expect(states({ ...started, bottomGas: withTankSourceSelection(started.bottomGas, undefined, [now]) }, [now])).toEqual(["changed"]);
    });

    it("gives way as a whole, for that gas only", () => {
      const both = { ...draft, diluent: { ...draft.diluent, ...draft.bottomGas, key: "diluent" } };
      const typed = { ...both, bottomGas: withTyped(draft.bottomGas, "maximumPPO2Bar", 1.45) };
      const taken = withCurrentGas(typed, key, { ...now, maximumPPO2: barAbsolute(1.1) });
      expect(taken.bottomGas).toMatchObject({ name: "Tx18/45", oxygenPercent: 18, heliumPercent: 45, maximumPPO2Bar: 1.1 });
      expect(taken.diluent).toEqual(both.diluent);
      expect(states(withCurrentGas(taken, key, lower), [now])).toEqual(["changed"]);
    });

    it("keeps the limit under question when another mix takes its place", () => {
      const mix = { name: "Best mix", oxygenPercent: 21, heliumPercent: 35 };
      for (const next of [applyGasToDraft(draft, mix), applyToolPlanPatch(draft, { kind: "best-mix", ...mix })]) {
        expect(states(next, [now])).toEqual([]);
        expect(states(next, [lower])).toEqual(["changed"]);
        expect(states({ ...next, gasPlanning: "cylinders" }, [lower])).toEqual(["changed"]);
      }
    });

    it("is named by its mix where the stored name states another, or there is none", () => {
      const named = (name: string, oxygen: number, helium = 0) => mixNameOf({ gas: { ...tank.gas, name, oxygen: fraction(oxygen), helium: fraction(helium) } });
      expect(named("EAN32", 0.21)).toBe("O₂ 21%");
      expect(named("Tx18/45", 0.21, 0.35)).toBe("Tx21/35");
      expect(named(" ", 0.21)).toBe("O₂ 21%");
      expect(named("EAN32", 0.318)).toBe("EAN32");
      expect(named("Air", 0.209)).toBe("Air");
      expect(named("Left deco", 0.5)).toBe("Left deco");
    });
  });

  it("leaves ad hoc gases and archived tanks untouched", () => {
    const archived = { ...tank, archived: true };
    const draft: PlanDraft = { ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "doubles" } };
    expect(withGasPlanning(draft, "gas-only", [archived]).bottomGas).toEqual(draft.bottomGas);
    expect(withGasPlanning(DEFAULT_PLAN_DRAFT, "gas-only", [tank]).bottomGas).toEqual(DEFAULT_PLAN_DRAFT.bottomGas);
  });

  it.each([
    [20, "imperial", 6],
    [19.7, "imperial", 6],
    [10, "imperial", 3],
    [0, "imperial", 0],
    [30, "imperial", 9],
  ] as const)("snaps %d ft to the %d m stop grid", (value, units, expected) => {
    expect(switchDepthToCanonical(value, units)).toBe(expected);
  });

  it("keeps depths away from the grid and all metric entries exact", () => {
    expect(switchDepthToCanonical(15, "imperial")).toBeCloseTo(15 / 3.280839895, 9);
    expect(switchDepthToCanonical(5.9, "metric")).toBe(5.9);
    expect(switchDepthToCanonical(6, "metric")).toBe(6);
  });
});

describe("Tank Bank records whose gases share an identifier", () => {
  // Tank Bank names a new record's gas after the gas ("Air" is `air`), and Duplicate copies it.
  const bankRecord = (id: string, name: string, overrides: Partial<TankRecord> = {}): TankRecord => ({
    id,
    name,
    waterVolumeL: liters(24),
    workingPressureBar: barGauge(232),
    currentPressureBar: barGauge(210),
    minimumPressureBar: barGauge(35),
    gas: { id: "air", name: "Air", oxygen: fraction(0.21), helium: fraction(0), role: "bottom" },
    maximumPPO2: barAbsolute(1.4),
    role: "bottom",
    revision: 1,
    archived: false,
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: "2026-09-25T00:00:00.000Z",
    ...overrides,
  });
  const ean50 = { id: "ean50", name: "EAN50", oxygen: fraction(0.5), helium: fraction(0), role: "deco" } as const;
  const backGas = bankRecord("bank-back-gas", "Back gas");
  const pony = bankRecord("bank-pony", "Pony", { waterVolumeL: liters(3) });

  /** Selects a Tank Bank record, by draft gas key, as the cylinder source of each listed gas. */
  function withSources(draft: PlanDraft, sources: Readonly<Record<string, string>>): PlanDraft {
    const set = (gas: PlanDraft["bottomGas"]) => sources[gas.key] === undefined ? gas : { ...gas, cylinderId: sources[gas.key] };
    return {
      ...structuredClone(draft),
      bottomGas: set(draft.bottomGas),
      travelGas: set(draft.travelGas),
      decoGases: draft.decoGases.map(set),
      diluent: set(draft.diluent),
      bailoutGases: draft.bailoutGases.map(set),
    };
  }
  const ponyDraft = withSources(DEFAULT_PLAN_DRAFT, { bottom: backGas.id, "deco-o2": pony.id });
  // The pony in the EAN50 slot: from its 21 m switch depth it ties with the back gas on every rank but the identifier.
  const ponyAt21 = withSources(DEFAULT_PLAN_DRAFT, { bottom: backGas.id, "deco-50": pony.id });
  /** The cylinders a calculated plan breathes from, in gas-ledger order. */
  function breathedCylinders(draft: PlanDraft, bank: readonly TankRecord[]): readonly (string | undefined)[] {
    const plan = calculateDivePlan(calculable(resolvePlanInput(draft, bank)));
    if (!plan.ok) throw new Error(plan.errors.map((item) => item.code).join(", "));
    return plan.value.gasLedger.map((item) => item.cylinderId);
  }

  it("gives a later record's gas its own identifier, and each cylinder that gas as its snapshot", () => {
    const resolved = resolvePlanInput(ponyDraft, [backGas, pony]);
    const input = calculable(resolved);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "plan-gas-deco-50", "air~2"]);
    expect(resolved.cylinders.map((cylinder) => cylinder.id)).toEqual([backGas.id, "plan-cylinder-deco-50", pony.id]);
    resolved.gases.forEach((gas, index) => {
      expect(gas.cylinderId).toBe(resolved.cylinders[index]!.id);
      expect(resolved.cylinders[index]!.gas).toEqual(gas);
    });
    expect(resolved.gases[2]).toMatchObject({ name: "Air", oxygen: 0.21, helium: 0, role: "deco", switchDepthM: 6 });
    // Validation used to reject this input with GAS_ID_DUPLICATE at gases.2.id, naming neither gas nor cylinder.
    const plan = calculateDivePlan(input);
    if (!plan.ok) throw new Error(plan.errors.map((item) => item.code).join(", "));
    expect(plan.errors ?? []).toEqual([]);
    expect(pony.gas.id).toBe("air");
  });

  it("changes nothing but the repeated identifier, and nothing at all when identifiers differ", () => {
    const renamed = resolvePlanInput(ponyDraft, [backGas, pony]);
    // Exactly the input a Tank Bank whose pony already carried `air~2` resolves to, byte for byte.
    const alreadyDistinct = resolvePlanInput(ponyDraft, [backGas, { ...pony, gas: { ...pony.gas, id: "air~2" } }]);
    expect(JSON.stringify(renamed)).toBe(JSON.stringify(alreadyDistinct));
    const unique = resolvePlanInput(ponyDraft, [backGas, { ...pony, gas: { ...pony.gas, id: "pony-air" } }]);
    expect(unique.gases.map((gas) => gas.id)).toEqual(["air", "plan-gas-deco-50", "pony-air"]);
    // A record that takes no part in the calculation takes no identifier either.
    const excluded = withSources(ponyDraft, {});
    const off = resolvePlanInput({ ...excluded, decoGases: excluded.decoGases.map((gas) => gas.key === "deco-o2" ? { ...gas, enabled: false } : gas) }, [backGas, pony]);
    expect(off.gases.map((gas) => gas.id)).toEqual(["air", "plan-gas-deco-50"]);
    // Gas-only plans take no Tank Bank source, so selecting two records with one identifier changes nothing.
    const gasOnly = resolvePlanInput({ ...ponyDraft, gasPlanning: "gas-only" }, [backGas, pony]);
    expect(JSON.stringify(gasOnly)).toBe(JSON.stringify(resolvePlanInput({ ...DEFAULT_PLAN_DRAFT, gasPlanning: "gas-only" }, [])));
  });

  it("charges each cylinder for its own gas when identical mixes from two records are both breathed", () => {
    const stage = bankRecord("bank-stage", "EAN50 stage", { waterVolumeL: liters(11), gas: ean50, maximumPPO2: barAbsolute(1.6), role: "deco" });
    const copy = bankRecord("bank-stage-copy", "EAN50 stage copy", { waterVolumeL: liters(11), gas: ean50, maximumPPO2: barAbsolute(1.6), role: "deco" });
    const [deco50, oxygen] = DEFAULT_PLAN_DRAFT.decoGases;
    // The copy is listed second but switched to deeper, so both stages are breathed.
    const draft = withSources({
      ...DEFAULT_PLAN_DRAFT,
      decoGases: [{ ...deco50!, switchDepthM: 15 }, { ...deco50!, key: "deco-50-copy", switchDepthM: 21 }, oxygen!],
    }, { "deco-50": stage.id, "deco-50-copy": copy.id });
    const resolved = resolvePlanInput(draft, [stage, copy]);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["plan-gas-bottom", "ean50", "ean50~2", "plan-gas-deco-o2"]);
    const plan = calculateDivePlan(calculable(resolved));
    if (!plan.ok) throw new Error(plan.errors.map((item) => item.code).join(", "));
    // The copy is breathed from 21 m; the first-listed stage wins the tie between identical mixes once it is eligible at 15 m.
    const firstUse = (gasId: string) => plan.value.segments.find((segment) => segment.gasId === gasId);
    expect(firstUse("ean50~2")?.startDepthM).toBe(21);
    expect(firstUse("ean50")?.startDepthM).toBe(15);
    const entry = (cylinderId: string) => plan.value.gasLedger.find((item) => item.cylinderId === cylinderId);
    expect(entry(stage.id)).toMatchObject({ gasId: "ean50", cylinderName: "EAN50 stage" });
    expect(entry(copy.id)).toMatchObject({ gasId: "ean50~2", cylinderName: "EAN50 stage copy" });
    expect(entry(stage.id)!.totalUsedL).toBeGreaterThan(0);
    expect(entry(copy.id)!.totalUsedL).toBeGreaterThan(0);
    const control = calculateDivePlan(calculable(resolvePlanInput(draft, [stage, { ...copy, gas: { ...ean50, id: "ean50~2" } }])));
    expect(control.ok && control.value.gasLedger).toEqual(plan.value.gasLedger);
    expect(control.ok && control.value.segments).toEqual(plan.value.segments);
  });

  it("gives the first-listed gas the tie between identical mixes, so an unused pony stays full", () => {
    const resolved = resolvePlanInput(ponyAt21, [backGas, pony]);
    const [back, ponyGas] = resolved.gases;
    expect([back!.id, ponyGas!.id]).toEqual(["air", "air~2"]);
    // The pony is switch-eligible from 21 m and loses to the back gas on the identifier alone.
    expect(isSwitchEligible(ponyGas!, meters(21), calculable(resolved))).toBe(true);
    expect(compareGasPreference(back!, ponyGas!)).toBeLessThan(0);
    expect(breathedCylinders(ponyAt21, [backGas, pony])).toEqual([backGas.id, "plan-cylinder-deco-o2"]);
  });

  it("characterizes the remaining limitation: identical mixes whose identifiers already differ tie by identifier", () => {
    // Nothing is renamed when the stored identifiers already differ, and `air` sorts before `back-gas-air`,
    // so the same rig switches to the 3 L pony at its 21 m switch depth and charges it.
    const renamedBack = { ...backGas, gas: { ...backGas.gas, id: "back-gas-air" } };
    expect(breathedCylinders(ponyAt21, [renamedBack, pony])).toEqual([backGas.id, pony.id, "plan-cylinder-deco-o2"]);
  });

  it("keeps one identifier per record, so one record selected for two gases is still rejected", () => {
    const draft = withSources(DEFAULT_PLAN_DRAFT, { bottom: backGas.id, "deco-50": backGas.id, "deco-o2": pony.id });
    const resolved = resolvePlanInput(draft, [backGas, pony]);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "air", "air~2"]);
    expect(resolved.cylinders.map((cylinder) => cylinder.id)).toEqual([backGas.id, pony.id]);
    const plan = calculateDivePlan(calculable(resolved));
    expect(plan.ok ? [] : plan.errors.map((item) => [item.code, item.field])).toEqual([["GAS_ID_DUPLICATE", "gases.1.id"]]);
  });

  it("renames a record's gas, never an ad hoc gas, when the two share an identifier", () => {
    // A gas named "Plan gas bottom" in Tank Bank gets the ad hoc bottom gas's identifier.
    const stage = bankRecord("bank-stage", "Stage", { gas: { ...ean50, id: "plan-gas-bottom" }, maximumPPO2: barAbsolute(1.6) });
    const resolved = resolvePlanInput(withSources(DEFAULT_PLAN_DRAFT, { "deco-50": stage.id }), [stage]);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["plan-gas-bottom", "plan-gas-bottom~2", "plan-gas-deco-o2"]);
    expect(resolved.cylinders[1]!.gas.id).toBe("plan-gas-bottom~2");
    expect(calculateDivePlan(calculable(resolved)).ok).toBe(true);
    // A record listed first is renamed too when a later ad hoc gas has its identifier, so that ad hoc gas wins a tie.
    const bottom = bankRecord("bank-bottom", "Bottom", { gas: { ...backGas.gas, id: "plan-gas-deco-50" } });
    const first = resolvePlanInput(withSources(DEFAULT_PLAN_DRAFT, { bottom: bottom.id }), [bottom]);
    expect(first.gases.map((gas) => gas.id)).toEqual(["plan-gas-deco-50~2", "plan-gas-deco-50", "plan-gas-deco-o2"]);
    expect(calculateDivePlan(calculable(first)).ok).toBe(true);
  });

  it("never repeats an identifier, even one stored with a suffix Tank Bank does not write", () => {
    // Tank Bank's gas-name slug has no `~`, but a hand-edited record could already carry `air~2`.
    const [first, second] = [bankRecord("bank-first", "First"), bankRecord("bank-second", "Second")];
    const suffixed = bankRecord("bank-suffixed", "Suffixed", { gas: { ...backGas.gas, id: "air~2" } });
    const draft = withSources(DEFAULT_PLAN_DRAFT, { bottom: first.id, "deco-50": second.id, "deco-o2": suffixed.id });
    const resolved = resolvePlanInput(draft, [first, second, suffixed]);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "air~2", "air~2~2"]);
    expect([...resolved.gases].sort(compareGasPreference)).toEqual(resolved.gases);
    expect(calculateDivePlan(calculable(resolved)).ok).toBe(true);
  });

  it("numbers later records in plan order, zero-padded so identifier order is plan order", () => {
    const stages = Array.from({ length: 10 }, (_, index) =>
      bankRecord(`bank-stage-${index + 1}`, `Stage ${index + 1}`, { gas: ean50, maximumPPO2: barAbsolute(1.6) }));
    const decoGases = stages.map((stage, index) => ({ ...DEFAULT_PLAN_DRAFT.decoGases[0]!, key: `deco-${index + 1}`, cylinderId: stage.id }));
    const resolved = resolvePlanInput({ ...structuredClone(DEFAULT_PLAN_DRAFT), decoGases }, stages);
    const stageGases = resolved.gases.slice(1);
    expect(stageGases.map((gas) => gas.id)).toEqual(["ean50", "ean50~02", "ean50~03", "ean50~04", "ean50~05", "ean50~06", "ean50~07", "ean50~08", "ean50~09", "ean50~10"]);
    expect(stageGases.map((gas) => gas.cylinderId)).toEqual(stages.map((stage) => stage.id));
    // The planner breaks the tie between identical mixes by identifier, which is now plan order.
    expect([...stageGases].sort(compareGasPreference)).toEqual(stageGases);
  });

  it("plans a CCR air diluent with an air bailout from another record and charges the bailout cylinder", () => {
    const diluent = bankRecord("bank-diluent", "Diluent 3 L", { waterVolumeL: liters(3), role: "diluent" });
    const bailout = bankRecord("bank-bailout", "Bailout 11 L", { waterVolumeL: liters(11), role: "bailout" });
    const draft = withSources({ ...DEFAULT_PLAN_DRAFT, mode: "ccr" }, { diluent: diluent.id, "bailout-bottom": bailout.id });
    const resolved = resolvePlanInput(draft, [diluent, bailout]);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "air~2", "plan-gas-bailout-50"]);
    const plan = calculateDivePlan(calculable(resolved));
    if (!plan.ok) throw new Error(plan.errors.map((item) => item.code).join(", "));
    const bailoutLedger = plan.value.bailoutPlan?.gasLedger ?? [];
    expect(bailoutLedger.find((item) => item.cylinderId === bailout.id)).toMatchObject({ gasId: "air~2", cylinderName: "Bailout 11 L" });
    expect(bailoutLedger.find((item) => item.cylinderId === bailout.id)!.totalUsedL).toBeGreaterThan(0);
    expect(bailoutLedger.some((item) => item.cylinderId === diluent.id)).toBe(false);

    // Dil-out: the dedicated bailout still comes before the diluent for the identical mix, by role, not identifier.
    const dilOut = calculateDivePlan(calculable(resolvePlanInput({ ...draft, diluentBailout: true, diluentPreBailoutUseL: 100 }, [diluent, bailout])));
    if (!dilOut.ok) throw new Error(dilOut.errors.map((item) => item.code).join(", "));
    expect(dilOut.value.bailoutPlan?.segments.find((segment) => segment.kind === "gas-switch")?.gasId).toBe("air~2");
  });

  it("offers Cave both cylinders and breathes the second one after the back gas is lost", () => {
    const stage = bankRecord("bank-stage", "Stage 11 L", { waterVolumeL: liters(11), role: "stage" });
    const initial = createInitialCaveWorkspaceSession().draft;
    const draft = withSources({ ...initial, decoGases: [{ ...initial.decoGases[0]!, switchDepthM: 18 }] }, { bottom: backGas.id, "deco-50": stage.id });
    const resolved = resolvePlanInput(draft, [backGas, stage], "cave");
    const dive = calculable(resolved);
    expect(resolved.gases.map((gas) => gas.id)).toEqual(["air", "air~2"]);
    const input: CavePlanInput = {
      mode: "oc",
      dive,
      route: [{
        id: "route-1",
        startDepthM: meters(0),
        endDepthM: meters(18),
        durationSeconds: seconds(300),
        distanceM: meters(60),
        propulsion: "fins",
        accessibleCylinderIds: resolved.cylinders.map((cylinder) => cylinder.id),
      }],
      reserve: dive.reservePolicy,
      scenarios: [{ kind: "oc-lost-gas", targetLegId: "route-1" }],
    };
    const result = calculateCavePlan(input);
    if (!result.ok) throw new Error(result.errors.map((item) => item.code).join(", "));
    const used = (ledger: CavePlanResult["gasLedger"], cylinderId: string) => ledger.find((item) => item.cylinderId === cylinderId)?.totalUsedL ?? 0;
    // Back gas wins the tie on the route; with it lost, the exit is breathed from the stage.
    expect(used(result.value.base.gasLedger, backGas.id)).toBeGreaterThan(0);
    expect(used(result.value.base.gasLedger, stage.id)).toBe(0);
    const lost = result.value.scenarios[0]!.plan!.gasLedger;
    expect(lost.find((item) => item.cylinderId === stage.id)).toMatchObject({ gasId: "air~2" });
    expect(used(lost, backGas.id)).toBeGreaterThan(0);
    expect(used(lost, stage.id)).toBeGreaterThan(0);
  });
});

describe("hidden inputs and Tank Bank source tracking", () => {
  const bankTank = (revision: number, switchDepthM?: number): TankRecord => ({
    id: "o2-stage",
    name: "O₂ stage",
    waterVolumeL: liters(7),
    workingPressureBar: barGauge(200),
    currentPressureBar: barGauge(200),
    gas: { id: "bank-o2", name: "Oxygen", oxygen: fraction(1), helium: fraction(0), role: "deco", ...(switchDepthM === undefined ? {} : { switchDepthM: meters(switchDepthM) }) },
    maximumPPO2: barAbsolute(1.6),
    revision,
    createdAt: "2026-09-24T00:00:00.000Z",
    updatedAt: "2026-09-24T00:00:00.000Z",
  });

  it("drops a hidden bottom-gas switch depth when no travel gas is in use", () => {
    const draft: PlanDraft = { ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, switchDepthM: 30 } };
    const withoutTravel = resolvePlanInput(draft, []);
    const input = calculable(withoutTravel);
    expect(input.mode === "oc" && "switchDepthM" in input.bottomGas).toBe(false);
    const bottomCylinder = withoutTravel.cylinders.find((cylinder) => cylinder.id === withoutTravel.gases[0]!.cylinderId);
    expect(bottomCylinder && "switchDepthM" in bottomCylinder.gas).toBe(false);
    const withTravel = calculable(resolvePlanInput({ ...draft, travelGasEnabled: true }, []));
    expect(withTravel.mode === "oc" && withTravel.bottomGas.switchDepthM).toBe(30);
  });

  it("drops a Tank Bank switch depth on the bottom gas when no travel gas is in use", () => {
    const tank = { ...bankTank(1, 6), id: "bank-bottom" };
    const draft: PlanDraft = { ...DEFAULT_PLAN_DRAFT, bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: tank.id } };
    const input = calculable(resolvePlanInput(draft, [tank]));
    expect(input.mode === "oc" && "switchDepthM" in input.bottomGas).toBe(false);
  });

  it("compares Tank Bank sources only for gases the calculation used", () => {
    const draft: PlanDraft = {
      ...DEFAULT_PLAN_DRAFT,
      decoGases: [DEFAULT_PLAN_DRAFT.decoGases[0]!, { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, cylinderId: "o2-stage" }],
    };
    const excluded: PlanDraft = { ...draft, decoGases: [draft.decoGases[0]!, { ...draft.decoGases[1]!, enabled: false }] };
    const changed = (before: PlanDraft, after: PlanDraft, tanksAfter = [bankTank(1)]) =>
      tankSourcesChanged(tankSourceSignature(before, [bankTank(1)]), tankSourceSignature(after, tanksAfter));
    // Switching a Tank Bank gas or the travel gas on or off is an ordinary edit.
    expect(changed(draft, excluded)).toBe(false);
    expect(changed(excluded, draft)).toBe(false);
    expect(changed(draft, { ...draft, travelGasEnabled: true })).toBe(false);
    // A new revision of a cylinder the calculation used is a change.
    expect(changed(draft, draft, [bankTank(2)])).toBe(true);
    // A new revision of a switched-off gas's cylinder is not, and switching that gas back on
    // recalculates with the cylinder as it is now.
    expect(changed(excluded, excluded, [bankTank(2)])).toBe(false);
    expect(changed(excluded, draft, [bankTank(2)])).toBe(false);
    // Choosing a Tank Bank cylinder for a gas in use, detaching it, or leaving gas-only planning is a change.
    const adHoc: PlanDraft = { ...draft, decoGases: [draft.decoGases[0]!, { ...draft.decoGases[1]!, cylinderId: undefined }] };
    expect(changed(adHoc, draft)).toBe(true);
    expect(changed(draft, adHoc)).toBe(true);
    expect(changed({ ...draft, gasPlanning: "gas-only" }, draft)).toBe(true);
    // One stage sourcing a CCR bailout gas and an OC deco gas: switching modes after the stage was
    // revised is a change, because the calculation used that record; without a revision it is not.
    const stageBoth: PlanDraft = {
      ...draft,
      mode: "ccr",
      bailoutGases: [{ ...draft.bailoutGases[0]!, cylinderId: "o2-stage" }, ...draft.bailoutGases.slice(1)],
    };
    const ocWithStage: PlanDraft = { ...stageBoth, mode: "oc" };
    expect(changed(stageBoth, ocWithStage, [bankTank(2)])).toBe(true);
    expect(changed(stageBoth, ocWithStage)).toBe(false);
    // Values that are not source signatures compare as strings.
    expect(tankSourcesChanged("source-a", "source-a")).toBe(false);
    expect(tankSourcesChanged("source-a", "source-b")).toBe(true);
  });
});

describe("withGasIncluded", () => {
  it("switches a deco gas and a bailout gas off and on without touching other fields", () => {
    const offDeco = withGasIncluded(DEFAULT_PLAN_DRAFT, "deco-o2", false);
    expect(offDeco.decoGases.map((gas) => ({ key: gas.key, enabled: gas.enabled }))).toEqual([
      { key: "deco-50", enabled: undefined },
      { key: "deco-o2", enabled: false },
    ]);
    expect(offDeco.bailoutGases).toEqual(DEFAULT_PLAN_DRAFT.bailoutGases);
    expect(offDeco.bottomGas).toEqual(DEFAULT_PLAN_DRAFT.bottomGas);
    expect(offDeco.depthM).toBe(DEFAULT_PLAN_DRAFT.depthM);

    const onDeco = withGasIncluded(offDeco, "deco-o2", true);
    expect(onDeco.decoGases[1]).toMatchObject({ key: "deco-o2", enabled: true });

    const ccr = { ...DEFAULT_PLAN_DRAFT, mode: "ccr" as const };
    const offBailout = withGasIncluded(ccr, "bailout-50", false);
    expect(offBailout.bailoutGases.map((gas) => ({ key: gas.key, enabled: gas.enabled }))).toEqual([
      { key: "bailout-bottom", enabled: undefined },
      { key: "bailout-50", enabled: false },
    ]);
    expect(offBailout.decoGases).toEqual(ccr.decoGases);
    expect(withGasIncluded(offBailout, "bailout-50", true).bailoutGases[1]).toMatchObject({
      key: "bailout-50",
      enabled: true,
    });
  });

  it("treats an unknown key as a no-op", () => {
    expect(withGasIncluded(DEFAULT_PLAN_DRAFT, "missing-gas", false)).toBe(DEFAULT_PLAN_DRAFT);
  });
});

describe("reviewStaysOpen", () => {
  it.each([
    ["current", true],
    ["updating", true],
    ["needs-attention", true],
    ["draft", false],
    ["source-changed", false],
    ["source-unavailable", false],
    ["cylinder-shared", false],
  ] as const)("%s → %s", (status, expected) => {
    expect(reviewStaysOpen(status)).toBe(expected);
  });
});

describe("reviewGasDisplayName", () => {
  const tank: TankRecord = {
    id: "bank-o2",
    name: "Stage",
    waterVolumeL: liters(11.1),
    workingPressureBar: barGauge(207),
    currentPressureBar: barGauge(200),
    gas: { id: "analyzed-o2", name: "Analyzed oxygen", oxygen: fraction(1), helium: fraction(0), role: "deco" },
    maximumPPO2: barAbsolute(1.6),
    role: "deco",
    revision: 1,
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("uses the Tank Bank gas name when the selected record loads, matching Setup", () => {
    const draft = { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, name: "Oxygen", cylinderId: tank.id };
    expect(reviewGasDisplayName(draft, [tank])).toBe("Analyzed oxygen");
  });

  it("falls back to the draft name when there is no source, or the record is archived", () => {
    const draft = { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, name: "Oxygen" };
    expect(reviewGasDisplayName(draft, [tank])).toBe("Oxygen");
    expect(reviewGasDisplayName({ ...draft, cylinderId: tank.id }, [{ ...tank, archived: true }])).toBe("Oxygen");
    expect(reviewGasDisplayName({ ...draft, name: "   " }, [])).toBe("Plan gas");
  });

  it("uses the draft name in a gas-only plan, which ignores Tank Bank sources as Setup does", () => {
    const draft = { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, name: "EAN80", cylinderId: tank.id };
    expect(reviewGasDisplayName(draft, [tank], true)).toBe("EAN80");
    expect(reviewGasDisplayName(draft, [tank], false)).toBe("Analyzed oxygen");
  });
});

describe("withTankSourceSelection", () => {
  const oxygenStage = (revision = 1, switchDepthM: number | null = 6): TankRecord => ({
    id: "o2-stage",
    name: "Oxygen stage",
    waterVolumeL: liters(11.1),
    workingPressureBar: barGauge(207),
    currentPressureBar: barGauge(200),
    gas: {
      id: "oxygen",
      name: "Oxygen",
      oxygen: fraction(1),
      helium: fraction(0),
      role: "deco",
      ...(switchDepthM === null ? {} : { switchDepthM: meters(switchDepthM) }),
    },
    maximumPPO2: barAbsolute(1.6),
    role: "deco",
    revision,
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  it("copies a deco or bailout record's switch depth into the draft", () => {
    const deco = DEFAULT_PLAN_DRAFT.decoGases[1]!;
    expect(deco.switchDepthM).toBe(6);
    const fromDefault = withTankSourceSelection({ ...deco, switchDepthM: 21 }, "o2-stage", [oxygenStage(1, 6)]);
    expect(fromDefault).toMatchObject({ cylinderId: "o2-stage", switchDepthM: 6 });

    const bailout = DEFAULT_PLAN_DRAFT.bailoutGases[0]!;
    expect(bailout.switchDepthM).toBeUndefined();
    expect(withTankSourceSelection(bailout, "o2-stage", [oxygenStage(1, 6)])).toMatchObject({
      cylinderId: "o2-stage",
      switchDepthM: 6,
    });
  });

  it("leaves the draft switch depth when the record has none, and when detaching", () => {
    const deco = { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, switchDepthM: 21 };
    expect(withTankSourceSelection(deco, "o2-stage", [oxygenStage(1, null)])).toMatchObject({
      cylinderId: "o2-stage",
      switchDepthM: 21,
    });
    expect(withTankSourceSelection({ ...deco, cylinderId: "o2-stage" }, undefined, [oxygenStage()])).toMatchObject({
      cylinderId: undefined,
      switchDepthM: 21,
    });
  });

  it("materializes an inherited switch depth before moving to a record without one or detaching", () => {
    const previous = oxygenStage(1, 6);
    const next = { ...oxygenStage(1, null), id: "spare-stage", name: "Spare stage" };
    const inherited = { ...DEFAULT_PLAN_DRAFT.bailoutGases[0]!, cylinderId: previous.id, switchDepthM: undefined };

    expect(withTankSourceSelection(inherited, next.id, [previous, next])).toMatchObject({
      cylinderId: next.id,
      switchDepthM: 6,
    });
    expect(withTankSourceSelection(inherited, undefined, [previous, next])).toMatchObject({
      cylinderId: undefined,
      switchDepthM: 6,
    });
  });

  it("uses the newly selected record's switch depth after materializing the previous one", () => {
    const previous = oxygenStage(1, 6);
    const next = { ...oxygenStage(1, 9), id: "spare-stage", name: "Spare stage" };
    const inherited = { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, cylinderId: previous.id, switchDepthM: undefined };

    expect(withTankSourceSelection(inherited, next.id, [previous, next])).toMatchObject({
      cylinderId: next.id,
      switchDepthM: 9,
    });
  });

  it("does not change switch depth for bottom gas; after selection the plan owns the value", () => {
    const bottom = DEFAULT_PLAN_DRAFT.bottomGas;
    expect(withTankSourceSelection(bottom, "o2-stage", [oxygenStage(1, 6)]).switchDepthM).toBe(bottom.switchDepthM);
    const selected = withTankSourceSelection(
      { ...DEFAULT_PLAN_DRAFT.decoGases[1]!, switchDepthM: 21 },
      "o2-stage",
      [oxygenStage(1, 6)],
    );
    expect(selected.switchDepthM).toBe(6);
    // Plan edits are plain draft writes; a later Tank Bank revision is not applied through this helper
    // unless the diver chooses the cylinder again. Detaching keeps the plan's value.
    const planEdited = { ...selected, switchDepthM: 9 };
    expect(withTankSourceSelection(planEdited, undefined, [oxygenStage(2, 6)])).toMatchObject({
      cylinderId: undefined,
      switchDepthM: 9,
    });
  });

  it("keeps the record's switch depth on detach when a deco or bailout gas had none of its own", () => {
    // The record gained its switch depth after selection, so Setup showed and planned the record's value.
    const bailout = { ...DEFAULT_PLAN_DRAFT.bailoutGases[0]!, cylinderId: "o2-stage" };
    expect(bailout.switchDepthM).toBeUndefined();
    expect(withTankSourceSelection(bailout, undefined, [oxygenStage(2, 6)])).toMatchObject({
      cylinderId: undefined,
      switchDepthM: 6,
    });
    const bottom = { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: "o2-stage", switchDepthM: undefined };
    expect(withTankSourceSelection(bottom, undefined, [oxygenStage(2, 6)]).switchDepthM).toBeUndefined();
  });
});

describe("Tank Bank switch depths reach only deco and bailout gases", () => {
  const stage: TankRecord = {
    id: "bo-stage",
    name: "Bailout stage",
    waterVolumeL: liters(11.1),
    workingPressureBar: barGauge(207),
    currentPressureBar: barGauge(200),
    gas: { id: "tx1845", name: "Tx18/45", oxygen: fraction(0.18), helium: fraction(0.45), role: "bailout", switchDepthM: meters(30) },
    maximumPPO2: barAbsolute(1.6),
    role: "bailout",
    revision: 1,
    archived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("does not give an OC bottom gas the record's switch depth as a hidden travel-to-bottom switch", () => {
    const draft = {
      ...DEFAULT_PLAN_DRAFT,
      travelGasEnabled: true,
      bottomGas: { ...DEFAULT_PLAN_DRAFT.bottomGas, cylinderId: stage.id, switchDepthM: undefined },
    };
    const input = calculable(resolvePlanInput(draft, [stage]));
    expect(input.mode === "oc" ? input.bottomGas.switchDepthM : "not oc").toBeUndefined();
    // As with the ad hoc gas, the missing travel-to-bottom switch is reported instead of planned around.
    const result = calculateDivePlan(input);
    expect(result.ok ? [] : result.errors.map((item) => item.code)).toContain("TRAVEL_SWITCH_DEPTH_INVALID");
  });

  it("does not give a CCR diluent the record's switch depth", () => {
    const draft = { ...DEFAULT_PLAN_DRAFT, mode: "ccr" as const, diluent: { ...DEFAULT_PLAN_DRAFT.diluent, cylinderId: stage.id } };
    const input = calculable(resolvePlanInput(draft, [stage]));
    expect(input.mode === "ccr" ? input.diluent.switchDepthM : "not ccr").toBeUndefined();
    expect(input.cylinders.find((cylinder) => cylinder.id === stage.id)?.gas.switchDepthM).toBeUndefined();
  });

  it("still gives a deco gas without its own switch depth the record's, as its Setup field shows", () => {
    const draft = {
      ...DEFAULT_PLAN_DRAFT,
      decoGases: [{ ...DEFAULT_PLAN_DRAFT.decoGases[0]!, cylinderId: stage.id, switchDepthM: undefined }],
    };
    const input = calculable(resolvePlanInput(draft, [stage]));
    expect(input.mode === "oc" ? input.decoGases[0]?.switchDepthM : "not oc").toBe(30);
  });
});
