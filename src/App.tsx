import { useCallback, useMemo, useState } from "react";
import { Button, DialogFrame, TextField } from "barefoot-design";
import { ENGINE_VERSION } from "./engine/planner";
import { DIVER_NAME_MAX_LENGTH, readDiverName, storeDiverName } from "./platform/diverName";
import { applyDisplayTheme, readDisplayTheme, storeDisplayTheme, type DisplayTheme } from "./platform/displayTheme";
import {
  createSavedPlansStore,
  createTankBankStore,
  storageOptions,
  type SavedPlanRecord,
  type TankRecord,
} from "./storage";
import {
  AppShell,
  CompletionNotice,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  Panel,
  SegmentedControl,
  WarningList,
  type NavigationItem,
  type RouteKey,
} from "./ui";
import { AccountDialog, cameBackFromSignIn } from "./app/AccountDialog";
import { accountRowValue, useAccountStatus } from "./app/accountStatus";
import CavePage from "./app/CavePage";
import { collectCaveDiagnostics } from "./app/caveDiagnostics";
import { createInitialCaveWorkspaceSession, type CaveWorkspaceSession } from "./app/caveWorkspace";
import { ActionButton } from "./app/controls";
import { formatDiagnostic } from "./app/diagnosticText";
import { DEFAULT_PREFERENCES, type UnitPreferences } from "./app/helpers";
import { DEFAULT_PLAN_DRAFT, type PlanDraft } from "./app/planning";
import PlanPage from "./app/PlanPage";
import { buildRecalculation } from "./app/recalculation";
import { PlanResultView } from "./app/PlanResultView";
import { createInitialPlanWorkspaceSession, type PlanWorkspaceSession } from "./app/planWorkspace";
import { SavedPlansPage } from "./app/SavedPlansPage";
import { TankBankPage } from "./app/TankBankPage";
import { createInitialToolsSessionState, type ToolsSessionState } from "./app/toolsSession";
import {
  applyToolPlanPatch,
  describeToolPlanPatch,
  draftFromCylinder,
  toolPlanPatchError,
  type ToolPlanPatch,
} from "./app/toolUse";
import ToolsPage from "./app/ToolsPage";

const SAFETY_KEY = "barefoot-dive:safety-acknowledged";
const PREFERENCES_KEY = "barefoot-dive:preferences";

function readSafetyAcknowledgement(): boolean {
  try {
    return localStorage.getItem(SAFETY_KEY) === "true";
  } catch {
    return false;
  }
}

function readPreferences(): UnitPreferences {
  try {
    const stored = localStorage.getItem(PREFERENCES_KEY);
    if (!stored) return DEFAULT_PREFERENCES;
    const parsed = JSON.parse(stored) as Partial<UnitPreferences>;
    return {
      depth: parsed.depth === "metric" ? "metric" : "imperial",
      pressure: parsed.pressure === "bar" ? "bar" : "psi",
      cylinderCapacity: parsed.cylinderCapacity === "metric" ? "metric" : "imperial",
    };
  } catch {
    return DEFAULT_PREFERENCES;
  }
}

function SafetyGate({ onAcknowledge }: { readonly onAcknowledge: (storageError?: string) => void }) {
  return <DialogFrame focusSelector="[data-safety-accept]" mustAnswer open presentation="modal" titleId="safety-title">
    <div aria-describedby="safety-description" aria-labelledby="safety-title" className="bf-dialog__panel bf-safety-notice" role="group">
      <div>
        <p className="bf-eyebrow bf-eyebrow--warning">Before you plan</p>
        <h1 className="bf-dialog__title" id="safety-title">Decision support, not life-support equipment</h1>
      </div>
      <p className="bf-dialog__description" id="safety-description">Barefoot Planner does not replace training, team procedures, a dive computer, analyzed gas, manufacturer limits, or independent plan verification. Cave outputs are experimental. Confirm every gas and cylinder before use.</p>
      <ul className="bf-safety-list">
        <li>I will independently verify the plan and contingency gas.</li>
        <li>I will use final analyzer readings and current cylinder pressures.</li>
        <li>I understand software and convention differences can change decompression.</li>
      </ul>
      <div className="bf-dialog__actions">
        <Button
          data-safety-accept=""
          onClick={() => {
            try {
              localStorage.setItem(SAFETY_KEY, "true");
              onAcknowledge();
            } catch (error) {
              onAcknowledge(error instanceof Error ? error.message : "Safety acknowledgement could not be persisted.");
            }
          }}
          variant="primary"
        >I understand and accept</Button>
      </div>
    </div>
  </DialogFrame>;
}

function SettingsDialog({
  open,
  startAtName,
  diverName,
  preferences,
  theme,
  onChange,
  onDiverNameChange,
  onThemeChange,
  onClose,
}: {
  readonly open: boolean;
  /** Opens with the focus on the name instead of on Done. */
  readonly startAtName: boolean;
  readonly diverName: string;
  readonly preferences: UnitPreferences;
  readonly theme: DisplayTheme;
  readonly onChange: (next: UnitPreferences) => void;
  readonly onDiverNameChange: (next: string) => void;
  readonly onThemeChange: (next: DisplayTheme) => void;
  readonly onClose: () => void;
}) {
  return <DialogFrame focusSelector={startAtName ? "[name='diver-name']" : "[data-settings-done]"} onCancel={onClose} open={open} presentation="modal" titleId="settings-title">
    <div className="bf-dialog__panel">
      <div>
        <p className="bf-eyebrow">Local preferences</p>
        <h2 className="bf-dialog__title" id="settings-title">Settings</h2>
      </div>
      <div className="bf-settings-fields">
        <TextField
          hint="Optional. Its initials show on the menu button. It stays on this device and is never synced or sent."
          label="Your name"
          maxLength={DIVER_NAME_MAX_LENGTH}
          name="diver-name"
          onChange={onDiverNameChange}
          value={diverName}
        />
        <SegmentedControl
          hint="Sunlight is a white, high-contrast theme for a bright deck."
          label="Display"
          onChange={onThemeChange}
          options={[{ value: "dark", label: "Dark" }, { value: "light-hc", label: "Sunlight" }]}
          value={theme}
        />
        <SegmentedControl
          label="Depth and distance"
          onChange={(depth) => onChange({ ...preferences, depth })}
          options={[{ value: "imperial", label: "Feet" }, { value: "metric", label: "Meters" }]}
          value={preferences.depth}
        />
        <SegmentedControl
          label="Cylinder pressure"
          onChange={(pressure) => onChange({ ...preferences, pressure })}
          options={[{ value: "psi", label: "PSI" }, { value: "bar", label: "Bar" }]}
          value={preferences.pressure}
        />
        <SegmentedControl
          label="Cylinder capacity"
          onChange={(cylinderCapacity) => onChange({ ...preferences, cylinderCapacity })}
          options={[{ value: "imperial", label: "Rated ft³" }, { value: "metric", label: "Water-volume L" }]}
          value={preferences.cylinderCapacity}
        />
      </div>
      <p className="bf-dialog__description">Canonical calculations remain meters, seconds, ambient bar absolute, cylinder bar gauge, surface liters, and gas fractions. Display preferences are independent.</p>
      <p className="bf-field__hint">App {__APP_VERSION__} · Calculation engine {ENGINE_VERSION}</p>
      <div className="bf-dialog__actions"><Button data-settings-done="" onClick={onClose} variant="primary">Done</Button></div>
    </div>
  </DialogFrame>;
}

function SavedPlanDetail({
  record,
  preferences,
  onBack,
}: {
  readonly record: SavedPlanRecord;
  readonly preferences: UnitPreferences;
  readonly onBack: () => void;
}) {
  const caveDiagnostics = record.caveResultSnapshot
    ? collectCaveDiagnostics(record.warnings, record.caveResultSnapshot)
    : [];
  const caveUnsafe = caveDiagnostics.some((item) => item.severity === "error");
  return <>
    <PageHeader
      actions={<ActionButton onClick={onBack} quiet>Back to library</ActionButton>}
      description={`Immutable revision ${record.revision} · ${record.engineVersion} · ${record.createdAt}`}
      eyebrow={record.caveResultSnapshot
        ? caveUnsafe ? "SAVED CAVE SNAPSHOT · UNSAFE" : "SAVED CAVE SNAPSHOT"
        : "SAVED PLAN SNAPSHOT"}
      title={record.title}
      tone={caveUnsafe ? "danger" : undefined}
    />
    {record.engineVersion !== ENGINE_VERSION && <WarningList items={[{
      id: "older-engine",
      message: `This revision was calculated with ${record.engineVersion}. Recalculate from the library to create a new revision with ${ENGINE_VERSION}.`,
      severity: "warning",
    }]} title="Version status" />}
    {record.caveResultSnapshot && <>
      <WarningList items={caveDiagnostics.map((item, index) => {
        const message = formatDiagnostic(item, preferences.depth);
        return {
          id: `stored-cave-${item.code}-${index}`,
          message: item.field ? `${message} (${item.field})` : message,
          severity: item.severity,
        };
      })} title="Stored cave calculation diagnostics" />
      <Panel
        eyebrow={caveUnsafe ? "Stored safety errors · do not use" : "Experimental cave context retained"}
        title="Cave snapshot"
      >
        <p>{record.caveInputSnapshot?.route.length ?? 0} route legs · {record.caveResultSnapshot.scenarios.length} failure scenarios · limiting resource: {record.caveResultSnapshot.limitingResource}</p>
      </Panel>
    </>}
    <PlanResultView
      calculatedInput={record.normalizedInputSnapshot}
      plan={record.calculatedPlan}
      preferences={preferences}
      title={record.caveResultSnapshot ? "Stored base decompression output" : "Stored calculated output"}
    />
  </>;
}

export default function App() {
  const stores = useMemo(() => {
    try {
      const options = storageOptions();
      return {
        tankBank: createTankBankStore(options),
        savedPlans: createSavedPlansStore(options),
        error: undefined,
      };
    } catch (error) {
      return {
        tankBank: undefined,
        savedPlans: undefined,
        error: error instanceof Error ? error.message : "Local storage is unavailable.",
      };
    }
  }, []);
  const [acknowledged, setAcknowledged] = useState(readSafetyAcknowledgement);
  const [preferences, setPreferences] = useState(readPreferences);
  const [theme, setTheme] = useState(readDisplayTheme);
  const [route, setRoute] = useState<RouteKey>("plan");
  const [diverName, setDiverName] = useState(readDiverName);
  const [accountOpen, setAccountOpen] = useState(cameBackFromSignIn);
  const [accountStatus, reportAccountStatus] = useAccountStatus(accountOpen);
  const [settingsOpen, setSettingsOpen] = useState<"settings" | "name">();
  const [globalError, setGlobalError] = useState<string>();
  const [openedRecord, setOpenedRecord] = useState<SavedPlanRecord>();
  const [planDraft, setPlanDraft] = useState<PlanDraft>(() => structuredClone(DEFAULT_PLAN_DRAFT));
  const [planSession, setPlanSession] = useState<PlanWorkspaceSession>(createInitialPlanWorkspaceSession);
  const [caveSession, setCaveSession] = useState<CaveWorkspaceSession>(createInitialCaveWorkspaceSession);
  const [pendingToolPatch, setPendingToolPatch] = useState<ToolPlanPatch>();
  const [planNotice, setPlanNotice] = useState<{ readonly revision: number; readonly label: string; readonly description: string }>();
  const [toolsSession, setToolsSession] = useState<ToolsSessionState>(createInitialToolsSessionState);
  const [dataRevision, setDataRevision] = useState(0);
  // Signing in leaves the page, and none of this is stored: what differs from the start would be lost.
  const unsavedWork = () => JSON.stringify([planDraft, planSession, caveSession, toolsSession]);
  const [workAtStart] = useState(unsavedWork);

  const saveDiverName = (next: string) => {
    setDiverName(next);
    try {
      storeDiverName(next);
    } catch (error) {
      setGlobalError(error instanceof Error ? error.message : "Your name could not be stored.");
    }
  };
  const savePreferences = (next: UnitPreferences) => {
    setPreferences(next);
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(next));
    } catch (error) {
      setGlobalError(error instanceof Error ? error.message : "Preferences could not be stored.");
    }
  };
  const saveTheme = (next: DisplayTheme) => {
    setTheme(next);
    applyDisplayTheme(next);
    try {
      storeDisplayTheme(next);
    } catch (error) {
      setGlobalError(error instanceof Error ? error.message : "The display theme could not be stored.");
    }
  };
  const savedCountResult = stores.savedPlans?.list({ archived: false });
  const savedCount = savedCountResult?.ok ? savedCountResult.value.length : 0;
  const navigation: readonly NavigationItem[] = [
    { key: "plan", label: "Plan" },
    { key: "cave", label: "Cave" },
    { key: "tools", label: "Tools" },
    { key: "tanks", label: "Tank bank" },
    { key: "plans", label: "Saved plans", ...(savedCount > 0 ? { count: savedCount } : {}) },
  ];
  const reportError = useCallback((message: string) => setGlobalError(message), []);
  const refreshData = useCallback(() => setDataRevision((revision) => revision + 1), []);
  const showPlanNotice = (label: string, description: string) => setPlanNotice((current) => ({
    revision: (current?.revision ?? 0) + 1,
    label,
    description,
  }));

  const useCylinder = (record: TankRecord) => {
    setPlanDraft(draftFromCylinder(record));
    setPlanSession(createInitialPlanWorkspaceSession());
    showPlanNotice("Plan started", `Started a new plan with ${record.name}.`);
    setOpenedRecord(undefined);
    setRoute("plan");
  };
  const requestToolPatch = (patch: ToolPlanPatch) => {
    const patchError = toolPlanPatchError(planDraft, patch);
    if (patchError) {
      reportError(patchError);
      return;
    }
    if (patch.kind === "best-mix") {
      const assignedId = planDraft.bottomGas.cylinderId;
      const listed = stores.tankBank?.list({ archived: false });
      const assigned = listed?.ok
        ? listed.value.find((record) => record.id === assignedId)
        : undefined;
      const exactMatch = assigned
        && Math.abs(assigned.gas.oxygen * 100 - patch.oxygenPercent) < 1e-9
        && Math.abs(assigned.gas.helium * 100 - patch.heliumPercent) < 1e-9;
      setPendingToolPatch({
        ...patch,
        preserveCylinderId: exactMatch ? assigned.id : undefined,
      });
      return;
    }
    setPendingToolPatch(patch);
  };
  if (!acknowledged) {
    return <SafetyGate onAcknowledge={(storageError) => {
      setAcknowledged(true);
      if (storageError) setGlobalError(storageError);
    }} />;
  }

  let content;
  if (openedRecord) {
    content = <SavedPlanDetail onBack={() => setOpenedRecord(undefined)} preferences={preferences} record={openedRecord} />;
  } else if (route === "plan") {
    content = <PlanPage
      draft={planDraft}
      onDraftChange={(next) => {
        setPlanDraft(next);
        setPlanNotice(undefined);
      }}
      onSessionChange={setPlanSession}
      onStorageChange={refreshData}
      plans={stores.savedPlans}
      preferences={preferences}
      session={planSession}
      tankRevision={dataRevision}
      tanks={stores.tankBank}
    />;
  } else if (route === "cave") {
    content = <CavePage
      onSessionChange={setCaveSession}
      onStorageChange={refreshData}
      plans={stores.savedPlans}
      preferences={preferences}
      session={caveSession}
      tankRevision={dataRevision}
      tanks={stores.tankBank}
    />;
  } else if (route === "tools") {
    content = <ToolsPage
      onError={reportError}
      onRequestPlanPatch={requestToolPatch}
      onSessionChange={setToolsSession}
      planMode={planDraft.mode}
      session={toolsSession}
      tankRevision={dataRevision}
      tanks={stores.tankBank}
      units={preferences}
    />;
  } else if (route === "tanks") {
    content = stores.tankBank
      ? <TankBankPage onError={reportError} onRecordsChange={refreshData} onSelectCylinder={useCylinder} store={stores.tankBank} units={preferences} />
      : <><PageHeader title="Tank Bank" /><EmptyState title="Tank Bank unavailable">Local storage is unavailable, so equipment records cannot be changed.</EmptyState></>;
  } else {
    content = stores.savedPlans
      ? <SavedPlansPage
          currentEngineVersion={ENGINE_VERSION}
          depthUnits={preferences.depth}
          onError={reportError}
          onOpenPlan={(_, record) => setOpenedRecord(record)}
          onRecalculate={(record) => buildRecalculation(record, reportError)}
          onRecordsChange={refreshData}
          store={stores.savedPlans}
        />
      : <><PageHeader title="Saved plans" /><EmptyState title="Saved plans unavailable">Local storage is unavailable, so saved plan snapshots cannot be opened.</EmptyState></>;
  }

  return <AppShell
    accountRow={accountStatus === "off" ? undefined : { value: accountRowValue(accountStatus), onOpen: () => setAccountOpen(true) }}
    activeRoute={route}
    appVersion={__APP_VERSION__}
    diverName={diverName}
    engineVersion={ENGINE_VERSION}
    navigation={navigation}
    onNavigate={(next) => {
      setOpenedRecord(undefined);
      setSettingsOpen(undefined);
      setRoute(next);
    }}
    onAddName={() => setSettingsOpen("name")}
    onOpenSettings={() => setSettingsOpen("settings")}
  >
    {(stores.error || globalError) && <WarningList items={[{
      id: "application-error",
      message: stores.error ?? globalError ?? "Unknown application error.",
      severity: "error",
    }]} title="Application status" />}
    {globalError && <div className="bf-inline-actions"><ActionButton onClick={() => setGlobalError(undefined)} quiet>Dismiss error</ActionButton></div>}
    {route === "plan" && planNotice && <CompletionNotice
      actions={<ActionButton onClick={() => setPlanNotice(undefined)} quiet>Dismiss</ActionButton>}
      description={planNotice.description}
      key={planNotice.revision}
      label={planNotice.label}
    />}
    {content}
    <AccountDialog hasUnsavedWork={() => unsavedWork() !== workAtStart} onClose={() => setAccountOpen(false)} onStatus={reportAccountStatus} open={accountOpen} />
    <SettingsDialog
      onChange={savePreferences}
      onClose={() => setSettingsOpen(undefined)}
      diverName={diverName}
      onDiverNameChange={saveDiverName}
      onThemeChange={saveTheme}
      open={settingsOpen !== undefined}
      startAtName={settingsOpen === "name"}
      preferences={preferences}
      theme={theme}
    />
    <ConfirmDialog
      cancelLabel="Keep checking"
      confirmLabel="Apply to current Plan"
      description={pendingToolPatch ? describeToolPlanPatch(planDraft, pendingToolPatch, preferences.cylinderCapacity) : ""}
      onCancel={() => setPendingToolPatch(undefined)}
      onConfirm={() => {
        if (!pendingToolPatch) return;
        const description = describeToolPlanPatch(planDraft, pendingToolPatch, preferences.cylinderCapacity);
        setPlanDraft((current) => applyToolPlanPatch(current, pendingToolPatch));
        setPlanSession((current) => ({ ...current, view: "setup" }));
        setPendingToolPatch(undefined);
        showPlanNotice("Plan updated", description);
        setOpenedRecord(undefined);
        setRoute("plan");
      }}
      open={Boolean(pendingToolPatch)}
      title="Apply this exact change?"
    />
  </AppShell>;
}
