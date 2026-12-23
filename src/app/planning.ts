import {
  AIR,
  DEFAULT_ENVIRONMENT,
  DEFAULT_PLANNER_SETTINGS,
  DEFAULT_RMV,
  DEFAULT_STOP_GRID_ID,
  STOP_GRID_PRESETS,
} from "../domain/defaults";
import type {
  Cylinder,
  Diagnostic,
  DivePlanInput,
  Gas,
  GasRole,
  PlannerConventionId,
  PlanningMode,
  ReservePolicy,
  StopGridId,
} from "../domain/types";
import { barAbsolute, barGauge, fraction, liters, litersPerMinute, meters, seconds } from "../domain/units";
import type { StorageResult, TankRecord } from "../storage";

export type GasDraft = {
  readonly key: string;
  readonly name: string;
  readonly oxygenPercent: number;
  readonly heliumPercent: number;
  readonly role: GasRole;
  readonly switchDepthM?: number;
  readonly cylinderId?: string;
  readonly waterVolumeL: number;
  readonly workingPressureBar: number;
  readonly currentPressureBar: number;
  readonly minimumPressureBar?: number;
  readonly maximumPPO2Bar: number;
  /** Deco and bailout gases can be excluded from a calculation without deleting them. Undefined means included. */
  readonly enabled?: boolean;
  /** What of these values was copied from a cylinder and not typed over since. */
  readonly copied?: CopiedGas;
};
/** `from`: the cylinder. It stays with the copy when the gas takes another cylinder, or none. */
export type CopiedGas = { readonly from: string } & Partial<Pick<GasDraft, "name" | "oxygenPercent" | "heliumPercent" | "maximumPPO2Bar">>;

export type ReserveDraft =
  | { readonly kind: "fixed"; readonly minimumPressureBar: number }
  | { readonly kind: "custom"; readonly reserveVolumeL: number }
  | { readonly kind: "rock-bottom"; readonly teamSize: number; readonly stressedRmvLpm: number }
  | { readonly kind: "thirds" }
  | { readonly kind: "sixths" };

export type PlanDraft = {
  readonly mode: PlanningMode;
  readonly depthM: number;
  readonly bottomTimeMinutes: number;
  readonly bottomGas: GasDraft;
  readonly travelGasEnabled: boolean;
  readonly travelGas: GasDraft;
  readonly decoGases: readonly GasDraft[];
  readonly diluent: GasDraft;
  readonly bailoutGases: readonly GasDraft[];
  /** High setpoint (bar absolute). */
  readonly setpointBar: number;
  /** Switch-up depth on descent. */
  readonly setpointActivationDepthM: number;
  /** Low setpoint breathed from the surface and after leaving the switch-down depth. */
  readonly lowSetpointBar: number;
  /** Switch-down depth on ascent; never shallower than where the high setpoint is achievable. */
  readonly setpointDeactivationDepthM: number;
  /** Dil-out: the diluent and its cylinder join the bailout gases. */
  readonly diluentBailout: boolean;
  /** Dil-out only: diver-entered diluent use before bailout, in surface litres. */
  readonly diluentPreBailoutUseL?: number;
  readonly bailoutTriggerMinutes?: number;
  /**
   * Open-water CCR only: bailout RMV phase. `"legacy"` omits `bailoutRmvMode` so the plan
   * keeps travel @ bailout SAC and stops @ bailout deco SAC.
   */
  readonly bailoutRmvMode: "legacy" | "static" | "bottom-deco" | "timed";
  /** Mode `"timed"`: minutes of bailout SAC after the trigger before bailout deco SAC. */
  readonly bailoutRmvSwitchMinutes: number;
  /** Minutes held at trigger depth after the OC switch, charged at bailout SAC. Default 0. */
  readonly problemSolvingTimeMinutes: number;
  readonly gfLowPercent: number;
  readonly gfHighPercent: number;
  readonly conventionId: PlannerConventionId;
  /** Stop-grid spacing: 3 m (default) or 10 ft. */
  readonly stopGridId: StopGridId;
  readonly bottomRmvLpm: number;
  readonly decoRmvLpm: number;
  readonly bailoutRmvLpm: number;
  readonly bailoutDecoRmvLpm: number;
  /**
   * Open-water OC only: charge the bottom RMV until the first stop (decoRmvFrom "first-stop").
   * Off keeps the engine 0.1.0 rule, the deco RMV from the end of bottom time.
   */
  readonly bottomRmvUntilFirstStop: boolean;
  readonly reserve: ReserveDraft;
  /** Cylinder accounting, or gas volumes only (open water; Cave always uses cylinders). */
  readonly gasPlanning: "cylinders" | "gas-only";
};

/**
 * What Plan and Cave could read from the Tank Bank. Records include archived cylinders so an
 * archived source is reported as archived rather than missing.
 */
export type TankBankSnapshot =
  | {
      readonly readable: true;
      readonly records: readonly TankRecord[];
      /** Stored records that failed validation and were quarantined instead of loaded. */
      readonly quarantined?: readonly { readonly id?: string; readonly name?: string }[];
    }
  | { readonly readable: false; readonly message: string };

/** Why a gas's selected Tank Bank cylinder cannot be used. */
export type TankSourceUnavailableReason = "archived" | "missing" | "quarantined" | "unreadable";

/** An active gas whose selected Tank Bank cylinder cannot be used. */
export type UnavailableTankSource = {
  readonly gasKey: string;
  readonly role: GasRole;
  readonly cylinderId: string;
  readonly reason: TankSourceUnavailableReason;
  /** Stored cylinder name, when the Tank Bank still reports one (archived or quarantined records). */
  readonly cylinderName?: string;
  /** Why the whole Tank Bank could not be read (reason `unreadable`). */
  readonly detail?: string;
  /** Exactly the gas and cylinder a calculation uses once this gas is detached to its ad hoc fields. */
  readonly adHoc: { readonly gas: Gas; readonly cylinder: Cylinder };
};

/**
 * A draft resolved against the Tank Bank. When any active gas's selected Tank Bank cylinder is
 * unavailable there is no input: nothing may be calculated until the diver chooses another
 * cylinder or detaches the gas. Its `gases` and `cylinders` then show each unavailable source as
 * the ad hoc gas and cylinder that detaching would use, for display only.
 */
export type ResolvedPlanInput = {
  readonly gases: readonly Gas[];
  readonly cylinders: readonly Cylinder[];
} & (
  | {
      readonly ok: true;
      readonly input: DivePlanInput;
      readonly unavailableSources: readonly [];
      readonly diagnostics: readonly [];
    }
  | {
      readonly ok: false;
      readonly input?: undefined;
      readonly unavailableSources: readonly UnavailableTankSource[];
      readonly diagnostics: readonly Diagnostic[];
    }
);

/**
 * Change the gas-planning mode. Gas-only plans read the mix from the draft, so a gas that was
 * sourced from a Tank Bank cylinder takes that cylinder's mix, name, and maximum PPO₂ with it.
 * The Tank Bank selection is kept so switching back to cylinders restores it. A source that does
 * not load has no mix to carry, so Plan offers gas-only planning only after every unavailable
 * source of an active gas is resolved.
 */
export function withGasPlanning(
  draft: PlanDraft,
  gasPlanning: PlanDraft["gasPlanning"],
  tanks: readonly TankRecord[],
): PlanDraft {
  if (gasPlanning !== "gas-only") return { ...draft, gasPlanning };
  return withEachGas({ ...draft, gasPlanning }, (gas) => {
    const tank = usableTank(tanks, gas);
    if (tank === undefined) return gas;
    return withCopyOf(gas, tank);
  });
}

const withCopyOf = (gas: GasDraft, tank: TankRecord): GasDraft => {
  const values = carriedFrom(tank);
  return { ...gas, ...values, copied: { from: tank.id, ...values } };
};

/** A cylinder's mix without its PPO₂ limit, which a plan's own cylinder does not take from it. */
export function copyOfMix(tank: TankRecord): Pick<GasDraft, "name" | "oxygenPercent" | "heliumPercent" | "copied"> {
  const { name, oxygenPercent, heliumPercent } = carriedFrom(tank);
  return { name, oxygenPercent, heliumPercent, copied: { from: tank.id, name, oxygenPercent, heliumPercent } };
}

/** One gas takes all that the cylinder has now, as the notice shows it: also in place of what was typed. */
export function withCurrentGas(draft: PlanDraft, gasKey: string, tank: TankRecord): PlanDraft {
  return withEachGas(draft, (gas) => (gas.key === gasKey ? withCopyOf(gas, tank) : gas));
}

/** Only the cylinder's name for its mix, which a changed mix is named from. Undefined once the diver named the gas. */
export function nameOfCopy({ copied }: GasDraft): CopiedGas | undefined {
  return copied?.name === undefined ? undefined : { from: copied.from, name: copied.name };
}

/** The diver answers for this copy: its values are the plan's own from now on. */
export function withKeptCopy(draft: PlanDraft, gasKey: string): PlanDraft {
  return withEachGas(draft, (gas) => (gas.key === gasKey ? { ...gas, copied: nameOfCopy(gas) } : gas));
}

/** What of a gas is still a copy once another mix is put in its place: the PPO₂ limit. */
export function copiedBesideMix({ copied }: GasDraft): CopiedGas | undefined {
  return copied?.maximumPPO2Bar === undefined ? undefined : { from: copied.from, maximumPPO2Bar: copied.maximumPPO2Bar };
}

/** A copy the plan calculates with that is not what Tank Bank has now. "unknown": Tank Bank cannot be read. */
export type StaleCopy = { readonly gas: GasDraft; readonly from: string } & ({ readonly state: "in-doubt" | "gone" | "unknown" } | { readonly state: "changed"; readonly tank: TankRecord });

/**
 * The copies that need the diver before anything is calculated. Compared each time, whoever changed
 * the cylinder and however the app heard of it, so no change is missed and none reaches the plan by
 * itself. A gas that reads a cylinder uses no copy.
 */
export function staleCopies(draft: PlanDraft, tanks: readonly TankRecord[] | undefined, inDoubt: { readonly has: (id: string) => boolean }): readonly StaleCopy[] {
  return activeGasDrafts(draft).flatMap((gas): readonly StaleCopy[] => {
    const { cylinderId, copied } = gas;
    if (copied === undefined || (draft.gasPlanning !== "gas-only" && cylinderId)) return [];
    const kept = (["oxygenPercent", "heliumPercent", "maximumPPO2Bar"] as const).filter((name) => copied[name] !== undefined);
    if (kept.length === 0) return [];
    const { from } = copied;
    if (inDoubt.has(from)) return [{ gas, from, state: "in-doubt" }];
    if (tanks === undefined) return [{ gas, from, state: "unknown" }];
    const tank = tanks.find(({ id }) => id === from);
    if (tank === undefined) return [{ gas, from, state: "gone" }];
    // A name alone changes nothing that is calculated.
    const now = carriedFrom(tank);
    return kept.some((name) => copied[name] !== now[name]) ? [{ gas, from, state: "changed", tank }] : [];
  });
}

/** A gas with one value typed. The rest stays a copy. A copied name goes with the mix it was copied with. */
export function withTyped<K extends keyof GasDraft>(gas: GasDraft, key: K, value: GasDraft[K]): GasDraft {
  const next = { ...gas, [key]: value };
  if (gas.copied === undefined) return next;
  const copied = { ...gas.copied };
  delete copied[key as "name"];
  if ((key !== "oxygenPercent" && key !== "heliumPercent") || copied.name === undefined) return { ...next, copied };
  // From the cylinder's own name each time, so that a mix typed back to what it was has it again.
  return { ...next, name: nameOfMix(copied.name, next.oxygenPercent, next.heliumPercent), copied };
}

const usableTank = (tanks: readonly TankRecord[], { cylinderId }: GasDraft): TankRecord | undefined =>
  cylinderId ? tanks.find((candidate) => candidate.id === cylinderId && !candidate.archived) : undefined;

/** The mix a gas name states, such as EAN32, Tx18/45, or Air. */
function statedMix(name: string): readonly [oxygen: number, helium: number] | undefined {
  const text = name.trim();
  if (/^air$/i.test(text)) return [21, 0];
  const trimix = /^(?:tx|trimix)\s*(\d+)\s*\/\s*(\d+)$/i.exec(text);
  if (trimix) return [Number(trimix[1]), Number(trimix[2])];
  const nitrox = /^(?:eanx?|nx|nitrox|o₂|o2)\s*(\d+)\s*%?$/i.exec(text);
  return nitrox ? [Number(nitrox[1]), 0] : undefined;
}

/** The name, unless there is none or it states another mix: then the mix itself. */
function nameOfMix(name: string, oxygenPercent: number, heliumPercent: number): string {
  const stated = statedMix(name);
  const fits = stated === undefined || (Math.abs(stated[0] - oxygenPercent) < 1.01 && Math.abs(stated[1] - heliumPercent) < 1.01);
  if (name.trim() && fits) return name.trim();
  return heliumPercent > 0 ? `Tx${Math.round(oxygenPercent)}/${Math.round(heliumPercent)}` : `O₂ ${Math.round(oxygenPercent)}%`;
}

/** What a plan calls the cylinder's gas. */
export const mixNameOf = ({ gas: { name, oxygen, helium } }: Pick<TankRecord, "gas">): string => nameOfMix(name, oxygen * 100, helium * 100);

function carriedFrom(tank: TankRecord) {
  const percent = (value: number) => Math.round(value * 100 * 1e6) / 1e6;
  const [oxygen, helium] = [percent(tank.gas.oxygen), percent(tank.gas.helium)];
  return {
    name: mixNameOf(tank),
    oxygenPercent: oxygen,
    heliumPercent: helium,
    maximumPPO2Bar: tank.maximumPPO2,
  };
}

const withEachGas = (draft: PlanDraft, change: (gas: GasDraft) => GasDraft): PlanDraft => ({
  ...draft,
  bottomGas: change(draft.bottomGas),
  travelGas: change(draft.travelGas),
  decoGases: draft.decoGases.map(change),
  diluent: change(draft.diluent),
  bailoutGases: draft.bailoutGases.map(change),
});

/** Gas-only planning applies to open-water plans only; Cave always plans with cylinders. */
export function isGasOnlyPlan(draft: PlanDraft, environment: DivePlanInput["environment"] = "open-water"): boolean {
  return environment !== "cave" && draft.gasPlanning === "gas-only";
}

/** Default stop increment (3 m); Tank Bank switch-depth entry uses this when no plan draft is in scope. */
export const PLAN_STOP_INCREMENT_M: number = DEFAULT_PLANNER_SETTINGS.stopIncrementM;

/** Stop increment for the draft's selected grid; entered switch depths align to this. */
export function planStopIncrementM(draft: Pick<PlanDraft, "stopGridId">): number {
  return STOP_GRID_PRESETS[draft.stopGridId].stopIncrementM;
}

/**
 * Switch the plan's stop grid. Last-stop-aligned deco/bailout switches and CCR setpoint depths
 * move with the last stop (6 m ↔ 20 ft). Travel-to-bottom, bottom, and diluent switch depths are
 * exact and never remapped onto the stop grid. Default remains 3 m.
 */
export function withStopGrid(draft: PlanDraft, stopGridId: StopGridId): PlanDraft {
  if (draft.stopGridId === stopGridId) return draft;
  const previousLastStopM = STOP_GRID_PRESETS[draft.stopGridId].lastStopDepthM;
  const next = STOP_GRID_PRESETS[stopGridId];
  const remapDepth = (depthM: number): number =>
    Math.abs(depthM - previousLastStopM) <= 1e-9 ? next.lastStopDepthM : depthM;
  const remapStopAlignedGas = (gas: GasDraft): GasDraft => {
    if (gas.role !== "deco" && gas.role !== "bailout") return gas;
    if (gas.switchDepthM === undefined) return gas;
    const switchDepthM = remapDepth(gas.switchDepthM);
    return switchDepthM === gas.switchDepthM ? gas : { ...gas, switchDepthM };
  };
  return {
    ...draft,
    stopGridId,
    setpointActivationDepthM: remapDepth(draft.setpointActivationDepthM),
    setpointDeactivationDepthM: remapDepth(draft.setpointDeactivationDepthM),
    decoGases: draft.decoGases.map(remapStopAlignedGas),
    bailoutGases: draft.bailoutGases.map(remapStopAlignedGas),
  };
}

/** One gas's Tank Bank source in a `tankSourceSignature`. */
type TankSourceEntry = {
  readonly gasKey: string;
  /** The selected Tank Bank record, or null for ad hoc values and gas-only plans. */
  readonly tankId: string | null;
  /** The record's revision while it loads, otherwise null. */
  readonly revision: number | null;
  /** Whether the gas takes part in the calculation. */
  readonly active: boolean;
};

/**
 * The Tank Bank source and revision of every gas the mode can source, including an excluded deco or
 * bailout gas and a travel gas that is switched off, with whether each takes part in the calculation.
 * Compare two signatures with `tankSourcesChanged`.
 */
export function tankSourceSignature(
  draft: PlanDraft,
  tankBank: TankBankSnapshot | readonly TankRecord[],
  environment: DivePlanInput["environment"] = "open-water",
): string {
  const gasOnly = isGasOnlyPlan(draft, environment);
  const bank = snapshotOf(tankBank);
  const tanks = bank.readable ? bank.records : [];
  const active = new Set(activeGasDrafts(draft).map((gas) => gas.key));
  const sourceableDrafts = draft.mode === "oc"
    ? [draft.bottomGas, draft.travelGas, ...draft.decoGases]
    : [draft.diluent, ...draft.bailoutGases];
  return JSON.stringify(sourceableDrafts.map((gas): TankSourceEntry => {
    const tankId = gasOnly ? null : gas.cylinderId ?? null;
    const tank = tankId === null ? undefined : tanks.find((candidate) => candidate.id === tankId);
    return { gasKey: gas.key, tankId, revision: tank?.revision ?? null, active: active.has(gas.key) };
  }));
}

function sourceEntries(signature: string): readonly TankSourceEntry[] | undefined {
  try {
    const parsed: unknown = JSON.parse(signature);
    return Array.isArray(parsed) ? parsed as TankSourceEntry[] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a Tank Bank source changed between a calculation's `tankSourceSignature` and the current one.
 * Only what the calculation used is compared: a gas switched on or off is an ordinary edit, and a Tank
 * Bank change to the cylinder of a gas the calculation did not use cannot supersede its result. A gas
 * that takes part in both with another source or a new revision is a change, and so is a record the
 * calculation used that now takes part at another revision under a different gas, as after switching
 * between OC and CCR with one stage sourcing a gas in each. Values that are not source signatures
 * compare as plain strings.
 */
export function tankSourcesChanged(calculated: string, current: string): boolean {
  const before = sourceEntries(calculated);
  const after = sourceEntries(current);
  if (!before || !after) return calculated !== current;
  const used = before.filter((entry) => entry.active);
  const usedGases = new Map(used.map((entry) => [entry.gasKey, entry] as const));
  const usedRecords = new Map(used.flatMap((entry) => entry.tankId === null ? [] : [[entry.tankId, entry.revision] as const]));
  return after.some((entry) => {
    if (!entry.active) return false;
    const earlier = usedGases.get(entry.gasKey);
    if (earlier !== undefined && (earlier.tankId !== entry.tankId || earlier.revision !== entry.revision)) return true;
    return entry.tankId !== null && usedRecords.has(entry.tankId) && usedRecords.get(entry.tankId) !== entry.revision;
  });
}

const gasDraft = (
  key: string,
  name: string,
  oxygenPercent: number,
  heliumPercent: number,
  role: GasRole,
  overrides: Partial<GasDraft> = {},
): GasDraft => ({
  key,
  name,
  oxygenPercent,
  heliumPercent,
  role,
  waterVolumeL: role === "bottom" || role === "diluent" ? 24 : 11,
  workingPressureBar: 232,
  currentPressureBar: 210,
  minimumPressureBar: 35,
  maximumPPO2Bar: role === "bottom" || role === "travel" || role === "diluent" ? 1.4 : 1.6,
  ...overrides,
});

export const DEFAULT_PLAN_DRAFT: PlanDraft = {
  mode: "oc",
  depthM: 40,
  bottomTimeMinutes: 25,
  bottomGas: gasDraft("bottom", "Tx18/45", 18, 45, "bottom"),
  travelGasEnabled: false,
  travelGas: gasDraft("travel", "Travel air", 21, 0, "travel"),
  decoGases: [
    gasDraft("deco-50", "EAN50", 50, 0, "deco", { switchDepthM: 21 }),
    gasDraft("deco-o2", "Oxygen", 100, 0, "deco", { switchDepthM: 6 }),
  ],
  diluent: gasDraft("diluent", "Tx18/45 diluent", 18, 45, "diluent", {
    waterVolumeL: 3,
    workingPressureBar: 200,
    currentPressureBar: 190,
  }),
  bailoutGases: [
    gasDraft("bailout-bottom", "Tx18/45 bailout", 18, 45, "bailout"),
    gasDraft("bailout-50", "EAN50 bailout", 50, 0, "bailout", { switchDepthM: 21 }),
  ],
  setpointBar: 1.3,
  setpointActivationDepthM: 6,
  lowSetpointBar: 0.7,
  setpointDeactivationDepthM: 6,
  diluentBailout: false,
  bailoutRmvMode: "legacy",
  bailoutRmvSwitchMinutes: 5,
  problemSolvingTimeMinutes: 0,
  gfLowPercent: 30,
  gfHighPercent: 70,
  conventionId: "barefoot-zhl16c-v1",
  stopGridId: DEFAULT_STOP_GRID_ID,
  bottomRmvLpm: 20,
  decoRmvLpm: 15,
  bailoutRmvLpm: 30,
  bailoutDecoRmvLpm: 20,
  bottomRmvUntilFirstStop: true,
  reserve: { kind: "fixed", minimumPressureBar: 35 },
  gasPlanning: "cylinders",
};

/** Gases that take part in the calculation: bottom/diluent, an enabled travel gas, and deco/bailout gases not switched off. */
export function activeGasDrafts(draft: PlanDraft): readonly GasDraft[] {
  const included = (gas: GasDraft) => gas.enabled !== false;
  return draft.mode === "oc"
    ? [draft.bottomGas, ...(draft.travelGasEnabled ? [draft.travelGas] : []), ...draft.decoGases.filter(included)]
    : [draft.diluent, ...draft.bailoutGases.filter(included)];
}

/**
 * Include or exclude a deco or bailout gas by key. Unknown keys are a no-op. Every other gas and
 * field is left untouched so Review and Setup share one draft update path.
 */
export function withGasIncluded(draft: PlanDraft, key: string, included: boolean): PlanDraft {
  const update = (gas: GasDraft): GasDraft => gas.key !== key ? gas : { ...gas, enabled: included };
  if (draft.decoGases.some((gas) => gas.key === key)) {
    return { ...draft, decoGases: draft.decoGases.map(update) };
  }
  if (draft.bailoutGases.some((gas) => gas.key === key)) {
    return { ...draft, bailoutGases: draft.bailoutGases.map(update) };
  }
  return draft;
}

/**
 * Display name for a Review Include switch, matching Setup's GasEditor: the selected non-archived
 * Tank Bank gas name when present, otherwise the draft name. A gas-only plan ignores Tank Bank
 * sources, so it always uses the draft name.
 */
export function reviewGasDisplayName(gas: GasDraft, tanks: readonly TankRecord[], gasOnly = false): string {
  const record = gasOnly || gas.cylinderId === undefined
    ? undefined
    : tanks.find((tank) => tank.id === gas.cylinderId && !tank.archived);
  return record ? mixNameOf(record) : gas.name.trim() || "Plan gas";
}

/**
 * Plan Review stays open through include-toggle recalculation and recoverable calculation failures.
 * Source and shared-cylinder states still return to Setup, where their controls live.
 */
export function reviewStaysOpen(status: string): boolean {
  return status === "current" || status === "updating" || status === "needs-attention";
}

/**
 * Apply a cylinder-source selection to a gas draft. Deco and bailout gases copy a Tank Bank
 * record's `switchDepthM` when the record has one. Before moving or detaching, a record-derived
 * depth that the draft still inherits is materialized, so a new record without one cannot make it
 * disappear. Other roles only change `cylinderId`. The plan owns the value after selection —
 * later Tank Bank edits do not call this.
 */
export function withTankSourceSelection(
  gas: GasDraft,
  cylinderId: string | undefined,
  tanks: readonly TankRecord[],
): GasDraft {
  const inherited = usesRecordSwitchDepth(gas) && gas.switchDepthM === undefined
    ? tanks.find((tank) => tank.id === gas.cylinderId)?.gas.switchDepthM
    : undefined;
  const materialized = inherited === undefined ? gas : { ...gas, switchDepthM: inherited };
  if (cylinderId === undefined) {
    return { ...materialized, cylinderId: undefined };
  }
  const record = tanks.find((tank) => tank.id === cylinderId);
  if (!record) return { ...materialized, cylinderId };
  if (!usesRecordSwitchDepth(gas) || record.gas.switchDepthM === undefined) {
    return { ...materialized, cylinderId };
  }
  return { ...materialized, cylinderId, switchDepthM: record.gas.switchDepthM };
}

/** Gas-only: the draft's own mix and PPO₂ ceiling, with no cylinder or Tank Bank source. */
function resolveGasOnly(draft: GasDraft): Gas {
  return {
    id: `plan-gas-${draft.key}`,
    name: draft.name.trim() || "Plan gas",
    oxygen: fraction(draft.oxygenPercent / 100),
    helium: fraction(draft.heliumPercent / 100),
    role: draft.role,
    ...(draft.switchDepthM === undefined ? {} : { switchDepthM: meters(draft.switchDepthM) }),
    maximumPPO2: barAbsolute(draft.maximumPPO2Bar),
  };
}

/**
 * Plan and Cave's view of one Tank Bank read: every loaded record plus each quarantined record's
 * id and name, or why the bank could not be read.
 */
export function tankBankSnapshot(result: StorageResult<readonly TankRecord[]> | undefined): TankBankSnapshot {
  if (!result) return { readable: false, message: "Local storage is unavailable." };
  if (!result.ok) return { readable: false, message: result.error.message };
  const quarantined = result.diagnostics.flatMap((item) => item.code === "STORAGE_RECORD_QUARANTINED" && item.record
    ? [{ ...(item.record.id === undefined ? {} : { id: item.record.id }), ...(item.record.name === undefined ? {} : { name: item.record.name }) }]
    : []);
  return { readable: true, records: result.value, ...(quarantined.length > 0 ? { quarantined } : {}) };
}

const snapshotOf = (tankBank: TankBankSnapshot | readonly TankRecord[]): TankBankSnapshot =>
  "readable" in tankBank ? tankBank : { readable: true, records: tankBank };

/** Cylinders a gas can be sourced from: loaded, not archived. */
export function selectableTanks(tankBank: TankBankSnapshot): readonly TankRecord[] {
  return tankBank.readable ? tankBank.records.filter((record) => !record.archived) : [];
}

type TankSourceLookup =
  | { readonly kind: "ad-hoc" }
  | { readonly kind: "record"; readonly record: TankRecord }
  | { readonly kind: "unavailable"; readonly source: Pick<UnavailableTankSource, "cylinderId" | "reason" | "cylinderName" | "detail"> };

function lookupTankSource(draft: GasDraft, tankBank: TankBankSnapshot): TankSourceLookup {
  const cylinderId = draft.cylinderId;
  if (!cylinderId) return { kind: "ad-hoc" };
  if (!tankBank.readable) return { kind: "unavailable", source: { cylinderId, reason: "unreadable", detail: tankBank.message } };
  const record = tankBank.records.find((candidate) => candidate.id === cylinderId && !candidate.archived);
  if (record) return { kind: "record", record };
  const archived = tankBank.records.find((candidate) => candidate.id === cylinderId);
  if (archived) return { kind: "unavailable", source: { cylinderId, reason: "archived", cylinderName: archived.name } };
  const quarantined = tankBank.quarantined?.find((entry) => entry.id === cylinderId);
  if (quarantined) {
    return { kind: "unavailable", source: { cylinderId, reason: "quarantined", ...(quarantined.name ? { cylinderName: quarantined.name } : {}) } };
  }
  return { kind: "unavailable", source: { cylinderId, reason: "missing" } };
}

/** One sentence naming why a selected Tank Bank cylinder cannot be used. */
export function tankSourceUnavailableText(source: Pick<UnavailableTankSource, "reason" | "cylinderName" | "detail">): string {
  const named = source.cylinderName ? `“${source.cylinderName}”` : "The selected Tank Bank cylinder";
  switch (source.reason) {
    case "archived":
      return `${named} is archived in Tank Bank.`;
    case "quarantined":
      return `${named} failed validation and is quarantined in Tank Bank.`;
    case "missing":
      return "The selected Tank Bank cylinder is not in Tank Bank now.";
    case "unreadable":
      return `Tank Bank could not be read, so the selected cylinder cannot be loaded${source.detail ? `: ${source.detail}` : "."}`;
  }
}

const gasRoleLabel: Record<GasRole, string> = {
  bottom: "Bottom gas",
  travel: "Travel gas",
  deco: "Deco gas",
  bailout: "Bailout gas",
  diluent: "Diluent",
};

function unavailableSourceDiagnostic(source: UnavailableTankSource): Diagnostic {
  return {
    code: "TANK_SOURCE_UNAVAILABLE",
    severity: "error",
    message: `${gasRoleLabel[source.role]} ${source.adHoc.gas.name}: ${tankSourceUnavailableText(source)} Choose another cylinder or detach it to ad hoc values before calculating.`,
    cylinderId: source.cylinderId,
  };
}

/** A loaded Tank Bank record and the active gases that select it as their cylinder source, in plan order. */
export type SelectedTankSource = {
  readonly record: TankRecord;
  readonly gases: readonly GasDraft[];
};

/**
 * Every loaded Tank Bank record that an active gas selects, with the active gases that select it, in
 * plan order. Gas-only plans select no cylinders, and a selected record that does not load is an
 * unavailable source instead.
 */
export function selectedTankSources(
  draft: PlanDraft,
  tankBank: TankBankSnapshot | readonly TankRecord[],
  environment: DivePlanInput["environment"] = "open-water",
): readonly SelectedTankSource[] {
  if (isGasOnlyPlan(draft, environment)) return [];
  const bank = snapshotOf(tankBank);
  const selected = new Map<string, SelectedTankSource>();
  for (const gas of activeGasDrafts(draft)) {
    const source = lookupTankSource(gas, bank);
    if (source.kind !== "record") continue;
    selected.set(source.record.id, { record: source.record, gases: [...(selected.get(source.record.id)?.gases ?? []), gas] });
  }
  return [...selected.values()];
}

/** A gas as Tank Bank source messages name it, in lower case: "deco gas EAN50". */
export function gasSourceLabel(gas: Pick<GasDraft, "role" | "name">): string {
  return `${gasRoleLabel[gas.role].toLowerCase()} ${gas.name.trim() || "Plan gas"}`;
}

const listText = (items: readonly string[]) => items.length < 2
  ? items.join("")
  : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Why one Tank Bank record cannot supply several gases, naming the gases (`gasSourceLabel`, in plan
 * order) and the record. Plan's `TANK_SOURCE_SHARED` and Cave's `ROUTE_CYLINDER_SHARED` errors share it.
 */
export function sharedTankSourceMessage(
  gasLabels: readonly string[],
  cylinderName: string,
  environment: DivePlanInput["environment"] = "open-water",
): string {
  const both = gasLabels.length === 2;
  return sentence(`${listText(gasLabels)} ${both ? "both" : "all"} use Tank Bank cylinder “${cylinderName}”. Choose another cylinder for ${both ? "one of them" : "all but one of them"}; ${environment === "cave" ? "a cave plan" : "a plan"} needs one cylinder per gas.`);
}

/**
 * One blocking error per loaded Tank Bank record selected for more than one active gas. Every such gas
 * resolves to the record's own gas and cylinder, so the input would carry one gas identifier twice,
 * which domain validation rejects as `GAS_ID_DUPLICATE` without naming the record. The message names
 * the gases and the record instead; nothing may be calculated until each gas has its own cylinder.
 */
export function sharedTankSourceDiagnostics(
  draft: PlanDraft,
  tankBank: TankBankSnapshot | readonly TankRecord[],
  environment: DivePlanInput["environment"] = "open-water",
): readonly Diagnostic[] {
  return selectedTankSources(draft, tankBank, environment)
    .filter((source) => source.gases.length > 1)
    .map(({ record, gases }): Diagnostic => ({
      code: "TANK_SOURCE_SHARED",
      severity: "error",
      message: sharedTankSourceMessage(gases.map(gasSourceLabel), record.name, environment),
      cylinderId: record.id,
    }));
}

/** A Tank Bank record as a gas's cylinder-source control lists it, naming any other active gas that selects it. */
export function tankSourceOptionLabel(
  record: Pick<TankRecord, "name" | "gas">,
  otherGases: readonly Pick<GasDraft, "role" | "name">[],
): string {
  const label = `${record.name} · ${record.gas.name}`;
  return otherGases.length === 0 ? label : `${label} · used by ${listText(otherGases.map(gasSourceLabel))}`;
}

/** Why a gas's selected Tank Bank record cannot be calculated while other active gases select it too. */
export function sharedTankSourceText(otherGases: readonly Pick<GasDraft, "role" | "name">[]): string {
  return sentence(`${listText(otherGases.map(gasSourceLabel))} also ${otherGases.length === 1 ? "uses" : "use"} this cylinder. Give each gas its own cylinder.`);
}

/** Deco and bailout gases are the only ones whose switch depth a Tank Bank record can supply. */
function usesRecordSwitchDepth(draft: Pick<GasDraft, "role">): boolean {
  return draft.role === "deco" || draft.role === "bailout";
}

function bankGasAndCylinder(draft: GasDraft, bankCylinder: TankRecord): { gas: Gas; cylinder: Cylinder } {
  // Any record can supply any gas, so a record's stored switch depth reaches only a deco or bailout
  // gas without its own, where the Setup field shows it. A bottom, travel, or diluent gas taking a
  // deco or bailout record never inherits a switch depth it does not show.
  const { switchDepthM: recordSwitchDepthM, ...recordGas } = bankCylinder.gas;
  const switchDepthM = draft.switchDepthM !== undefined
    ? meters(draft.switchDepthM)
    : usesRecordSwitchDepth(draft) ? recordSwitchDepthM : undefined;
  const gas: Gas = {
    ...recordGas,
    name: mixNameOf(bankCylinder),
    role: draft.role,
    ...(switchDepthM === undefined ? {} : { switchDepthM }),
    cylinderId: bankCylinder.id,
  };
  return {
    gas,
    cylinder: {
      ...bankCylinder,
      gas,
      role: bankCylinder.role ?? draft.role,
    },
  };
}

/** The draft's own gas and cylinder fields: an ad hoc gas, or what detaching a Tank Bank source uses. */
function adHocGasAndCylinder(draft: GasDraft): { gas: Gas; cylinder: Cylinder } {
  const gas: Gas = {
    id: `plan-gas-${draft.key}`,
    name: draft.name.trim() || "Plan gas",
    oxygen: fraction(draft.oxygenPercent / 100),
    helium: fraction(draft.heliumPercent / 100),
    role: draft.role,
    ...(draft.switchDepthM === undefined ? {} : { switchDepthM: meters(draft.switchDepthM) }),
    cylinderId: `plan-cylinder-${draft.key}`,
  };
  return {
    gas,
    cylinder: {
      id: gas.cylinderId!,
      name: `${gas.name} cylinder`,
      waterVolumeL: liters(draft.waterVolumeL),
      workingPressureBar: barGauge(draft.workingPressureBar),
      currentPressureBar: barGauge(draft.currentPressureBar),
      ...(draft.minimumPressureBar === undefined
        ? {}
        : { minimumPressureBar: barGauge(draft.minimumPressureBar) }),
      gas,
      maximumPPO2: barAbsolute(draft.maximumPPO2Bar),
      role: draft.role,
      revision: 1,
    },
  };
}

/** An active gas as resolved, with the Tank Bank record it was taken from, if any. */
type ResolvedGas = { readonly gas: Gas; readonly cylinder?: Cylinder; readonly recordId?: string };

/**
 * Gives gases from different Tank Bank records different identifiers. A record's gas identifier
 * comes from its gas name ("Air" is `air`) and Duplicate copies it, so two records can share one.
 * The gas ledger and the planner find a gas, and through it its cylinder, by identifier, which is
 * why validation rejects a repeated one (`GAS_ID_DUPLICATE`).
 *
 * The first gas in plan order keeps the shared identifier; a later record's gas becomes
 * `<identifier>~2`, `~3`, and so on, zero-padded to one width within a plan. An identifier changes
 * only when an ad hoc gas or an earlier gas in plan order already has it, so every input that was
 * already valid, having no repeated identifier, resolves exactly as before. The planner
 * and the cave layer break a tie between identical mixes by identifier, and each suffixed identifier
 * sorts after the one before it, so among gases that shared an identifier the first listed wins a
 * tie. Ad hoc identifiers (`plan-gas-<key>`) never change: a record's gas that repeats one is
 * renamed instead. All gases taken from one record keep one identifier, so a record selected for
 * several gases is still rejected. A renamed gas is also its cylinder's gas snapshot, so the
 * assignment still matches.
 */
function withDistinctTankGasIds(resolved: readonly ResolvedGas[]): readonly ResolvedGas[] {
  const taken = new Set(resolved.flatMap((item) => item.recordId === undefined ? [item.gas.id] : []));
  const width = String(resolved.length).length;
  const idByRecord = new Map<string, string>();
  return resolved.map((item) => {
    if (item.recordId === undefined || !item.cylinder) return item;
    let id = idByRecord.get(item.recordId);
    if (id === undefined) {
      id = item.gas.id;
      for (let copy = 2; taken.has(id); copy += 1) id = `${item.gas.id}~${String(copy).padStart(width, "0")}`;
      taken.add(id);
      idByRecord.set(item.recordId, id);
    }
    if (id === item.gas.id) return item;
    const gas: Gas = { ...item.gas, id };
    return { ...item, gas, cylinder: { ...item.cylinder, gas } };
  });
}

function reservePolicy(draft: ReserveDraft): ReservePolicy {
  switch (draft.kind) {
    case "fixed":
      return { kind: "fixed", minimumPressureBar: barGauge(draft.minimumPressureBar) };
    case "custom":
      return { kind: "custom", reserveVolumeL: liters(draft.reserveVolumeL) };
    case "rock-bottom":
      return {
        kind: "rock-bottom",
        teamSize: draft.teamSize,
        stressedRmvLpm: litersPerMinute(draft.stressedRmvLpm),
      };
    case "thirds":
      return { kind: "thirds" };
    case "sixths":
      return { kind: "sixths" };
  }
}

/** A gas without a switch depth, for both the gas and the cylinder snapshot that carries it. */
function withoutSwitchDepth(item: ResolvedGas): ResolvedGas {
  const gas: { -readonly [Key in keyof Gas]: Gas[Key] } = { ...item.gas };
  delete gas.switchDepthM;
  return item.cylinder ? { ...item, gas, cylinder: { ...item.cylinder, gas } } : { ...item, gas };
}

/**
 * Resolves the active gases against the Tank Bank. A gas whose selected Tank Bank cylinder is
 * archived, missing, quarantined, or unreadable is never replaced by its ad hoc fields: the
 * result carries an unavailable source instead of an input until the diver resolves it. Gases
 * from different records that share a gas identifier get distinct ones (`withDistinctTankGasIds`).
 */
export function resolvePlanInput(
  draft: PlanDraft,
  tankBank: TankBankSnapshot | readonly TankRecord[],
  environment: DivePlanInput["environment"] = "open-water",
): ResolvedPlanInput {
  const bank = snapshotOf(tankBank);
  const selectedDrafts = activeGasDrafts(draft);
  const gasOnly = isGasOnlyPlan(draft, environment);
  const unavailableSources: UnavailableTankSource[] = [];
  const resolvedDrafts = withDistinctTankGasIds(selectedDrafts.map((item): ResolvedGas => {
    if (gasOnly) return { gas: resolveGasOnly(item) };
    const source = lookupTankSource(item, bank);
    if (source.kind === "record") return { ...bankGasAndCylinder(item, source.record), recordId: source.record.id };
    const adHoc = adHocGasAndCylinder(item);
    if (source.kind === "unavailable") unavailableSources.push({ gasKey: item.key, role: item.role, ...source.source, adHoc });
    return adHoc;
  }));
  // An OC bottom-gas switch depth is only the travel-to-bottom switch. Without a travel gas the
  // field is hidden, so a value kept from earlier, or stored on its Tank Bank record, must not
  // reach the calculation.
  const resolved = draft.mode === "oc" && !draft.travelGasEnabled && resolvedDrafts[0]?.gas.switchDepthM !== undefined
    ? [withoutSwitchDepth(resolvedDrafts[0]), ...resolvedDrafts.slice(1)]
    : resolvedDrafts;
  const gases = resolved.map((item) => item.gas);
  const cylinders = [...new Map(resolved.flatMap((item) => item.cylinder ? [[item.cylinder.id, item.cylinder] as const] : [])).values()];
  if (unavailableSources.length > 0) {
    return { ok: false, gases, cylinders, unavailableSources, diagnostics: unavailableSources.map(unavailableSourceDiagnostic) };
  }
  const shared = {
    environment,
    depthM: meters(draft.depthM),
    bottomTimeSeconds: seconds(draft.bottomTimeMinutes * 60),
    settings: {
      ...DEFAULT_PLANNER_SETTINGS,
      gfLow: fraction(draft.gfLowPercent / 100),
      gfHigh: fraction(draft.gfHighPercent / 100),
      conventionId: draft.conventionId,
      stopIncrementM: STOP_GRID_PRESETS[draft.stopGridId].stopIncrementM,
      lastStopDepthM: STOP_GRID_PRESETS[draft.stopGridId].lastStopDepthM,
    },
    environmentSettings: DEFAULT_ENVIRONMENT,
    cylinders,
    rmv: {
      ...DEFAULT_RMV,
      bottomLpm: litersPerMinute(draft.bottomRmvLpm),
      decoLpm: litersPerMinute(draft.decoRmvLpm),
      bailoutLpm: litersPerMinute(draft.bailoutRmvLpm),
      bailoutDecoLpm: litersPerMinute(draft.bailoutDecoRmvLpm),
    },
    reservePolicy: reservePolicy(draft.reserve),
    ...(gasOnly ? { gasOnly: true } : {}),
  } as const;
  const resolvedSources = { ok: true, gases, cylinders, unavailableSources: [], diagnostics: [] } as const;
  if (draft.mode === "oc") {
    return {
      ...resolvedSources,
      input: {
        ...shared,
        mode: "oc",
        bottomGas: gases[0] ?? AIR,
        ...(draft.travelGasEnabled && gases[1] ? { travelGas: gases[1] } : {}),
        decoGases: gases.slice(draft.travelGasEnabled ? 2 : 1),
        // Cave turn limits keep the engine 0.1.0 rule until they are reviewed with it.
        ...(draft.bottomRmvUntilFirstStop && environment === "open-water" ? { decoRmvFrom: "first-stop" as const } : {}),
      },
    };
  }
  return {
    ...resolvedSources,
    input: {
      ...shared,
      mode: "ccr",
      diluent: gases[0] ?? AIR,
      setpointBar: barAbsolute(draft.setpointBar),
      setpointActivationDepthM: meters(draft.setpointActivationDepthM),
      lowSetpointBar: barAbsolute(draft.lowSetpointBar),
      setpointDeactivationDepthM: meters(draft.setpointDeactivationDepthM),
      // New CCR plans hold min(high, max loop PPO₂ at depth) after the high setpoint is
      // active on ascent. Stored plans without this field keep leave-the-depth → low.
      ascentSetpointMode: "ambient-limited-high" as const,
      bailoutGases: gases.slice(1),
      ...(draft.diluentBailout
        ? {
            diluentBailout: true,
            ...(draft.diluentPreBailoutUseL === undefined ? {} : { diluentPreBailoutUseL: liters(draft.diluentPreBailoutUseL) }),
          }
        : {}),
      ...(draft.bailoutTriggerMinutes === undefined
        ? {}
        : { bailoutTriggerSecondsAtDepth: seconds(draft.bailoutTriggerMinutes * 60) }),
      // Cave keeps the engine 0.3.0 bailout ledger until the new modes have cave review.
      ...(environment === "open-water" && draft.bailoutRmvMode !== "legacy"
        ? {
            bailoutRmvMode: draft.bailoutRmvMode,
            ...(draft.bailoutRmvMode === "timed"
              ? { bailoutRmvSwitchSeconds: seconds(draft.bailoutRmvSwitchMinutes * 60) }
              : {}),
          }
        : {}),
      ...(environment === "open-water" && draft.problemSolvingTimeMinutes > 0
        ? { problemSolvingTimeSeconds: seconds(draft.problemSolvingTimeMinutes * 60) }
        : {}),
    },
  };
}

export function applyGasToDraft(
  draft: PlanDraft,
  nextGas: Pick<GasDraft, "name" | "oxygenPercent" | "heliumPercent">,
  cylinderId?: string,
): PlanDraft {
  const typedOver = (gas: GasDraft): GasDraft => ({ ...gas, ...nextGas, cylinderId, copied: copiedBesideMix(gas) });
  return draft.mode === "oc"
    ? { ...draft, bottomGas: typedOver(draft.bottomGas) }
    : { ...draft, diluent: typedOver(draft.diluent) };
}

export const resetPlanDraft = (): PlanDraft => structuredClone(DEFAULT_PLAN_DRAFT);
