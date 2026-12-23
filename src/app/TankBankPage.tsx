/* eslint-disable react-hooks/set-state-in-effect */
import { useCallback, useEffect, useState } from "react";
import { Callout, DeleteIcon, InlineFlag } from "barefoot-design";
import { calculateMOD } from "../calculations";
import { DEFAULT_ENVIRONMENT } from "../domain/defaults";
import type { CylinderRole } from "../domain/types";
import {
  CompletionNotice,
  ConfirmDialog,
  EmptyState,
  MoreActions,
  NumberInput,
  PageHeader,
  Panel,
  RecordRow,
  ResultMetric,
  SegmentedControl,
  WarningList,
  type WarningItem,
} from "../ui";
import {
  capacityInputValue,
  capacityLabel,
  capacityUnit,
  depthUnit,
  formatDepth,
  formatDepthBound,
  fillDifferences,
  fillWords,
  formatPressure,
  pressureInputStep,
  pressureInputToCanonical,
  pressureInputValue,
  ratedCapacityFromCanonical,
  waterVolumeFromRatedCapacity,
  type UnitPreferences,
} from "./helpers";
import { ActionButton, OptionalDepthField, SelectField, TextField } from "./controls";
import { PLAN_STOP_INCREMENT_M } from "./planning";
import {
  draftStateFromRecord,
  EMPTY_TANK_BANK_DRAFT,
  keepTyped,
  modSwitchDepthM,
  roleStoresSwitchDepth,
  TANK_BANK_ROLES,
  tankBankDraftModM,
  toTankDraft,
  validateTankBankDraft,
  type TankBankDraftState,
} from "./tankBankDraft";
import { SYNC } from "./syncWords";
import { fillConflicts, type TankBankStore } from "../storage/tankBank";
import type {
  TankRecord,
  StorageDiagnostic,
} from "../storage/types";

function failureMessage(error: StorageDiagnostic): string {
  return `${error.message} (${error.code})`;
}
const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 59)}…` : text);
function quarantineItems(diagnostics: readonly StorageDiagnostic[]): WarningItem[] {
  return [
    ...diagnostics.map((item, index): WarningItem => {
      const record = item.record;
      if (!record) return { id: `quarantined-${index}`, message: item.message, severity: "warning" };
      const label = record.name || record.id;
      const subject = `Stored record ${record.index + 1}${label ? ` (“${clip(label)}”)` : ""}`;
      return {
        id: `quarantined-${record.index}`,
        message: record.fields.includes("record")
          ? `${subject} is not a cylinder record.`
          : `${subject} has missing or invalid fields: ${record.fields.join(", ")}.`,
        severity: "warning",
      };
    }),
    {
      id: "quarantine-handling",
      message: "Quarantined records stay unchanged in local storage and are not listed here or offered to Plan, Cave, or Tools. Valid cylinders load normally; re-create a quarantined cylinder to plan with it.",
      severity: "info",
    },
  ];
}

export type TankBankPageProps = {
  readonly store: TankBankStore;
  readonly units: UnitPreferences;
  readonly onError: (message: string, error?: StorageDiagnostic) => void;
  /** The diver says that the values of a cylinder they called wrong are right now. */
  readonly onConfirmValues?: (record: TankRecord) => void;
  /** The cylinder the editor has open, so that nothing else settles its values meanwhile. */
  readonly onEditing?: (id: string | undefined) => void;
  readonly onSelectCylinder?: (record: TankRecord) => void;
  readonly onRecordsChange?: (records: readonly TankRecord[]) => void;
  /** Rises when another device or tab changed records, so the list is read again. */
  readonly externalRevision?: number;
  /** Whether a deletion here reaches other devices. */
  readonly syncs?: boolean;
  /** Cylinders whose changes wait for the diver's word, since another account was signed in. */
  readonly waiting?: ReadonlySet<string>;
};

export function TankBankPage({
  store,
  units,
  onError,
  onConfirmValues,
  onEditing,
  onSelectCylinder,
  onRecordsChange,
  externalRevision = 0,
  syncs = false,
  waiting,
}: TankBankPageProps) {
  const [archived, setArchived] = useState(false);
  const [search, setSearch] = useState("");
  const [role, setRole] = useState<CylinderRole | "">("");
  const [gas, setGas] = useState("");
  const [records, setRecords] = useState<readonly TankRecord[]>([]);
  const [editing, setEditing] = useState<{ id?: string; opened?: TankRecord; draft: TankBankDraftState }>();
  const [completion, setCompletion] = useState<{ readonly revision: number; readonly label: string; readonly description: string }>();
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<TankRecord>();
  const [quarantined, setQuarantined] = useState<readonly StorageDiagnostic[]>([]);
  const [readError, setReadError] = useState<StorageDiagnostic>();
  const editedId = editing?.id;
  useEffect(() => {
    onEditing?.(editedId);
    return () => onEditing?.(undefined);
  }, [editedId, onEditing]);
  const filtered = Boolean(search.trim() || gas.trim() || role);
  const refresh = useCallback(() => {
    const result = store.list({
      unchecked: true,
      archived,
      search,
      gas,
      ...(role ? { role } : {}),
    });
    if (!result.ok) {
      setReadError(result.error);
      setQuarantined([]);
      setRecords([]);
      onError(failureMessage(result.error), result.error);
      return;
    }
    setReadError(undefined);
    setQuarantined(result.diagnostics.filter((item) => item.code === "STORAGE_RECORD_QUARANTINED"));
    setRecords(result.value);
    onRecordsChange?.(result.value);
  }, [archived, gas, onError, onRecordsChange, role, search, store]);
  useEffect(() => {
    void externalRevision;
    refresh();
  }, [externalRevision, refresh]);
  const mutate = (
    result:
      | ReturnType<TankBankStore["create"]>
      | ReturnType<TankBankStore["edit"]>
      | ReturnType<TankBankStore["duplicate"]>
      | ReturnType<TankBankStore["archive"]>
      | ReturnType<TankBankStore["restore"]>
      | ReturnType<TankBankStore["delete"]>,
  ) => {
    if (!result.ok) {
      onError(failureMessage(result.error), result.error);
      return false;
    }
    setCompletion(undefined);
    refresh();
    return true;
  };
  const save = async () => {
    if (!editing || saving) return;
    const nextErrors = validateTankBankDraft(editing.draft);
    setErrors(nextErrors);
    if (nextErrors.length) return;
    // With what the editor opened with, so that a change another device made meanwhile to the rest stays.
    const result = editing.opened
      ? store.edit(
          editing.opened.id,
          toTankDraft(editing.draft, editing.opened),
          { record: editing.opened, draft: toTankDraft(draftStateFromRecord(editing.opened), editing.opened) },
        )
      : store.create(toTankDraft(editing.draft));
    if (mutate(result)) {
      // What was typed stays on screen until it is stored: the app says it when it could not be.
      setSaving(true);
      const isStored = await store.stored();
      setSaving(false);
      if (!isStored) return;
      setCompletion((current) => ({
        revision: (current?.revision ?? 0) + 1,
        label: editing.id ? "Cylinder updated locally" : "Cylinder saved locally",
        description: `${editing.draft.name.trim()} is now available in Tank Bank.`,
      }));
      setEditing((current) => (current === editing ? undefined : current));
    }
  };
  // Another device or tab changed the size, gas, or pressures since the editor opened, and so did the diver.
  const stored = editing?.opened && !saving ? store.get(editing.opened.id, { unchecked: true }) : undefined;
  const changedElsewhere = editing?.opened && stored?.ok && stored.value
    && fillConflicts(stored.value, toTankDraft(editing.draft, editing.opened), { record: editing.opened, draft: toTankDraft(draftStateFromRecord(editing.opened), editing.opened) })
    ? stored.value
    : undefined;
  const formatVolume = (record: TankRecord) =>
    `${ratedCapacityFromCanonical(record.waterVolumeL, record.workingPressureBar, units.cylinderCapacity).toFixed(1)} ${capacityUnit(units.cylinderCapacity)} ${units.cylinderCapacity === "imperial" ? "rated at working pressure" : "water volume"}`;
  const beginEdit = (record?: TankRecord) => {
    setCompletion(undefined);
    setErrors([]);
    setEditing({
      ...(record?.id ? { id: record.id, opened: record } : {}),
      draft: record ? draftStateFromRecord(record) : { ...EMPTY_TANK_BANK_DRAFT },
    });
  };
  const roleOptions = [
    { value: "", label: "All roles" },
    ...TANK_BANK_ROLES.map((value) => ({
      value,
      label: value[0].toUpperCase() + value.slice(1),
    })),
  ] as const;
  const mod = (record: TankRecord) => {
    const result = calculateMOD({
      oxygen: record.gas.oxygen,
      maximumPPO2: record.maximumPPO2,
      ...DEFAULT_ENVIRONMENT,
    });
    return result.ok
      ? formatDepthBound(result.value.depthM, units.depth, "upper")
      : "—";
  };
  const cylinderCapacityLabel = capacityLabel(units.cylinderCapacity);
  const editingModM = editing ? tankBankDraftModM(editing.draft) : undefined;
  const isSwitchDepthError = (item: string) => item.toLowerCase().includes("switch depth");
  const switchDepthError = errors.find(isSwitchDepthError);
  const revalidateSwitchDepth = (draft: TankBankDraftState) => setErrors(validateTankBankDraft(draft));
  return (
    // Nothing else can be begun, or typed, while a cylinder is on its way to storage.
    <div className="bf-tank-bank" inert={saving}>
      <PageHeader
        title="Tank Bank"
        description="Keep analyzed cylinders ready for explicit planner assignment."
        actions={<ActionButton disabled={Boolean(readError)} onClick={() => beginEdit()}>Add cylinder</ActionButton>}
      />
      {completion && <CompletionNotice description={completion.description} key={completion.revision} label={completion.label} />}
      {quarantined.length > 0 && <WarningList items={quarantineItems(quarantined)} title="Quarantined cylinder records" />}
      <Panel>
        <div className="bf-form-grid bf-form-grid--filters">
          <SegmentedControl
            label="View"
            options={[
              { value: "active", label: "Active" },
              { value: "archived", label: "Archived" },
            ]}
            value={archived ? "archived" : "active"}
            onChange={(value) => setArchived(value === "archived")}
          />
          <TextField
            label="Search"
            onChange={setSearch}
            placeholder="Name, id, or gas"
            spokenLabel="Search tanks"
            value={search}
          />
          <SelectField label="Role" spokenLabel="Filter by role" onChange={setRole} options={roleOptions} value={role} />
          <TextField
            label="Gas"
            onChange={setGas}
            placeholder="Gas name"
            spokenLabel="Filter by gas"
            value={gas}
          />
        </div>
      </Panel>
      {readError ? (
        <EmptyState title="Tank Bank could not be read">
          {`${failureMessage(readError)} The stored data has not been changed, and cylinders cannot be added or edited until it can be read.`}
        </EmptyState>
      ) : records.length === 0 ? (
        <EmptyState title={filtered ? "No matching cylinders" : archived ? "No archived cylinders" : quarantined.length > 0 ? "No usable cylinders" : "Tank Bank is empty"}>
          {
            filtered
              ? "No cylinder matches the current search and filters."
              : archived
                ? "Archived cylinders will appear here."
                : "Create a cylinder to make planner assignments explicit."
          }
        </EmptyState>
      ) : (
        <div className="bf-record-list">
          {records.map((record) => (
            <RecordRow
              key={record.id}
              title={record.name}
              note={record.unchecked ? SYNC.uncheckedNote : waiting?.has(record.id) ? SYNC.unclaimedNote : undefined}
              eyebrow={`${record.gas.name} · ${record.role ?? record.gas.role}`}
              actions={
                <>
                  {record.unchecked ? (
                    <ActionButton disabled={editing !== undefined} small onClick={() => onConfirmValues?.(record)} quiet>
                      {SYNC.unsureRight}
                    </ActionButton>
                  ) : (
                    <ActionButton
                      small
                      onClick={() => onSelectCylinder?.(record)}
                      quiet
                      disabled={!onSelectCylinder}
                    >
                      Use
                    </ActionButton>
                  )}
                  <ActionButton small onClick={() => beginEdit(record)} quiet>
                    Edit
                  </ActionButton>
                  <MoreActions label={`More actions for ${record.name}`}>
                    {!record.unchecked && <ActionButton
                      small
                      onClick={() => mutate(store.duplicate(record.id))}
                      quiet
                    >
                      Duplicate
                    </ActionButton>}
                    {archived ? (
                      <ActionButton
                        small
                        onClick={() => mutate(store.restore(record.id))}
                        quiet
                      >
                        Restore
                      </ActionButton>
                    ) : (
                      <ActionButton
                        small
                        onClick={() => mutate(store.archive(record.id))}
                        quiet
                      >
                        Archive
                      </ActionButton>
                    )}
                    <ActionButton icon={<DeleteIcon />} small onClick={() => setConfirm(record)} quiet>
                      Delete
                    </ActionButton>
                  </MoreActions>
                </>
              }
              facts={<>
                <ResultMetric
                  label="Gas"
                  value={`${Math.round(record.gas.oxygen * 100)}/${Math.round(record.gas.helium * 100)}`}
                  detail={`O₂ ${Math.round(record.gas.oxygen * 100)}% · He ${Math.round(record.gas.helium * 100)}%`}
                />
                <ResultMetric
                  label="Current"
                  value={formatPressure(record.currentPressureBar, units.pressure)}
                  detail={formatVolume(record)}
                />
                <ResultMetric
                  label="MOD"
                  value={mod(record)}
                  detail={
                    record.gas.switchDepthM !== undefined && roleStoresSwitchDepth(record.role ?? record.gas.role)
                      ? `Switch ${formatDepth(record.gas.switchDepthM, units.depth)} · Max PPO₂ ${record.maximumPPO2.toFixed(2)} bar`
                      : `Max PPO₂ ${record.maximumPPO2.toFixed(2)} bar`
                  }
                />
              </>}
            >
              {record.unchecked && <ul className="bf-account__issues">{fillWords(record, units).map(({ label, shown }) => <li key={label}>{`${label}: ${shown}`}</li>)}</ul>}
            </RecordRow>
          ))}
        </div>
      )}
      {editing && (
        <Panel
          title={editing.id ? "Edit cylinder" : "New cylinder"}
          eyebrow="Analyzer-first equipment record"
        >
          <div className="bf-form-grid">
            <TextField
              error={errors.find((item) => item.includes("name"))}
              label="Name"
              onChange={(name) => setEditing({ ...editing, draft: { ...editing.draft, name } })}
              spokenLabel="Cylinder name"
              value={editing.draft.name}
            />
            <TextField
              label="Gas name"
              onChange={(gasName) => setEditing({ ...editing, draft: { ...editing.draft, gasName } })}
              value={editing.draft.gasName}
            />
            <NumberInput
              hint={
                units.cylinderCapacity === "imperial"
                  ? "Rated surface capacity is converted with the cylinder working pressure."
                  : "Physical internal water volume used by metric cylinder specifications."
              }
              label={cylinderCapacityLabel}
              min={0}
              onChange={(event) =>
                setEditing({
                  ...editing,
                  draft: {
                    ...editing.draft,
                    waterVolumeL: waterVolumeFromRatedCapacity(
                      Number(event.target.value),
                      editing.draft.workingPressureBar,
                      units.cylinderCapacity,
                    ),
                  },
                })
              }
              step={0.1}
              value={capacityInputValue(
                editing.draft.waterVolumeL,
                editing.draft.workingPressureBar,
                units.cylinderCapacity,
              )}
            />
            <NumberInput
              label={`Working pressure (${units.pressure})`}
              min={0}
              onChange={(event) => {
                const capacity = ratedCapacityFromCanonical(
                  editing.draft.waterVolumeL,
                  editing.draft.workingPressureBar,
                  units.cylinderCapacity,
                );
                const workingPressureBar = pressureInputToCanonical(
                  Number(event.target.value),
                  units.pressure,
                  [
                    editing.draft.workingPressureBar,
                    editing.draft.currentPressureBar,
                  ],
                );
                setEditing({
                  ...editing,
                  draft: {
                    ...editing.draft,
                    workingPressureBar,
                    waterVolumeL: waterVolumeFromRatedCapacity(
                      capacity,
                      workingPressureBar,
                      units.cylinderCapacity,
                    ),
                  },
                });
              }}
              step={pressureInputStep(units.pressure)}
              value={pressureInputValue(
                editing.draft.workingPressureBar,
                units.pressure,
              )}
            />
            {(
              [
                ["currentPressureBar", `Current pressure (${units.pressure})`],
                ["minimumPressureBar", `Minimum pressure (${units.pressure})`],
                ["oxygen", "O₂ (%)"],
                ["helium", "He (%)"],
                ["maximumPPO2", "Maximum PPO₂ (bar)"],
              ] as const
            ).map(([key, label]) => (
              <NumberInput
                key={key}
                label={label}
                min={0}
                onChange={(event) => {
                  const inputValue = Number(event.target.value);
                  const pressureEquivalents = key === "currentPressureBar"
                    ? [editing.draft.currentPressureBar, editing.draft.workingPressureBar]
                    : key === "minimumPressureBar"
                      ? [editing.draft.minimumPressureBar, editing.draft.currentPressureBar]
                      : [];
                  const draft = {
                    ...editing.draft,
                    [key]: key.endsWith("PressureBar")
                      ? pressureInputToCanonical(inputValue, units.pressure, pressureEquivalents)
                      : inputValue,
                  };
                  setEditing({
                    ...editing,
                    draft,
                  });
                  if (key === "oxygen" || key === "helium" || key === "maximumPPO2") revalidateSwitchDepth(draft);
                }}
                step={
                  key === "maximumPPO2"
                    ? 0.05
                    : key === "oxygen" || key === "helium"
                      ? 1
                      : pressureInputStep(units.pressure)
                }
                value={
                  key.endsWith("PressureBar")
                    ? pressureInputValue(
                        editing.draft[key],
                        units.pressure,
                      )
                    : editing.draft[key]
                }
              />
            ))}
            <SelectField
              label="Role"
              onChange={(role) => {
                const draft = {
                  ...editing.draft,
                  role,
                  ...(roleStoresSwitchDepth(role) ? {} : { switchDepthM: undefined }),
                };
                setEditing({ ...editing, draft });
                revalidateSwitchDepth(draft);
              }}
              options={TANK_BANK_ROLES.map((item) => ({ value: item, label: item[0].toUpperCase() + item.slice(1) }))}
              spokenLabel="Cylinder role"
              value={editing.draft.role}
            />
            {roleStoresSwitchDepth(editing.draft.role) && <>
              <OptionalDepthField
                bound="max-ppo2"
                error={switchDepthError}
                gridM={PLAN_STOP_INCREMENT_M}
                hint={editingModM === undefined
                  ? "Optional. Leave blank for no stored switch depth."
                  : `Optional. MOD at this max PPO₂ is ${formatDepthBound(editingModM, units.depth, "upper")}.`}
                label={`Switch depth (${depthUnit(units.depth)})`}
                min={0}
                onChange={(next) => {
                  const draft = {
                    ...editing.draft,
                    ...(next === undefined ? { switchDepthM: undefined } : { switchDepthM: next }),
                  };
                  setEditing({
                    ...editing,
                    draft,
                  });
                  revalidateSwitchDepth(draft);
                }}
                units={units.depth}
                valueM={editing.draft.switchDepthM}
              />
              {editingModM !== undefined && <div className="bf-tank-switch-depth-actions">
                <ActionButton
                  onClick={() => {
                    const draft = { ...editing.draft, switchDepthM: modSwitchDepthM(editing.draft) };
                    setEditing({
                      ...editing,
                      draft,
                    });
                    revalidateSwitchDepth(draft);
                  }}
                  quiet
                  small
                >
                  Use MOD
                </ActionButton>
              </div>}
            </>}
          </div>
          {errors.length > 0 && (
            <ul className="bf-field-errors">
              {errors.map((error) => (
                <li key={error}><InlineFlag tone="alert">{error}</InlineFlag></li>
              ))}
            </ul>
          )}
          {changedElsewhere && <div className="bf-tank-changed"><Callout
            actions={<>
              <ActionButton onClick={() => beginEdit(changedElsewhere)} quiet>{SYNC.editTheirs}</ActionButton>
              <ActionButton onClick={() => setEditing({ ...editing, opened: changedElsewhere, draft: keepTyped(editing.draft, editing.opened!, changedElsewhere) })} quiet>{SYNC.editMine}</ActionButton>
            </>}
            announce
            title={SYNC.editTitle}
            tone="caution"
          ><p>{SYNC.editBody}</p>
            <ul className="bf-account__issues">{fillDifferences(changedElsewhere, toTankDraft(editing.draft, editing.opened), units).map(({ label, a, b }) => <li key={label}>{SYNC.editLine(label, a, b)}</li>)}</ul>
          </Callout></div>}
          <div className="bf-inline-actions bf-inline-actions--start">
            <ActionButton disabled={Boolean(readError) || changedElsewhere !== undefined} onClick={save}>Save cylinder</ActionButton>
            <ActionButton onClick={() => setEditing(undefined)} quiet>
              Cancel
            </ActionButton>
          </div>
        </Panel>
      )}
      <ConfirmDialog
        destructive
        confirmLabel="Delete cylinder"
        description={`Delete “${confirm?.name ?? "this cylinder"}” permanently from the local Tank Bank.${syncs ? ` ${SYNC.deleteEverywhere}` : ""}`}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => {
          if (confirm) {
            const result = store.delete(confirm.id);
            if (mutate(result)) setConfirm(undefined);
          }
        }}
        open={Boolean(confirm)}
        title="Delete this cylinder?"
      />
    </div>
  );
}
