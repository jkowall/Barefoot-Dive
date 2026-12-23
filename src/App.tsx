import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, Callout, DialogFrame, TextField } from "barefoot-design";
import { ENGINE_VERSION } from "./engine/planner";
import { DIVER_NAME_MAX_LENGTH, readDiverName, storeDiverName } from "./platform/diverName";
import { applyDisplayTheme, readDisplayTheme, storeDisplayTheme, type DisplayTheme } from "./platform/displayTheme";
import type { SavedPlanRecord, TankRecord } from "./storage";
import { isFill, type Library } from "./storage/library";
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
import { DEFAULT_PLAN_DRAFT, mixNameOf, staleCopies, withCurrentGas, withKeptCopy, type PlanDraft } from "./app/planning";
import { cylindersIn, NO_PINS, NONE_REPLACED, noteDiscarded, pinChanged, pinnedRecords, pinsInUse, replacedRecords, withoutPins, withPins, type Pins, type Replaced } from "./app/pinnedTanks";
import PlanPage from "./app/PlanPage";
import { buildRecalculation } from "./app/recalculation";
import { PlanResultView } from "./app/PlanResultView";
import { createInitialPlanWorkspaceSession, type PlanWorkspaceSession } from "./app/planWorkspace";
import { SavedPlansPage } from "./app/SavedPlansPage";
import { needsAttention, syncRowValue, useSync } from "./app/sync";
import { SYNC } from "./app/syncWords";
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

const mixWords = (name: string, oxygen: number, helium: number, limit: number): string =>
  `“${name}”, O₂ ${Number(oxygen.toFixed(1))}%, He ${Number(helium.toFixed(1))}%, maximum PPO₂ ${limit.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })} bar`;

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
  const [planReplaced, setPlanReplaced] = useState<Replaced>(NONE_REPLACED);
  const [caveReplaced, setCaveReplaced] = useState<Replaced>(NONE_REPLACED);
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
  // Reads the uses afresh: with those from above, the compiler takes the pins for changed here.
  const usedPlanReplaced = pinsInUse(planReplaced, cylindersIn(planDraft));
  if (usedPlanReplaced !== planReplaced) setPlanReplaced(usedPlanReplaced);
  const usedCaveReplaced = pinsInUse(caveReplaced, cylindersIn(caveSession.draft));
  if (usedCaveReplaced !== caveReplaced) setCaveReplaced(usedCaveReplaced);
  const used = useRef({ plan: usedInPlan, cave: usedInCave });
  useEffect(() => { used.current = { plan: usedInPlan, cave: usedInCave }; });
  useEffect(() => {
    return library?.subscribe((event) => {
      if (event.kind === "sync") return;
      // The question shows a result from before.
      setPendingToolPatch(undefined);
      if (event.kind === "written") {
        const written = (id: string) => event.keys.some(([kind, key]) => kind === "cylinder" && key === id);
        setPlanPins((current) => withoutPins(current, written));
        setCavePins((current) => withoutPins(current, written));
        setPlanReplaced((current) => withoutPins(current, written));
        setCaveReplaced((current) => withoutPins(current, written));
      } else if (event.kind === "arrived") {
        const { plan, cave } = used.current;
        const usable = (current: Pins) => withoutPins(current, (id, record) => event.hidden?.has(id) === true || isFill(record, event.discarded?.get(id)));
        setPlanPins((current) => pinChanged(usable(current), event.cylinders, plan));
        setCavePins((current) => pinChanged(usable(current), event.cylinders, cave));
        const { discarded } = event;
        if (discarded) {
          setPlanReplaced((current) => noteDiscarded(current, discarded, plan));
          setCaveReplaced((current) => noteDiscarded(current, discarded, cave));
        }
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
    setPlanReplaced(NONE_REPLACED);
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
  /** The diver takes the cylinders of this plan as Tank Bank has them now. */
  const usePinnedNow = () => {
    (route === "plan" ? setPlanPins : setCavePins)(NO_PINS);
    (route === "plan" ? setPlanReplaced : setCaveReplaced)(NONE_REPLACED);
  };
  // What the plan calculates with a copy of, whatever is pinned.
  const listedNow = library?.tankBank.list();
  const inDoubt = library?.inDoubt();
  const stale = staleCopies(planDraft, listedNow?.ok ? listedNow.value : undefined, inDoubt ?? new Set<string>());
  const requestToolPatch = (patch: ToolPlanPatch) => {
    const patchError = toolPlanPatchError(planDraft, patch);
    if (patchError) {
      reportError(patchError);
      return;
    }
    if (patch.kind === "best-mix") {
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
      asked={stale.length > 0}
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
      waiting={inDoubt}
      units={preferences}
    />;
  } else if (route === "tanks") {
    content = library
      ? <TankBankPage waiting={new Set(sync.overview?.unclaimedRecords.map(({ id }) => id))} onEditing={setEditedCylinder} externalRevision={externalRevision} syncs={syncs} onError={reportError} onConfirmValues={confirmValues} onRecordsChange={refreshData} onSelectCylinder={useCylinder} store={library.tankBank} units={preferences} />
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
  const listed = listedNow?.ok ? listedNow.value : [];
  const replacedHere = route === "plan" ? planDraft.gasPlanning === "gas-only" ? [] : replacedRecords(usedPlanReplaced, listed, pinnedInPlan) : route === "cave" ? replacedRecords(usedCaveReplaced, listed, pinnedInCave) : [];
  const namesOf = (records: readonly TankRecord[]) => records.map((record) => `“${record.name}”`).join(", ");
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
    ><p>{SYNC.pinnedBody(namesOf(pinnedHere))}</p></Callout></div>}
    {replacedHere.length > 0 && !openedRecord && <div className="bf-pinned-notice"><Callout
      actions={<ActionButton onClick={() => (route === "plan" ? setPlanReplaced : setCaveReplaced)(NONE_REPLACED)} quiet>{SYNC.replacedSeen}</ActionButton>}
      announce
      title={SYNC.replacedTitle}
      tone="caution"
    ><p>{SYNC.replacedBody(namesOf(replacedHere))}</p></Callout></div>}
    {route === "plan" && !openedRecord && stale.map((copy) => <div className="bf-pinned-notice" key={copy.gas.key}><Callout
      actions={copy.state === "in-doubt" ? undefined : <>
        {copy.state === "changed" && <ActionButton onClick={() => setPlanDraft(withCurrentGas(planDraft, copy.gas.key, copy.tank))} quiet>{SYNC.pinnedUse}</ActionButton>}
        <ActionButton onClick={() => setPlanDraft(withKeptCopy(planDraft, copy.gas.key))} quiet>{copy.state === "changed" ? SYNC.copyKeep : SYNC.copyMine}</ActionButton>
      </>}
      announce
      title={copy.state === "changed" ? SYNC.copyTitle(copy.tank.name) : copy.state === "gone" ? SYNC.copyGoneTitle(copy.gas.name) : copy.state === "unknown" ? SYNC.unknownTitle : SYNC.waitingTitle(inDoubt?.get(copy.from) ?? copy.gas.name)}
      tone="caution"
    ><p>{copy.state === "changed"
      ? SYNC.copyBody(copy.gas.role, mixWords(mixNameOf(copy.tank), copy.tank.gas.oxygen * 100, copy.tank.gas.helium * 100, copy.tank.maximumPPO2), mixWords(copy.gas.name, copy.gas.oxygenPercent, copy.gas.heliumPercent, copy.gas.maximumPPO2Bar))
      : copy.state === "in-doubt" ? SYNC.waitingPlan : SYNC.copyGone(copy.gas.role, mixWords(copy.gas.name, copy.gas.oxygenPercent, copy.gas.heliumPercent, copy.gas.maximumPPO2Bar))}</p></Callout></div>)}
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
