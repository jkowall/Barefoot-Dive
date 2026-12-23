import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Callout, DialogFrame, TextField } from "barefoot-design";
import { ENGINE_VERSION } from "./engine/planner";
import { DIVER_NAME_MAX_LENGTH, readDiverName, storeDiverName } from "./platform/diverName";
import { applyDisplayTheme, readDisplayTheme, storeDisplayTheme, type DisplayTheme } from "./platform/displayTheme";
import type { SavedPlanRecord, TankRecord } from "./storage";
import type { Library } from "./storage/library";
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
import { DEFAULT_PREFERENCES, fillDifferences, type UnitPreferences } from "./app/helpers";
import { DEFAULT_PLAN_DRAFT, staleCopies, withCurrentGases, withKeptCopies, type PlanDraft } from "./app/planning";
import { cylindersIn, NO_PINS, pinChanged, pinnedRecords, pinsInUse, withoutPins, withPins, type Pins } from "./app/pinnedTanks";
import PlanPage from "./app/PlanPage";
import { buildRecalculation } from "./app/recalculation";
import { PlanResultView } from "./app/PlanResultView";
import { createInitialPlanWorkspaceSession, type PlanWorkspaceSession } from "./app/planWorkspace";
import { SavedPlansPage } from "./app/SavedPlansPage";
import { needsAttention, syncRowValue, useSync } from "./app/sync";
import { SYNC } from "./app/syncWords";
import { TankBankPage } from "./app/TankBankPage";
import { createInitialToolsSessionState, withCurrentTanks, type ToolsSessionState } from "./app/toolsSession";
import {
  applyToolPlanPatch,
  describeToolPlanPatch,
  draftFromCylinder,
  toolPlanPatchError,
  type ToolPlanPatch,
} from "./app/toolUse";
import ToolsPage from "./app/ToolsPage";

const SAFETY_KEY = "barefoot-dive:safety-acknowledged";

function readSafetyAcknowledgement(): boolean {
  try {
    return localStorage.getItem(SAFETY_KEY) === "true";
  } catch {
    return false;
  }
}

function SafetyGate({ onAcknowledge }: { readonly onAcknowledge: (storageError?: string) => void }) {
  return <DialogFrame focusSelector="[data-safety-accept]" mustAnswer open presentation="modal" titleId="safety-title">
    <div aria-describedby="safety-description" aria-labelledby="safety-title" className="bf-dialog__panel" role="group">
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

const mixWords = (oxygen: number, helium: number, limit: number): string =>
  `O₂ ${Number(oxygen.toFixed(1))}%, He ${Number(helium.toFixed(1))}%, maximum PPO₂ ${limit.toFixed(2)} bar`;

function SettingsDialog({
  open,
  startAtName,
  diverName,
  preferences,
  theme,
  syncs,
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
  readonly syncs: boolean;
  readonly onChange: (next: UnitPreferences) => void;
  readonly onDiverNameChange: (next: string) => void;
  readonly onThemeChange: (next: DisplayTheme) => void;
  readonly onClose: () => void;
}) {
  return <DialogFrame focusSelector={startAtName ? "[name='diver-name']" : "[data-settings-done]"} onCancel={onClose} open={open} presentation="modal" titleId="settings-title">
    <div className="bf-dialog__panel">
      <div>
        <p className="bf-eyebrow">{syncs ? "Preferences" : "Local preferences"}</p>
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

export default function App({ library, libraryError, onRestore }: {
  readonly library?: Library;
  /** Why the stored records did not open. The calculations work without them. */
  readonly libraryError?: string;
  /** Opens the old copy of the records, when that is all that is left. */
  readonly onRestore?: () => void;
}) {
  const [acknowledged, setAcknowledged] = useState(readSafetyAcknowledgement);
  const [preferences, setPreferences] = useState<UnitPreferences>(() => library?.preferences() ?? DEFAULT_PREFERENCES);
  const [theme, setTheme] = useState(readDisplayTheme);
  const [route, setRoute] = useState<RouteKey>("plan");
  const [diverName, setDiverName] = useState(readDiverName);
  const [accountOpen, setAccountOpen] = useState(cameBackFromSignIn);
  const [accountStatus, reportAccountStatus] = useAccountStatus(accountOpen);
  const [settingsOpen, setSettingsOpen] = useState<"settings" | "name">();
  const [globalError, setGlobalError] = useState<string | undefined>(() => library?.notices.join(" ") || undefined);
  const [openedRecord, setOpenedRecord] = useState<SavedPlanRecord>();
  const [planDraft, setPlanDraft] = useState<PlanDraft>(() => structuredClone(DEFAULT_PLAN_DRAFT));
  const [planSession, setPlanSession] = useState<PlanWorkspaceSession>(createInitialPlanWorkspaceSession);
  const [caveSession, setCaveSession] = useState<CaveWorkspaceSession>(createInitialCaveWorkspaceSession);
  const [pendingToolPatch, setPendingToolPatch] = useState<ToolPlanPatch>();
  const [planNotice, setPlanNotice] = useState<{ readonly revision: number; readonly label: string; readonly description: string }>();
  const [toolsSession, setToolsSession] = useState<ToolsSessionState>(createInitialToolsSessionState);
  const [dataRevision, setDataRevision] = useState(0);
  const [externalRevision, setExternalRevision] = useState(0);
  // Each keeps its own: a plan started now takes a cylinder as it is now, whatever Cave still uses.
  const [planPins, setPlanPins] = useState<Pins>(NO_PINS);
  const [cavePins, setCavePins] = useState<Pins>(NO_PINS);
  /** Cylinders whose values may be wrong, also after one was deleted, for as long as a copy could be in use. */
  const [waiting, setWaiting] = useState<ReadonlyMap<string, string>>(() => library?.inDoubt() ?? new Map<string, string>());
  /** The cylinder that Tank Bank's editor has open. */
  const [editedCylinder, setEditedCylinder] = useState<string>();
  const sync = useSync(library);

  const usedInPlan = cylindersIn(planDraft);
  const usedInCave = cylindersIn(caveSession.draft);
  // A cylinder the plan does not use any more is read as it is now, also when it is chosen again.
  const usedPlanPins = pinsInUse(planPins, usedInPlan);
  if (usedPlanPins !== planPins) setPlanPins(usedPlanPins);
  const usedCavePins = pinsInUse(cavePins, usedInCave);
  if (usedCavePins !== cavePins) setCavePins(usedCavePins);
  const pinnedInPlan = useMemo(() => pinnedRecords(usedPlanPins), [usedPlanPins]);
  const pinnedInCave = useMemo(() => pinnedRecords(usedCavePins), [usedCavePins]);
  const used = useRef({ plan: usedInPlan, cave: usedInCave });
  useEffect(() => { used.current = { plan: usedInPlan, cave: usedInCave }; });
  useEffect(() => {
    let waited = library?.inDoubt() ?? new Map<string, string>();
    return library?.subscribe((event) => {
      if (event.kind === "sync") return;
      // A tool that waited takes what the diver said is right. Of a deleted cylinder nobody said so, and it goes on waiting.
      const listed = library.tankBank.list();
      const usable = new Set(listed.ok ? listed.value.map(({ id }) => id) : []);
      const now = library.inDoubt();
      const settled = new Set([...waited.keys()].filter((id) => !now.has(id) && usable.has(id)));
      waited = new Map([...[...waited].filter(([id]) => !settled.has(id)), ...now]);
      setWaiting(waited);
      if (listed.ok && settled.size > 0) setToolsSession((current) => withCurrentTanks(current, settled, listed.value));
      // The question shows a result from before.
      setPendingToolPatch(undefined);
      if (event.kind === "written") {
        const untouched = (current: Pins) => withoutPins(current, (id) => event.keys.some(([kind, key]) => kind === "cylinder" && key === id));
        setPlanPins(untouched);
        setCavePins(untouched);
      } else if (event.kind === "arrived") {
        const { plan, cave } = used.current;
        const usable = (current: Pins) => withoutPins(current, (id) => event.hidden?.has(id) === true);
        setPlanPins((current) => pinChanged(usable(current), event.cylinders, plan));
        setCavePins((current) => pinChanged(usable(current), event.cylinders, cave));
      } else setGlobalError(event.message);
      setExternalRevision((revision) => revision + 1);
      setDataRevision((revision) => revision + 1);
    });
  }, [library]);

  // Signing in or out elsewhere, or here, is what a paused sync waits for.
  const { now: syncNow, stop: syncStop, syncs } = sync;
  useEffect(() => {
    if (syncs && accountStatus === "signed-out") void syncStop();
    if (syncs && (accountStatus === "signed-in" || accountStatus === "signed-out")) syncNow();
  }, [accountStatus, syncNow, syncStop, syncs]);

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
      library?.savePreferences(preferences, next);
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
  const older = library?.older();
  const savedCountResult = library?.savedPlans.list({ archived: false });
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
    setPlanPins(NO_PINS);
    setPlanDraft(draftFromCylinder(record));
    setPlanSession(createInitialPlanWorkspaceSession());
    showPlanNotice("Plan started", `Started a new plan with ${record.name}.`);
    setOpenedRecord(undefined);
    setRoute("plan");
  };
  const confirmValues = (record: TankRecord) => {
    const asked = library?.asides().find(({ id }) => id === record.id);
    if (!asked?.mend) return;
    // Their word is for the values they were shown, and for no others.
    if (asked.inUse.revision !== record.revision || fillDifferences(asked.inUse, record, preferences).length > 0) return reportError(SYNC.confirmChanged);
    sync.settleAside(asked, false);
  };
  /** The diver takes the pinned cylinders as Tank Bank has them now. */
  const usePinnedNow = () => {
    if (route === "plan") setPlanPins(NO_PINS);
    else setCavePins(NO_PINS);
  };
  // A gas-only plan calculates with copies, whatever is pinned.
  const copiesListed = planDraft.gasPlanning === "gas-only" ? library?.tankBank.list() : undefined;
  const inDoubt = library?.inDoubt();
  const stale = copiesListed?.ok && inDoubt ? staleCopies(planDraft, copiesListed.value, inDoubt) : [];
  const takeCopy = (cylinderId: string) => {
    if (copiesListed?.ok) setPlanDraft(withCurrentGases(planDraft, new Set([cylinderId]), copiesListed.value));
    setPlanPins((current) => withoutPins(current, (id) => id === cylinderId));
  };
  const requestToolPatch = (patch: ToolPlanPatch) => {
    const patchError = toolPlanPatchError(planDraft, patch);
    if (patchError) {
      reportError(patchError);
      return;
    }
    if (patch.kind === "best-mix") {
      // It would take the place of the copy, and what is asked about it would be forgotten.
      if (stale.length > 0) return reportError(SYNC.copyFirst);
      const assignedId = planDraft.bottomGas.cylinderId;
      const listed = library?.tankBank.list({ archived: false });
      const assigned = listed?.ok
        ? withPins(listed.value, pinnedInPlan).find((record) => record.id === assignedId)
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
      pins={pinnedInPlan}
      inDoubt={stale.some(({ state }) => state !== "changed")}
      draft={planDraft}
      onDraftChange={(next) => {
        setPlanDraft(next);
        setPlanNotice(undefined);
      }}
      onSessionChange={setPlanSession}
      onStorageChange={refreshData}
      plans={library?.savedPlans}
      preferences={preferences}
      session={planSession}
      tankRevision={dataRevision}
      tanks={library?.tankBank}
    />;
  } else if (route === "cave") {
    content = <CavePage
      pins={pinnedInCave}
      onSessionChange={setCaveSession}
      onStorageChange={refreshData}
      plans={library?.savedPlans}
      preferences={preferences}
      session={caveSession}
      tankRevision={dataRevision}
      tanks={library?.tankBank}
    />;
  } else if (route === "tools") {
    content = <ToolsPage
      onError={reportError}
      onRequestPlanPatch={requestToolPatch}
      onSessionChange={setToolsSession}
      planMode={planDraft.mode}
      session={toolsSession}
      tankRevision={dataRevision}
      tanks={library?.tankBank}
      waiting={waiting}
      units={preferences}
    />;
  } else if (route === "tanks") {
    content = library
      ? <TankBankPage onEditing={setEditedCylinder} externalRevision={externalRevision} syncs={syncs} onError={reportError} onConfirmValues={confirmValues} onRecordsChange={refreshData} onSelectCylinder={useCylinder} store={library.tankBank} units={preferences} />
      : <><PageHeader title="Tank Bank" /><EmptyState title="Tank Bank unavailable">Local storage is unavailable, so equipment records cannot be changed.</EmptyState></>;
  } else {
    content = library
      ? <SavedPlansPage
          externalRevision={externalRevision}
          syncs={syncs}
          currentEngineVersion={ENGINE_VERSION}
          depthUnits={preferences.depth}
          onError={reportError}
          onOpenPlan={(_, record) => setOpenedRecord(record)}
          onRecalculate={(record) => buildRecalculation(record, reportError)}
          onRecordsChange={refreshData}
          store={library.savedPlans}
        />
      : <><PageHeader title="Saved plans" /><EmptyState title="Saved plans unavailable">Local storage is unavailable, so saved plan snapshots cannot be opened.</EmptyState></>;
  }

  const pinnedHere = route === "plan" ? planDraft.gasPlanning === "gas-only" ? [] : [...pinnedInPlan.values()] : route === "cave" ? [...pinnedInCave.values()] : [];
  return <AppShell
    accountRow={accountStatus === "off" ? undefined : { value: syncRowValue(sync, accountStatus) ?? accountRowValue(accountStatus), ...(needsAttention(sync) ? { attention: SYNC.attention } : {}), onOpen: () => setAccountOpen(true) }}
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
    {(libraryError || globalError) && <WarningList items={[{
      id: "application-error",
      message: libraryError ?? globalError ?? "Unknown application error.",
      severity: "error",
    }]} title="Application status" />}
    {libraryError && onRestore && <div className="bf-inline-actions"><ActionButton onClick={onRestore}>Open the old copy</ActionButton></div>}
    {globalError && <div className="bf-inline-actions"><ActionButton onClick={() => setGlobalError(undefined)} quiet>Dismiss error</ActionButton></div>}
    {older && <>
      <WarningList items={[{ id: "older-tab", message: older.message, severity: "warning" }]} title="Check these values" />
      <div className="bf-inline-actions"><ActionButton onClick={() => void library?.olderSeen(older)} quiet>I have checked them</ActionButton></div>
    </>}
    {route === "plan" && planNotice && <CompletionNotice
      actions={<ActionButton onClick={() => setPlanNotice(undefined)} quiet>Dismiss</ActionButton>}
      description={planNotice.description}
      key={planNotice.revision}
      label={planNotice.label}
    />}
    {pinnedHere.length > 0 && !openedRecord && <div className="bf-pinned-notice"><Callout
      actions={<ActionButton onClick={usePinnedNow} quiet>{SYNC.pinnedUse}</ActionButton>}
      announce
      title={SYNC.pinnedTitle}
      tone="caution"
    ><p>{SYNC.pinnedBody(pinnedHere.map((record) => `“${record.name}”`).join(", "))}</p></Callout></div>}
    {route === "plan" && !openedRecord && stale.map((copy) => <div className="bf-pinned-notice" key={copy.gas.key}><Callout
      actions={copy.state === "in-doubt" ? undefined : <>
        {copy.state === "changed" && <ActionButton onClick={() => takeCopy(copy.cylinderId)} quiet>{SYNC.pinnedUse}</ActionButton>}
        <ActionButton onClick={() => setPlanDraft(withKeptCopies(planDraft, new Set([copy.gas.key])))} quiet>{copy.state === "changed" ? SYNC.copyKeep : SYNC.copyMine}</ActionButton>
      </>}
      announce
      title={copy.state === "changed" ? SYNC.copyTitle(copy.tank.name) : copy.state === "gone" ? SYNC.copyGoneTitle(copy.gas.name) : SYNC.waitingTitle(inDoubt?.get(copy.cylinderId) ?? copy.gas.name)}
      tone="caution"
    ><p>{copy.state === "changed" ? SYNC.copyBody(mixWords(copy.tank.gas.oxygen * 100, copy.tank.gas.helium * 100, copy.tank.maximumPPO2), mixWords(copy.gas.oxygenPercent, copy.gas.heliumPercent, copy.gas.maximumPPO2Bar)) : copy.state === "gone" ? SYNC.copyGone : SYNC.waitingPlan}</p></Callout></div>)}
    {content}
    <AccountDialog editedCylinder={editedCylinder} units={preferences} hasUnsavedWork={() => unsavedWork() !== workAtStart} library={library} sync={sync} onClose={() => setAccountOpen(false)} onStatus={reportAccountStatus} open={accountOpen} />
    <SettingsDialog
      onChange={savePreferences}
      onClose={() => setSettingsOpen(undefined)}
      diverName={diverName}
      onDiverNameChange={saveDiverName}
      onThemeChange={saveTheme}
      open={settingsOpen !== undefined}
      startAtName={settingsOpen === "name"}
      preferences={preferences}
      syncs={syncs}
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
