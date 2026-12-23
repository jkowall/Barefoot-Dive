import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type Ref, type SetStateAction } from "react";
import { Callout, Checkbox, DeleteIcon, type StatusTone } from "barefoot-design";
import { calculateDivePlan } from "../engine/planner";
import type { Diagnostic, GasRole, PlannerConventionId, StopGridId } from "../domain/types";
import type { SavedPlansStore, TankBankStore, TankRecord } from "../storage";
import {
  CompletionNotice,
  FoldMark,
  FoldTitle,
  GasChip,
  PageHeader,
  Panel,
  SavePlanDialog,
  SegmentedControl,
  WarningList,
  WorkspaceStatusBadge,
  useFolds,
  type FoldProps,
  type Folds,
  type WarningItem,
} from "../ui";
import { ActionButton, DepthField, NumberField, OptionalNumberField, SelectField, TextField, ToggleField } from "./controls";
import { formatDiagnostic } from "./diagnosticText";
import {
  capacityLabel,
  capacityInputValue,
  capacityUnit,
  depthUnit,
  formatDepth,
  formatPressure,
  pressureInputStep,
  pressureInputToCanonical,
  pressureInputValue,
  pressureUnit,
  ratedCapacityFromCanonical,
  surfaceGasInputStep,
  surfaceGasInputToCanonical,
  surfaceGasInputValue,
  surfaceGasRateInputStep,
  surfaceGasRateInputToCanonical,
  surfaceGasRateInputValue,
  surfaceGasRateUnit,
  surfaceGasUnit,
  waterVolumeFromRatedCapacity,
  type UnitPreferences,
} from "./helpers";
import {
  isGasOnlyPlan,
  planStopIncrementM,
  resolvePlanInput,
  reviewGasDisplayName,
  reviewStaysOpen,
  selectableTanks,
  selectedTankSources,
  sharedTankSourceDiagnostics,
  sharedTankSourceText,
  tankBankSnapshot,
  tankSourceOptionLabel,
  tankSourceSignature,
  tankSourceUnavailableText,
  withGasIncluded,
  withGasPlanning,
  withStopGrid,
  withTankSourceSelection,
  mixNameOf,
  withTyped,
  type GasDraft,
  type PlanDraft,
  type ReserveDraft,
  type TankBankSnapshot,
  type UnavailableTankSource,
  nameOfCopy,
} from "./planning";
import { NO_PINNED, withPins, type PinnedTanks } from "./pinnedTanks";
import { PlanResultView, type ReviewGasSwitch } from "./PlanResultView";
import type { PlanWorkspaceSession, PlanWorkspaceView } from "./planWorkspace";
import { SYNC } from "./syncWords";
import { invalidateForUnavailableSource, workspaceStatus, type WorkspaceStatus } from "./workspaceStatus";

const diagnosticItems = (diagnostics: readonly Diagnostic[], units: UnitPreferences["depth"]): readonly WarningItem[] => diagnostics.map((item, index) => {
  const message = formatDiagnostic(item, units);
  return {
    id: `${item.code}-${index}`,
    message: item.field ? `${message} (${item.field})` : message,
    severity: item.severity,
  };
});

/** Every stored Tank Bank record, archived included, so an unavailable Plan or Cave source can say why. */
export function readTankBank(store?: TankBankStore, pins: PinnedTanks = NO_PINNED): TankBankSnapshot {
  const listed = store?.list();
  return tankBankSnapshot(listed?.ok ? { ...listed, value: withPins(listed.value, pins) } : listed);
}

/**
 * What one gas can choose from: every cylinder as it is now, and the one it has as the plan uses it.
 * The mix, the pressure, and the switch depth of a cylinder chosen now are then of one time.
 */
export function offeredTanks(own: string | undefined, inPlan: readonly TankRecord[], now: readonly TankRecord[]): readonly TankRecord[] {
  const used = inPlan.find((tank) => tank.id === own);
  if (used === undefined) return now;
  return now.some((tank) => tank.id === own) ? now.map((tank) => (tank.id === own ? used : tank)) : [...now, used];
}

/**
 * A gas whose selected Tank Bank cylinder cannot be used: why, and exactly the ad hoc values a
 * detach would calculate with. The cylinder fields stay read-only until the diver detaches.
 */
function UnavailableSourceNotice({ source, preferences, reserveKind, onDetach }: {
  readonly source: UnavailableTankSource;
  readonly preferences: UnitPreferences;
  readonly reserveKind?: ReserveDraft["kind"];
  readonly onDetach: () => void;
}) {
  const { gas, cylinder } = source.adHoc;
  const policyFraction = reserveKind === "thirds" ? 1 / 3 : reserveKind === "sixths" ? 2 / 3 : undefined;
  const enteredMinimumBar = cylinder.minimumPressureBar ?? 0;
  const minimumBar = policyFraction === undefined ? enteredMinimumBar : Math.max(cylinder.currentPressureBar * policyFraction, enteredMinimumBar);
  const values: readonly (readonly [string, string])[] = [
    ["Gas", gas.name],
    ["O₂", `${+(gas.oxygen * 100).toFixed(1)}%`],
    ["He", `${+(gas.helium * 100).toFixed(1)}%`],
    ["Capacity", `${capacityInputValue(cylinder.waterVolumeL, cylinder.workingPressureBar, preferences.cylinderCapacity).toFixed(1)} ${capacityUnit(preferences.cylinderCapacity)} ${preferences.cylinderCapacity === "imperial" ? "rated" : "water volume"}`],
    ["Working pressure", formatPressure(cylinder.workingPressureBar, preferences.pressure)],
    ["Starting pressure", formatPressure(cylinder.currentPressureBar, preferences.pressure)],
    [policyFraction === undefined ? "Cylinder minimum" : "Cylinder minimum (reserve policy)", formatPressure(minimumBar, preferences.pressure)],
    ["Cylinder max PPO₂", `${cylinder.maximumPPO2.toFixed(2)} bar`],
  ];
  return <Callout
    actions={<ActionButton onClick={onDetach} quiet small>Detach to ad hoc values</ActionButton>}
    announce
    title="Tank Bank source unavailable."
    tone="alert"
  >
    <p>{tankSourceUnavailableText(source)} This gas is not calculated until you choose another cylinder or detach it to these ad hoc values:</p>
    <dl className="bf-source-unavailable__values">
      {values.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
  </Callout>;
}

/** A gas in one line, for its folded row: role, mix, switch depth, and what the cylinder holds. */
function gasSummary(value: GasDraft, selected: TankRecord | undefined, switchDepthM: number | undefined, preferences: UnitPreferences, gasOnly: boolean): string {
  const oxygen = selected ? selected.gas.oxygen * 100 : value.oxygenPercent;
  const helium = selected ? selected.gas.helium * 100 : value.heliumPercent;
  const cylinder = selected ?? value;
  const role = value.role[0].toUpperCase() + value.role.slice(1);
  return [
    `${role}, O₂ ${+oxygen.toFixed(1)}%${helium > 0 ? `, He ${+helium.toFixed(1)}%` : ""}`,
    switchDepthM === undefined ? undefined : `switch at ${formatDepth(switchDepthM, preferences.depth)}`,
    gasOnly ? undefined : `${capacityInputValue(cylinder.waterVolumeL, cylinder.workingPressureBar, preferences.cylinderCapacity).toFixed(1)} ${capacityUnit(preferences.cylinderCapacity)}, ${formatPressure(cylinder.currentPressureBar, preferences.pressure)}`,
  ].filter(Boolean).join(" · ");
}

function GasEditor({
  containerRef,
  value,
  tanks,
  selectedBy,
  unavailable,
  preferences,
  onChange,
  onRemove,
  reserveKind,
  showSwitchDepth = true,
  switchable = false,
  gasOnly = false,
  stopIncrementM,
  folds,
}: {
  readonly containerRef?: Ref<HTMLElement>;
  readonly value: GasDraft;
  /** Cylinders the gas can be sourced from (loaded, not archived). */
  readonly tanks: readonly TankRecord[];
  /** The active gases that select each loaded Tank Bank record, by record id, from `selectedTankSources`. */
  readonly selectedBy: ReadonlyMap<string, readonly GasDraft[]>;
  /** Set when the selected Tank Bank cylinder cannot be used; the gas is then held out of every calculation. */
  readonly unavailable?: UnavailableTankSource;
  readonly preferences: UnitPreferences;
  readonly onChange: (next: GasDraft) => void;
  readonly onRemove?: () => void;
  /** Active reserve policy; cave thirds/sixths lock the cylinder minimum to the policy fraction. */
  readonly reserveKind?: ReserveDraft["kind"];
  /** Bottom gas only needs a switch depth when a travel gas is in use. */
  readonly showSwitchDepth?: boolean;
  /** Deco and bailout gases can be switched off to see the plan without them. */
  readonly switchable?: boolean;
  /** Gas-only planning: mix, PPO₂ ceiling, and switch depth only; no cylinder or Tank Bank source. */
  readonly gasOnly?: boolean;
  /** Active plan stop-grid spacing for switch-depth aliasing. */
  readonly stopIncrementM: number;
  /** Makes the gas a row that opens, by its key. Without it, the gas is always shown whole. */
  readonly folds?: Folds;
}) {
  const sourceRef = useRef<HTMLSelectElement>(null);
  const selected = gasOnly ? undefined : tanks.find((tank) => tank.id === value.cylinderId);
  // One cylinder cannot supply two gases, so a record another active gas selects is named and not offered.
  const otherGases = (tankId: string) => (selectedBy.get(tankId) ?? []).filter((gas) => gas.key !== value.key);
  const sharedWith = selected ? otherGases(selected.id) : [];
  const sharedError = sharedWith.length > 0 ? sharedTankSourceText(sharedWith) : undefined;
  const gasName = selected ? mixNameOf(selected) : value.name;
  const change = <K extends keyof GasDraft>(key: K, next: GasDraft[K]) => onChange(withTyped(value, key, next));
  const included = value.enabled !== false;
  const policyFraction = reserveKind === "thirds" ? 1 / 3 : reserveKind === "sixths" ? 2 / 3 : undefined;
  const policyMinimumBar = policyFraction === undefined ? undefined : value.currentPressureBar * policyFraction;
  const enteredMinimumBar = value.minimumPressureBar ?? 0;
  const lockedMinimumBar = policyMinimumBar === undefined ? undefined : Math.max(policyMinimumBar, enteredMinimumBar);
  const lockHint = policyMinimumBar === undefined
    ? undefined
    : enteredMinimumBar > policyMinimumBar
      ? `Locked by the ${reserveKind === "thirds" ? "cave thirds" : "cave sixths"} policy; the entered cylinder minimum is higher than ${reserveKind === "thirds" ? "one third" : "two thirds"} of the starting pressure, so it governs.`
      : `Locked by the ${reserveKind === "thirds" ? "cave thirds" : "cave sixths"} policy: ${reserveKind === "thirds" ? "one third" : "two thirds"} of the starting pressure.`;
  // When a deco/bailout draft has no switch depth of its own, show the selected record's value —
  // that is what `bankGasAndCylinder` uses in the calculation.
  const setSwitchDepthM = value.switchDepthM
    ?? ((value.role === "deco" || value.role === "bailout") ? selected?.gas.switchDepthM : undefined);
  const displayedSwitchDepthM = setSwitchDepthM ?? 0;
  // A deco or bailout switch may align shallower onto the stop grid (20 ft is the 6 m or 20 ft stop);
  // the travel-to-bottom switch has a minimum PPO₂ as well as a maximum, so it is taken exactly.
  const switchDepthField = showSwitchDepth && (value.role === "bottom" || value.role === "deco" || value.role === "bailout") && <DepthField
    bound={value.role === "bottom" ? "min-ppo2" : "max-ppo2"}
    gridM={stopIncrementM}
    hint={value.role === "bottom" ? "Travel-to-bottom switch depth; required whenever travel gas is selected." : undefined}
    label={`Switch depth (${depthUnit(preferences.depth)})`}
    min={0}
    onChange={(next) => change("switchDepthM", next)}
    units={preferences.depth}
    valueM={displayedSwitchDepthM}
  />;
  const problem = included && !gasOnly && (unavailable !== undefined || sharedError !== undefined);
  const fold = useForcedFold(folds, value.key, problem, gasSummary(value, selected, switchDepthField ? setSwitchDepthM : undefined, preferences, gasOnly));
  const open = !fold || fold.open;
  return <article className="bf-gas-editor" data-fold={fold ? (open ? "open" : "closed") : undefined} data-excluded={included ? undefined : ""} ref={containerRef}>
    <header className="bf-row-header">
      <div>
        {open && <p className="bf-eyebrow">{value.role}</p>}
        <h3><FoldTitle fold={fold}>{gasName}</FoldTitle></h3>
        {!open && <p className="bf-fold__summary">{fold?.summary}</p>}
        {open && selected && <div className="bf-row-header__meta">
          <GasChip name={gasName} oxygen={selected.gas.oxygen * 100} helium={selected.gas.helium * 100} role={selected.role} />
          <span className="bf-inline-summary">{ratedCapacityFromCanonical(selected.waterVolumeL, selected.workingPressureBar, preferences.cylinderCapacity).toFixed(1)} {capacityUnit(preferences.cylinderCapacity)} {preferences.cylinderCapacity === "imperial" ? "rated at working pressure" : "water volume"} · {formatPressure(selected.currentPressureBar, preferences.pressure)}</span>
        </div>}
      </div>
      <div className="bf-row-header__actions">
        {switchable && <Checkbox spokenLabel={`Include ${gasName} in plan`} checked={included} label="Include in plan" onChange={(next) => change("enabled", next)} />}
        {open && onRemove && <ActionButton icon={<DeleteIcon />} onClick={onRemove} quiet small>Remove</ActionButton>}
      </div>
      <FoldMark fold={fold} />
    </header>
    {!included && <p className="bf-panel__note">Excluded from this calculation. The entered values are kept; switch it back on to plan with this gas.</p>}
    {open && included && !gasOnly && unavailable && <UnavailableSourceNotice
      onDetach={() => {
        // The notice lists what the gas then has, so that is the diver's answer. Of an archived cylinder Tank Bank still knows better.
        onChange({ ...value, cylinderId: undefined, copied: unavailable.reason === "archived" ? value.copied : nameOfCopy(value) });
        // The detach button leaves with the notice; keep keyboard focus on this gas's source control.
        sourceRef.current?.focus();
      }}
      preferences={preferences}
      reserveKind={reserveKind}
      source={unavailable}
    />}
    {open && included && gasOnly && <div className="bf-form-grid bf-form-grid--gas">
      <TextField label="Gas name" onChange={(next) => change("name", next)} value={value.name} />
      <NumberField label="O₂ (%)" max={100} min={0} onChange={(next) => change("oxygenPercent", next)} step={0.1} value={value.oxygenPercent} />
      <NumberField label="He (%)" max={100} min={0} onChange={(next) => change("heliumPercent", next)} step={0.1} value={value.heliumPercent} />
      <NumberField label="Max PPO₂ (bar)" min={0.1} onChange={(next) => change("maximumPPO2Bar", next)} step={0.05} value={value.maximumPPO2Bar} />
      {switchDepthField}
    </div>}
    {open && included && !gasOnly && <div className="bf-form-grid bf-form-grid--gas">
      <SelectField
        error={sharedError}
        label="Cylinder source"
        onChange={(next) => onChange(withTankSourceSelection(value, next || undefined, tanks))}
        options={[
          ...(unavailable ? [{ value: unavailable.cylinderId, label: `Unavailable · ${unavailable.cylinderName ?? "selected cylinder"}`, disabled: true }] : []),
          { value: "", label: "Ad hoc plan cylinder" },
          ...tanks.map((tank) => {
            const others = otherGases(tank.id);
            return { value: tank.id, label: tankSourceOptionLabel(tank, others), disabled: others.length > 0 };
          }),
        ]}
        ref={sourceRef}
        spokenLabel={`${value.name} cylinder source`}
        value={value.cylinderId ?? ""}
      />
      {selected || unavailable ? null : <>
        <TextField label="Gas name" onChange={(next) => change("name", next)} value={value.name} />
        <NumberField label="O₂ (%)" max={100} min={0} onChange={(next) => change("oxygenPercent", next)} step={0.1} value={value.oxygenPercent} />
        <NumberField label="He (%)" max={100} min={0} onChange={(next) => change("heliumPercent", next)} step={0.1} value={value.heliumPercent} />
        <NumberField label={capacityLabel(preferences.cylinderCapacity)} min={0.1} onChange={(next) => change("waterVolumeL", waterVolumeFromRatedCapacity(next, value.workingPressureBar, preferences.cylinderCapacity))} step={0.1} value={capacityInputValue(value.waterVolumeL, value.workingPressureBar, preferences.cylinderCapacity)} />
        <NumberField
          label={`Working pressure (${pressureUnit(preferences.pressure)})`}
          min={0}
          onChange={(next) => {
            const capacity = ratedCapacityFromCanonical(value.waterVolumeL, value.workingPressureBar, preferences.cylinderCapacity);
            const workingPressureBar = pressureInputToCanonical(next, preferences.pressure, [value.workingPressureBar, value.currentPressureBar]);
            onChange({
              ...value,
              workingPressureBar,
              waterVolumeL: waterVolumeFromRatedCapacity(capacity, workingPressureBar, preferences.cylinderCapacity),
            });
          }}
          step={pressureInputStep(preferences.pressure)}
          value={pressureInputValue(value.workingPressureBar, preferences.pressure)}
        />
        <NumberField
          label={`Starting pressure (${pressureUnit(preferences.pressure)})`}
          min={0}
          onChange={(next) => change("currentPressureBar", pressureInputToCanonical(next, preferences.pressure, [value.currentPressureBar, value.workingPressureBar]))}
          step={pressureInputStep(preferences.pressure)}
          value={pressureInputValue(value.currentPressureBar, preferences.pressure)}
        />
        <NumberField
          disabled={lockedMinimumBar !== undefined}
          hint={lockHint}
          label={`Cylinder minimum (${pressureUnit(preferences.pressure)})`}
          min={0}
          onChange={(next) => change("minimumPressureBar", pressureInputToCanonical(next, preferences.pressure, [value.minimumPressureBar ?? 0, value.currentPressureBar]))}
          step={pressureInputStep(preferences.pressure)}
          value={pressureInputValue(lockedMinimumBar ?? enteredMinimumBar, preferences.pressure)}
        />
        <NumberField label="Cylinder max PPO₂ (bar)" min={0.1} onChange={(next) => change("maximumPPO2Bar", next)} step={0.05} value={value.maximumPPO2Bar} />
      </>}
      {switchDepthField}
    </div>}
  </article>;
}

/** Opens a folded row that has a problem in it, and leaves it open once the problem is gone. */
export function useForcedFold(folds: Folds | undefined, key: string, forced: boolean, summary: string, byDefault = false): FoldProps | undefined {
  const open = folds?.isOpen(key, byDefault) ?? true;
  useEffect(() => {
    if (forced && !open) folds?.set(key, true);
  }, [folds, forced, key, open]);
  if (!folds) return undefined;
  return { open: open || forced, onToggle: forced ? undefined : () => folds.set(key, !open), summary };
}

function nextGasKey(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function newGas(role: GasRole): GasDraft {
  return {
    key: nextGasKey(role),
    name: role === "deco" ? "New deco gas" : "New bailout gas",
    oxygenPercent: role === "deco" ? 50 : 21,
    heliumPercent: 0,
    role,
    switchDepthM: role === "deco" ? 21 : undefined,
    waterVolumeL: 11,
    workingPressureBar: 200,
    currentPressureBar: 200,
    minimumPressureBar: 35,
    maximumPPO2Bar: role === "deco" ? 1.6 : 1.4,
  };
}

const conventionOptions: readonly { readonly value: PlannerConventionId; readonly label: string }[] = [
  { value: "barefoot-zhl16c-v1", label: "Barefoot ZHL-16C preset" },
  { value: "shearwater-petrel3-v103-compatible-v1", label: "Shearwater Petrel 3 documented preset" },
  { value: "multideco-zhlc-compatible-v1", label: "MultiDeco ZHL-C preset" },
];

const reserveOptions: readonly { readonly value: ReserveDraft["kind"]; readonly label: string }[] = [
  { value: "fixed", label: "Fixed minimum pressure" },
  { value: "rock-bottom", label: "Rock bottom / team reserve" },
  { value: "thirds", label: "Cave thirds" },
  { value: "sixths", label: "Cave sixths" },
  { value: "custom", label: "Custom surface volume" },
];

function ReserveEditor({ value, preferences, onChange, gasOnly = false }: {
  readonly value: ReserveDraft;
  readonly preferences: UnitPreferences;
  readonly onChange: (next: ReserveDraft) => void;
  readonly gasOnly?: boolean;
}) {
  const setKind = (kind: ReserveDraft["kind"]) => {
    switch (kind) {
      case "fixed": onChange({ kind, minimumPressureBar: 35 }); break;
      case "custom": onChange({ kind, reserveVolumeL: 500 }); break;
      case "rock-bottom": onChange({ kind, teamSize: 2, stressedRmvLpm: 40 }); break;
      case "thirds": onChange({ kind }); break;
      case "sixths": onChange({ kind }); break;
    }
  };
  return <div className="bf-form-grid">
    <SelectField
      label="Reserve policy"
      onChange={setKind}
      options={reserveOptions}
      value={value.kind}
    />
    {value.kind === "fixed" && gasOnly && <Callout
      actions={<ActionButton onClick={() => onChange({ kind: "thirds" })} quiet small>Use thirds</ActionButton>}
      announce
      title="A fixed minimum pressure needs cylinder sizes."
      tone="alert"
    >Gas-only planning needs a volume-based reserve.</Callout>}
    {value.kind === "fixed" && !gasOnly && <NumberField
      label={`Minimum pressure (${pressureUnit(preferences.pressure)})`}
      min={0}
      onChange={(next) => onChange({ ...value, minimumPressureBar: pressureInputToCanonical(next, preferences.pressure, [value.minimumPressureBar]) })}
      step={pressureInputStep(preferences.pressure)}
      value={pressureInputValue(value.minimumPressureBar, preferences.pressure)}
    />}
    {value.kind === "custom" && <NumberField
      label={`Reserve volume (surface ${surfaceGasUnit(preferences.cylinderCapacity)})`}
      min={0}
      onChange={(next) => onChange({ ...value, reserveVolumeL: surfaceGasInputToCanonical(next, preferences.cylinderCapacity, [value.reserveVolumeL]) })}
      step={surfaceGasInputStep(preferences.cylinderCapacity)}
      value={surfaceGasInputValue(value.reserveVolumeL, preferences.cylinderCapacity)}
    />}
    {value.kind === "rock-bottom" && <>
      <NumberField label="Team size" min={1} onChange={(teamSize) => onChange({ ...value, teamSize })} value={value.teamSize} />
      <NumberField label={`Stressed SAC/RMV per diver (${surfaceGasRateUnit(preferences.cylinderCapacity)})`} min={0.1} onChange={(next) => onChange({ ...value, stressedRmvLpm: surfaceGasRateInputToCanonical(next, preferences.cylinderCapacity, [value.stressedRmvLpm]) })} step={surfaceGasRateInputStep(preferences.cylinderCapacity)} value={surfaceGasRateInputValue(value.stressedRmvLpm, preferences.cylinderCapacity)} />
    </>}
  </div>;
}

export function PlannerEditor({
  draft,
  onChange,
  tankBank,
  tankBankNow,
  unavailableSources,
  preferences,
  environment = "open-water",
  showBottomTime = true,
  folds,
}: {
  readonly draft: PlanDraft;
  readonly onChange: (next: PlanDraft) => void;
  readonly tankBank: TankBankSnapshot;
  /** The same without the values from before that this plan holds on to: what a gas chooses from. */
  readonly tankBankNow: TankBankSnapshot;
  /** Active gases whose selected Tank Bank cylinder cannot be used, from `resolvePlanInput`. */
  readonly unavailableSources: readonly UnavailableTankSource[];
  readonly preferences: UnitPreferences;
  readonly environment?: "open-water" | "cave";
  readonly showBottomTime?: boolean;
  /** Which rows are open. Deco and bailout gases fold everywhere, and on Cave so does each section. */
  readonly folds: Folds;
}) {
  const [pendingGasKey, setPendingGasKey] = useState<string>();
  const pendingGasRef = useRef<HTMLElement>(null);
  const set = <K extends keyof PlanDraft>(key: K, value: PlanDraft[K]) => onChange({ ...draft, [key]: value });
  const gasOnly = isGasOnlyPlan(draft, environment);
  const stopIncrementM = planStopIncrementM(draft);
  const tanks = selectableTanks(tankBank);
  const tanksNow = selectableTanks(tankBankNow);
  const offered = (gas: GasDraft) => offeredTanks(gas.cylinderId, tanks, tanksNow);
  const unavailableByGas = new Map(unavailableSources.map((source) => [source.gasKey, source]));
  const selectedBy = new Map(selectedTankSources(draft, tankBank, environment).map((source) => [source.record.id, source.gases]));
  const gasNote = gasOnly
    ? "Gas-only planning: enter mixes only. Results give the minimum surface volume to carry for each gas, including the reserve policy. Cylinder capacity, pressures, and unusable residual gas are not checked. Deco and bailout gases are eligible only at or shallower than their switch depth."
    : `Tank Bank cylinders are copied into this calculation as snapshots. ${preferences.cylinderCapacity === "imperial" ? "Rated capacity is converted with the cylinder working pressure." : "Capacity is the physical internal water volume."} Deco and bailout gases are eligible only at or shallower than their switch depth.`;
  const rateUnit = surfaceGasRateUnit(preferences.cylinderCapacity);
  const rateField = (label: string, key: "bottomRmvLpm" | "decoRmvLpm" | "bailoutRmvLpm" | "bailoutDecoRmvLpm") => <NumberField
    key={key}
    label={`${label} (${rateUnit})`}
    min={0.1}
    onChange={(next) => set(key, surfaceGasRateInputToCanonical(next, preferences.cylinderCapacity, [draft[key]]))}
    step={surfaceGasRateInputStep(preferences.cylinderCapacity)}
    value={surfaceGasRateInputValue(draft[key], preferences.cylinderCapacity)}
  />;
  const updateArray = (key: "decoGases" | "bailoutGases", index: number, value: GasDraft) => {
    const next = [...draft[key]];
    next[index] = value;
    set(key, next);
  };
  const addGas = (key: "decoGases" | "bailoutGases", role: "deco" | "bailout") => {
    const gas = newGas(role);
    folds.set(gas.key, true);
    setPendingGasKey(gas.key);
    set(key, [...draft[key], gas]);
  };

  const cave = environment === "cave";
  const gasNames = (gases: readonly GasDraft[]) => gases.filter((gas) => gas.enabled !== false).map((gas) => reviewGasDisplayName(gas, tanks, gasOnly)).join(" · ") || "None";
  const sharedGasKeys = new Set([...selectedBy.values()].filter((gases) => gases.length > 1).flat().map((gas) => gas.key));
  const hasProblem = (gases: readonly GasDraft[]) => gases.some((gas) => unavailableByGas.has(gas.key) || sharedGasKeys.has(gas.key));
  const ocGases = [draft.bottomGas, ...(draft.travelGasEnabled ? [draft.travelGas] : []), ...draft.decoGases];
  const sections = cave ? folds : undefined;
  const profileFold = useForcedFold(sections, "section-profile", false, `${draft.mode === "oc" ? "Open circuit" : "CCR"} · ${formatDepth(draft.depthM, preferences.depth)} maximum`);
  const policyFold = useForcedFold(sections, "section-policies", false, `${conventionOptions.find((option) => option.value === draft.conventionId)?.label} · GF ${draft.gfLowPercent}/${draft.gfHighPercent} · ${reserveOptions.find((option) => option.value === draft.reserve.kind)?.label}${draft.reserve.kind === "fixed" ? ` ${formatPressure(draft.reserve.minimumPressureBar, preferences.pressure)}` : ""}`);
  const ocFold = useForcedFold(sections, "section-gases", hasProblem(ocGases), gasNames(ocGases));
  const loopFold = useForcedFold(sections, "section-loop", hasProblem([draft.diluent]), `Setpoint ${draft.lowSetpointBar.toFixed(2)} / ${draft.setpointBar.toFixed(2)} bar · diluent ${gasNames([draft.diluent])}`);
  const bailoutFold = useForcedFold(sections, "section-bailout", hasProblem(draft.bailoutGases), gasNames(draft.bailoutGases));

  useEffect(() => {
    const target = pendingGasRef.current;
    if (!pendingGasKey || !target) return;
    const frame = requestAnimationFrame(() => {
      target.scrollIntoView({
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
        block: "start",
      });
      setPendingGasKey((current) => current === pendingGasKey ? undefined : current);
    });
    return () => cancelAnimationFrame(frame);
  }, [draft.bailoutGases, draft.decoGases, pendingGasKey]);

  return <>
    <Panel eyebrow={environment === "cave" ? "Overhead environment" : "Square profile"} fold={profileFold} title="Profile and breathing mode">
      <div className="bf-form-grid">
        <SegmentedControl
          label="Mode"
          onChange={(mode) => set("mode", mode)}
          options={[{ value: "oc", label: "Open circuit" }, { value: "ccr", label: "CCR" }]}
          value={draft.mode}
        />
        <DepthField
          label={`Maximum depth (${depthUnit(preferences.depth)})`}
          min={1}
          onChange={(next) => set("depthM", next)}
          units={preferences.depth}
          valueM={draft.depthM}
        />
        {showBottomTime && <NumberField label="Time at target depth (min)" min={0.1} onChange={(bottomTimeMinutes) => set("bottomTimeMinutes", bottomTimeMinutes)} step={0.5} value={draft.bottomTimeMinutes} />}
      </div>
    </Panel>

    <Panel fold={policyFold} title="Decompression and gas policies">
      <div className="bf-form-grid">
        {environment !== "cave" && <SegmentedControl
          label="Gas planning"
          onChange={(gasPlanning) => onChange(withGasPlanning(draft, gasPlanning, tanks))}
          options={[
            { value: "cylinders", label: "Cylinders" },
            { value: "gas-only", label: "Gas only", disabled: unavailableSources.length > 0 },
          ]}
          value={draft.gasPlanning}
        />}
        <SelectField<PlannerConventionId>
          hint="All compatibility presets remain explicitly experimental until their validation suites are complete."
          label="Convention preset"
          onChange={(conventionId) => set("conventionId", conventionId)}
          options={conventionOptions}
          value={draft.conventionId}
        />
        <SegmentedControl
          hint="Stops and last-stop depth follow this spacing. 3 m is the default. On the 10 ft grid, oxygen at the 20 ft stop is accepted under an explicit policy when PPO₂ is over the 1.60 bar deco limit."
          label="Stop grid"
          onChange={(stopGridId: StopGridId) => onChange(withStopGrid(draft, stopGridId))}
          options={[
            { value: "3m", label: "3 m" },
            { value: "10ft", label: "10 ft" },
          ]}
          value={draft.stopGridId}
        />
        <NumberField label="GF Low (%)" max={100} min={1} onChange={(gfLowPercent) => set("gfLowPercent", gfLowPercent)} value={draft.gfLowPercent} />
        <NumberField label="GF High (%)" max={100} min={1} onChange={(gfHighPercent) => set("gfHighPercent", gfHighPercent)} value={draft.gfHighPercent} />
        {rateField("Bottom SAC/RMV", "bottomRmvLpm")}
        {rateField("Deco SAC/RMV", "decoRmvLpm")}
        {rateField("Bailout SAC/RMV", "bailoutRmvLpm")}
        {rateField("Bailout deco SAC/RMV", "bailoutDecoRmvLpm")}
      </div>
      {environment !== "cave" && unavailableSources.length > 0 && <p className="bf-panel__note">Gas only is off while a Tank Bank source is unavailable: that cylinder's mix cannot be carried into a gas-only plan. Choose another cylinder or detach the gas first.</p>}
      {draft.mode === "oc" && environment !== "cave" && <ToggleField
        checked={draft.bottomRmvUntilFirstStop}
        hint="On: the climb to the first stop, or a whole no-stop ascent, uses the bottom RMV. Off: the deco RMV starts at the end of bottom time, the rule before 0.5.0. Decompression and cylinder reserves are the same either way; gas-only minimums include the extra use."
        label="Bottom RMV until first stop"
        onChange={(bottomRmvUntilFirstStop) => set("bottomRmvUntilFirstStop", bottomRmvUntilFirstStop)}
      />}
      <ReserveEditor gasOnly={gasOnly} onChange={(reserve) => set("reserve", reserve)} preferences={preferences} value={draft.reserve} />
    </Panel>

    {draft.mode === "oc" ? <Panel
      actions={<ActionButton onClick={() => addGas("decoGases", "deco")} quiet>Add deco gas</ActionButton>}
      fold={ocFold}
      title="Open-circuit gases"
    >
      <p className="bf-panel__note">{gasNote}</p>
      <GasEditor gasOnly={gasOnly} onChange={(bottomGas) => set("bottomGas", bottomGas)} preferences={preferences} reserveKind={draft.reserve.kind} selectedBy={selectedBy} showSwitchDepth={draft.travelGasEnabled} stopIncrementM={stopIncrementM} tanks={offered(draft.bottomGas)} unavailable={unavailableByGas.get(draft.bottomGas.key)} value={draft.bottomGas} />
      <ToggleField checked={draft.travelGasEnabled} hint="Required for a hypoxic bottom mix; set the bottom-gas switch depth before calculating." label="Use travel gas" onChange={(travelGasEnabled) => set("travelGasEnabled", travelGasEnabled)} />
      {draft.travelGasEnabled && <GasEditor gasOnly={gasOnly} onChange={(travelGas) => set("travelGas", travelGas)} preferences={preferences} reserveKind={draft.reserve.kind} selectedBy={selectedBy} stopIncrementM={stopIncrementM} tanks={offered(draft.travelGas)} unavailable={unavailableByGas.get(draft.travelGas.key)} value={draft.travelGas} />}
      {draft.decoGases.map((gas, index) => <GasEditor
        gasOnly={gasOnly}
        folds={folds}
        containerRef={gas.key === pendingGasKey ? pendingGasRef : undefined}
        key={gas.key}
        onChange={(next) => updateArray("decoGases", index, next)}
        onRemove={() => set("decoGases", draft.decoGases.filter((_, gasIndex) => gasIndex !== index))}
        preferences={preferences}
        reserveKind={draft.reserve.kind}
        selectedBy={selectedBy}
        stopIncrementM={stopIncrementM}
        switchable
        tanks={offered(gas)}
        unavailable={unavailableByGas.get(gas.key)}
        value={gas}
      />)}
    </Panel> : <>
      <Panel fold={loopFold} title="CCR loop">
        <p className="bf-panel__note">{gasNote}</p>
        <div className="bf-form-grid bf-form-grid--gas">
          <NumberField label="Low setpoint (bar)" max={1.6} min={0.5} onChange={(lowSetpointBar) => set("lowSetpointBar", lowSetpointBar)} step={0.01} value={draft.lowSetpointBar} />
          <NumberField label="High setpoint (bar)" max={1.6} min={0.5} onChange={(setpointBar) => set("setpointBar", setpointBar)} step={0.05} value={draft.setpointBar} />
          <DepthField
            bound="setpoint-switch"
            gridM={stopIncrementM}
            label={`Switch up to high setpoint (${depthUnit(preferences.depth)})`}
            min={0}
            onChange={(next) => set("setpointActivationDepthM", next)}
            units={preferences.depth}
            valueM={draft.setpointActivationDepthM}
          />
          <DepthField
            bound="setpoint-switch"
            gridM={stopIncrementM}
            hint="Retained for leave-to-low plans (without ambient-limited ascent), which switch to the fixed low setpoint when leaving this depth. New plans keep ambient-limited high after the high setpoint is active and do not drop to the fixed low here; the plan never claims a high setpoint the loop cannot reach."
            label={`Switch-down depth (${depthUnit(preferences.depth)})`}
            min={0}
            onChange={(next) => set("setpointDeactivationDepthM", next)}
            units={preferences.depth}
            valueM={draft.setpointDeactivationDepthM}
          />
        </div>
        <ToggleField
          checked={draft.bailoutTriggerMinutes !== undefined}
          hint="Calculate bailout from the exact at-depth tissue state."
          label="Model explicit bailout trigger"
          onChange={(enabled) => set("bailoutTriggerMinutes", enabled ? Math.min(10, draft.bottomTimeMinutes) : undefined)}
        />
        {draft.bailoutTriggerMinutes !== undefined && <div className="bf-form-grid bf-form-grid--gas">
          <NumberField label="Bailout trigger at depth (min)" min={0} max={draft.bottomTimeMinutes} onChange={(bailoutTriggerMinutes) => set("bailoutTriggerMinutes", bailoutTriggerMinutes)} value={draft.bailoutTriggerMinutes} />
        </div>}
        {environment !== "cave" && <>
          <SegmentedControl
            label="Bailout SAC/RMV mode"
            onChange={(bailoutRmvMode) => set("bailoutRmvMode", bailoutRmvMode)}
            options={[
              { value: "legacy", label: "Travel / stops" },
              { value: "static", label: "Static" },
              { value: "bottom-deco", label: "Bottom / deco" },
              { value: "timed", label: "Timed" },
            ]}
            value={draft.bailoutRmvMode}
          />
          <p className="bf-panel__note">
            {draft.bailoutRmvMode === "legacy"
              ? "Travel legs use the bailout SAC/RMV; only stops use the bailout deco SAC/RMV (the engine 0.3.0 rule)."
              : draft.bailoutRmvMode === "static"
                ? "The whole bailout ascent and stops use the bailout SAC/RMV."
                : draft.bailoutRmvMode === "bottom-deco"
                  ? "Bailout SAC/RMV until the first stop; bailout deco SAC/RMV from the first stop on, including moves between stops."
                  : "Bailout SAC/RMV for the first minutes after the trigger (including problem-solving), then bailout deco SAC/RMV."}
          </p>
          {draft.bailoutRmvMode === "timed" && <div className="bf-form-grid bf-form-grid--gas">
            <NumberField
              hint="Counted from the bailout trigger, including problem-solving time."
              label="Bailout SAC/RMV for first (min)"
              min={0.1}
              onChange={(bailoutRmvSwitchMinutes) => set("bailoutRmvSwitchMinutes", bailoutRmvSwitchMinutes)}
              step={0.5}
              value={draft.bailoutRmvSwitchMinutes}
            />
          </div>}
          <div className="bf-form-grid"><NumberField
            hint="Hold at the trigger depth after switching to open-circuit bailout, charged at the bailout SAC/RMV before ascent. Enter 0 for none."
            label="Problem-solving time (min)"
            min={0}
            onChange={(problemSolvingTimeMinutes) => set("problemSolvingTimeMinutes", problemSolvingTimeMinutes)}
            step={0.5}
            value={draft.problemSolvingTimeMinutes}
          /></div>
        </>}
        <ToggleField
          checked={draft.diluentBailout}
          hint="The diluent is used when it is the richest breathable gas or the only one eligible; a dedicated bailout with the same mix is used first."
          label="Use diluent as bailout (dil-out)"
          onChange={(diluentBailout) => set("diluentBailout", diluentBailout)}
        />
        {draft.diluentBailout && <div className="bf-form-grid bf-form-grid--gas">
          <OptionalNumberField
            hint="Loop make-up, ADV, flushes, wing, and suit use before bailout. Required; enter 0 only if you mean it."
            label={`Diluent used before bailout (${surfaceGasUnit(preferences.cylinderCapacity)})`}
            min={0}
            onChange={(next) => set("diluentPreBailoutUseL", next === undefined ? undefined : surfaceGasInputToCanonical(next, preferences.cylinderCapacity, draft.diluentPreBailoutUseL === undefined ? [] : [draft.diluentPreBailoutUseL]))}
            step={surfaceGasInputStep(preferences.cylinderCapacity)}
            value={draft.diluentPreBailoutUseL === undefined ? undefined : surfaceGasInputValue(draft.diluentPreBailoutUseL, preferences.cylinderCapacity)}
          />
        </div>}
        <GasEditor gasOnly={gasOnly} onChange={(diluent) => set("diluent", diluent)} preferences={preferences} reserveKind={draft.reserve.kind} selectedBy={selectedBy} stopIncrementM={stopIncrementM} tanks={offered(draft.diluent)} unavailable={unavailableByGas.get(draft.diluent.key)} value={draft.diluent} />
      </Panel>
      <Panel
        actions={<ActionButton onClick={() => addGas("bailoutGases", "bailout")} quiet>Add bailout gas</ActionButton>}
        fold={bailoutFold}
        title="Bailout gases"
      >
        {draft.bailoutGases.map((gas, index) => <GasEditor
          gasOnly={gasOnly}
          folds={folds}
        containerRef={gas.key === pendingGasKey ? pendingGasRef : undefined}
          key={gas.key}
          onChange={(next) => updateArray("bailoutGases", index, next)}
          onRemove={() => set("bailoutGases", draft.bailoutGases.filter((_, gasIndex) => gasIndex !== index))}
          preferences={preferences}
          reserveKind={draft.reserve.kind}
          selectedBy={selectedBy}
          stopIncrementM={stopIncrementM}
          switchable
          tanks={offered(gas)}
          unavailable={unavailableByGas.get(gas.key)}
          value={gas}
        />)}
      </Panel>
    </>}
  </>;
}

type CompletionEvent = {
  readonly revision: number;
  readonly label: string;
  readonly description: string;
};

/** Plan adds one blocking state to the shared workspace statuses: one Tank Bank cylinder selected for several gases. */
type PlanWorkspaceStatus = WorkspaceStatus | "cylinder-shared";

const AUTO_RECALCULATE_MS = 400;

const statusLabel: Record<PlanWorkspaceStatus, string> = {
  draft: "Draft",
  updating: "Updating",
  current: "Current",
  "needs-attention": "Needs attention",
  "source-changed": "Source changed",
  "source-unavailable": "Source unavailable",
  "cylinder-shared": "Cylinder shared",
};

const statusTone: Record<PlanWorkspaceStatus, StatusTone> = {
  draft: "pending",
  updating: "pending",
  current: "neutral",
  "needs-attention": "alert",
  "source-changed": "caution",
  "source-unavailable": "alert",
  "cylinder-shared": "alert",
};

const statusDescription: Record<PlanWorkspaceStatus, string> = {
  draft: "No calculation yet. Review the setup, then calculate once.",
  updating: "Inputs changed. Recalculating automatically; previous results are hidden.",
  current: "The calculated result matches every current input.",
  "needs-attention": "Current inputs could not produce a plan. Fix the diagnostics in Setup.",
  "source-changed": "A Tank Bank source or revision changed. Update explicitly before reviewing the plan.",
  "source-unavailable": "A selected Tank Bank cylinder cannot be used. Choose another cylinder or detach the gas in Setup; nothing is calculated until then.",
  "cylinder-shared": "One Tank Bank cylinder is selected for more than one gas. Give each gas its own cylinder, or switch the extra gases off, in Setup; nothing is calculated until then.",
};

export default function PlanPage({
  draft,
  onDraftChange,
  preferences,
  tanks,
  plans,
  session,
  pins,
  inDoubt = false,
  asked = false,
  tankRevision,
  onSessionChange,
  onStorageChange,
}: {
  readonly draft: PlanDraft;
  readonly onDraftChange: (next: PlanDraft) => void;
  readonly preferences: UnitPreferences;
  readonly tanks?: TankBankStore;
  readonly plans?: SavedPlansStore;
  readonly session: PlanWorkspaceSession;
  readonly tankRevision: number;
  /** Cylinders in use that another device or tab changed, as they were. */
  readonly pins?: PinnedTanks;
  /** Whether the diver has to answer for a copy first. The plan is neither calculated nor saved until then. */
  readonly asked?: boolean;
  /** Whether such a copy may be wrong altogether, so that no result from it is shown. */
  readonly inDoubt?: boolean;
  readonly onSessionChange: Dispatch<SetStateAction<PlanWorkspaceSession>>;
  readonly onStorageChange?: () => void;
}) {
  const folds = useFolds();
  const [completion, setCompletion] = useState<CompletionEvent>();
  const [saveOpen, setSaveOpen] = useState(false);
  const completionRef = useRef<HTMLDivElement>(null);
  const tankBank = useMemo(() => {
    void tankRevision;
    return readTankBank(tanks, pins);
  }, [pins, tanks, tankRevision]);
  const tankBankNow = useMemo(() => {
    void tankRevision;
    return readTankBank(tanks);
  }, [tanks, tankRevision]);
  const resolved = useMemo(() => resolvePlanInput(draft, tankBank), [draft, tankBank]);
  const sharedSources = useMemo(() => sharedTankSourceDiagnostics(draft, tankBank), [draft, tankBank]);
  // No input exists while a selected Tank Bank source is unavailable, or while one record is selected for
  // several gases (the planner would reject the repeated gas), so nothing can be calculated or match.
  const input = sharedSources.length > 0 ? undefined : resolved.input;
  const inputSignature = input === undefined ? undefined : JSON.stringify(input);
  const sourceSignature = tankSourceSignature(draft, tankBank);
  // workspaceStatus reads a missing input as an unavailable source, which takes precedence, so a shared
  // cylinder is reported first only once every source loads.
  const status: PlanWorkspaceStatus = resolved.ok && sharedSources.length > 0
    ? "cylinder-shared"
    : workspaceStatus({
        inputSignature,
        sourceSignature,
        calculated: session.calculated,
        attemptedInputSignature: session.attemptedInputSignature,
      });
  const calculatedIsCurrent = status === "current";
  /** Opening Review from Setup still requires a current result; include toggles keep Review open while updating. */
  const canOpenReview = status === "current" && !inDoubt;
  const stayInReview = reviewStaysOpen(status) && !inDoubt;
  if (asked && saveOpen) setSaveOpen(false);
  const showCompletion = useCallback((label: string, description: string) => setCompletion((current) => ({
    revision: (current?.revision ?? 0) + 1,
    label,
    description,
  })), []);

  useEffect(() => {
    if (!completion || session.view !== "review") return;
    const frame = requestAnimationFrame(() => completionRef.current?.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "start",
    }));
    return () => cancelAnimationFrame(frame);
  }, [completion, session.view]);

  const run = useCallback((switchToReview: boolean, announce: boolean) => {
    if (asked || input === undefined || inputSignature === undefined) return;
    const result = calculateDivePlan(input);
    const diagnostics = result.ok
      ? [...result.warnings, ...(result.errors ?? [])]
      : [...result.warnings, ...result.errors];
    onSessionChange((current) => ({
      ...current,
      diagnostics,
      attemptedInputSignature: inputSignature,
      ...(result.ok ? {
        calculated: {
          input,
          plan: result.value,
          inputSignature,
          sourceSignature,
        },
        ...(switchToReview ? { view: "review" as const } : {}),
      } : {}),
    }));
    if (result.ok) {
      if (announce) showCompletion("Plan calculation complete", "Current inputs match the displayed result; review all diagnostics before saving.");
    }
  }, [asked, input, inputSignature, onSessionChange, showCompletion, sourceSignature]);

  // A source that becomes unavailable supersedes the earlier result, even if it later returns unchanged.
  useEffect(() => {
    if (!resolved.ok) onSessionChange(invalidateForUnavailableSource);
  }, [onSessionChange, resolved.ok]);

  useEffect(() => {
    if (status !== "updating") return;
    const timer = window.setTimeout(() => run(false, false), AUTO_RECALCULATE_MS);
    return () => window.clearTimeout(timer);
  }, [run, status]);

  useEffect(() => {
    if (session.view !== "review" || stayInReview) return;
    onSessionChange((current) => current.view === "review" ? { ...current, view: "setup" } : current);
  }, [onSessionChange, stayInReview, session.view]);

  const selectView = (view: PlanWorkspaceView) => {
    if (view === "review" && !canOpenReview) return;
    if (view === "setup") setCompletion(undefined);
    onSessionChange((current) => ({ ...current, view }));
  };

  const reviewSourceTanks = selectableTanks(tankBank);
  const reviewGasOnly = isGasOnlyPlan(draft);
  const reviewGasSwitches: readonly ReviewGasSwitch[] = (draft.mode === "oc" ? draft.decoGases : draft.bailoutGases)
    .map((gas) => ({
      key: gas.key,
      name: reviewGasDisplayName(gas, reviewSourceTanks, reviewGasOnly),
      included: gas.enabled !== false,
      role: gas.role === "bailout" ? "bailout" as const : "deco" as const,
    }));
  const toggleReviewGas = (key: string, included: boolean) => {
    // A completion or save notice describes the result the switch supersedes.
    setCompletion(undefined);
    onDraftChange(withGasIncluded(draft, key, included));
  };
  // Review is disabled in Setup while a plan needs attention; only Review can offer its switches.
  const description = asked ? SYNC.copyStatus : status === "needs-attention" && session.view === "review"
    ? "Current inputs could not produce a plan. Switch a gas back on here, or fix the diagnostics in Setup."
    : statusDescription[status];

  const save = async (title: string) => {
    if (!plans || !session.calculated || !calculatedIsCurrent || asked) return;
    const result = plans.create({
      title,
      normalizedInputSnapshot: session.calculated.input,
      calculatedPlan: session.calculated.plan,
      warnings: session.calculated.plan.diagnostics,
    });
    if (!result.ok) onSessionChange((current) => ({
      ...current,
      diagnostics: [{ code: result.error.code, severity: "error", message: result.error.message }],
    }));
    else {
      setSaveOpen(false);
      onStorageChange?.();
      // The app says it when a plan could not be stored after all.
      if (await plans.stored()) showCompletion("Snapshot saved locally", `${title} is now available in Saved plans.`);
    }
  };

  const setupAction = asked ? <ActionButton disabled>{SYNC.waitingAction}</ActionButton> : status === "draft" || (status === "needs-attention" && !session.calculated)
    ? <ActionButton onClick={() => run(true, true)}>Calculate plan</ActionButton>
    : status === "current"
      ? <ActionButton onClick={() => selectView("review")}>Review plan</ActionButton>
      : status === "source-changed"
        ? <ActionButton onClick={() => run(true, true)}>Update plan</ActionButton>
        : status === "updating"
          ? <ActionButton disabled>Updating plan…</ActionButton>
          : status === "source-unavailable"
            ? <ActionButton disabled>Resolve Tank Bank source</ActionButton>
            : status === "cylinder-shared"
              ? <ActionButton disabled>Resolve shared cylinder</ActionButton>
              : <ActionButton disabled>Fix inputs</ActionButton>;
  // Saving is the next step only for a plan with nothing unsafe in it. An unsafe one leads back to its inputs.
  const calculatedPlan = calculatedIsCurrent ? session.calculated?.plan : undefined;
  const unsafe = calculatedPlan !== undefined && [calculatedPlan, calculatedPlan.bailoutPlan].some((plan) =>
    plan?.safetyStatus === "unsafe" || plan?.diagnostics.some((item) => item.severity === "error"));
  const canSaveFromBar = calculatedPlan !== undefined && !unsafe && !asked;
  const action = session.view === "review" && stayInReview
    ? canSaveFromBar
      ? <ActionButton onClick={() => setSaveOpen(true)}>Save snapshot</ActionButton>
      : <ActionButton onClick={() => selectView("setup")}>Edit inputs</ActionButton>
    : setupAction;
  const summaryGas = resolved.gases[0]?.name ?? (draft.mode === "oc" ? draft.bottomGas.name : draft.diluent.name);
  const summary = `${draft.mode.toUpperCase()} · ${formatDepth(draft.depthM, preferences.depth)} · ${draft.bottomTimeMinutes} min · ${summaryGas} · GF ${draft.gfLowPercent}/${draft.gfHighPercent}`;
  const reviewDisabled = session.view === "review" ? !stayInReview : !canOpenReview;

  return <>
    <PageHeader
      description="Build a deterministic square-profile OC or CCR plan (low and high setpoint) with explicit gas, equipment, consumption, and reserve assumptions."
      title="Plan"
    />
    <section aria-label="Current plan" className="bf-plan-context">
      <SegmentedControl
        hideLabel
        label="Plan workspace"
        onChange={selectView}
        options={[
          { value: "setup", label: "Setup" },
          { value: "review", label: "Review", disabled: reviewDisabled },
        ]}
        value={session.view}
      />
      <div className="bf-plan-context__summary">
        <span>Current plan</span>
        <strong>{summary}</strong>
        <small>{description}</small>
      </div>
      <div className="bf-plan-context__actions">
        <WorkspaceStatusBadge className="bf-plan-status" state={status} tone={asked ? "caution" : statusTone[status]}>{asked ? SYNC.waitingAction : statusLabel[status]}</WorkspaceStatusBadge>
        {action}
      </div>
    </section>
    {session.view === "setup" ? <div className="bf-plan-setup">
      {status === "needs-attention" && <WarningList items={diagnosticItems(session.diagnostics, preferences.depth)} title="Calculation diagnostics" />}
      <WarningList items={diagnosticItems(resolved.diagnostics, preferences.depth)} title="Tank Bank sources unavailable" />
      <WarningList items={diagnosticItems(sharedSources, preferences.depth)} title="Shared Tank Bank cylinders" />
      <PlannerEditor draft={draft} folds={folds} onChange={onDraftChange} preferences={preferences} tankBank={tankBank} tankBankNow={tankBankNow} unavailableSources={resolved.unavailableSources} />
    </div> : stayInReview ? <PlanResultView
      attentionDiagnostics={status === "needs-attention"
        ? diagnosticItems(session.diagnostics, preferences.depth)
        : undefined}
      completion={calculatedIsCurrent && completion
        ? <CompletionNotice containerRef={completionRef} description={completion.description} key={completion.revision} label={completion.label} />
        : undefined}
      onSave={unsafe && !asked ? () => setSaveOpen(true) : undefined}
      calculatedInput={calculatedIsCurrent ? session.calculated?.input : undefined}
      onToggleReviewGas={toggleReviewGas}
      plan={calculatedIsCurrent ? session.calculated?.plan : undefined}
      preferences={preferences}
      reviewGasSwitches={reviewGasSwitches}
      statusNotice={asked ? SYNC.copyStatus : status === "updating" ? statusDescription.updating : undefined}
    /> : <Panel eyebrow={statusLabel[status]} title="Plan review unavailable">
      <p>{description}</p>
    </Panel>}
    <SavePlanDialog
      defaultName={`${draft.mode.toUpperCase()} · ${formatDepth(draft.depthM, preferences.depth)} · ${draft.bottomTimeMinutes} min`}
      onCancel={() => setSaveOpen(false)}
      onSave={save}
      open={saveOpen}
    />
  </>;
}
