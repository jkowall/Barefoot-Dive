import { type ReactNode, type RefObject, useId, useState } from "react";
import { AlertIcon, Button, CautionIcon, ConfirmDialog as SharedConfirmDialog, DeleteIcon, DialogFrame, NavBar, StatusBadge, TankIcon, TextField, toneIcon, type MessageTone, type StatusTone } from "barefoot-design";
import { AppMenus, MenuButtons, useAppMenu, type AccountRow } from "./AppMenu";
import { CaveIcon, PlanIcon, PlansIcon, ToolsIcon } from "./icons";

export { EmptyState } from "barefoot-design";
export { FieldGroup, NumberInput, SegmentedControl } from "./fields";

export { ProfileChart, type ProfileChartProps } from "./ProfileChart";
export type { ChartSegmentInput, ReserveCrossingInput } from "./profileChartModel";

export type RouteKey = "plan" | "cave" | "tools" | "tanks" | "plans";

export type NavigationItem = {
  readonly key: RouteKey;
  readonly label: string;
  /** How many things wait there, shown when above zero. */
  readonly count?: number;
};

const routeIcons: Record<RouteKey, () => ReactNode> = {
  plan: () => <PlanIcon />,
  cave: () => <CaveIcon />,
  tools: () => <ToolsIcon />,
  tanks: () => <TankIcon />,
  plans: () => <PlansIcon />,
};

const defaultNavigation: readonly NavigationItem[] = [
  { key: "plan", label: "Plan" },
  { key: "cave", label: "Cave" },
  { key: "tools", label: "Tools" },
  { key: "tanks", label: "Tank bank" },
  { key: "plans", label: "Saved plans" },
];

const projectLinks = [
  { label: "GitHub", href: "https://github.com/jkowall/Barefoot-Planner" },
  { label: "Changelog", href: "https://github.com/jkowall/Barefoot-Planner/blob/main/CHANGELOG.md" },
  { label: "Roadmap", href: "https://github.com/jkowall/Barefoot-Planner/blob/main/ROADMAP.md" },
  { label: "Validation notes", href: "https://github.com/jkowall/Barefoot-Planner/blob/main/documentation/reference-validation.md" },
  // In full, so that the iOS and Android apps open the website's page.
  { label: "Privacy", href: "https://planner.barefootdive.app/privacy/" },
  { label: "Apache 2.0 license", href: "https://github.com/jkowall/Barefoot-Planner/blob/main/LICENSE" },
  { label: "Report an issue", href: "https://github.com/jkowall/Barefoot-Planner/issues/new" },
] as const;

export function AppShell({ accountRow, children, activeRoute, appVersion, engineVersion, diverName = "", navigation = defaultNavigation, onAddName, onNavigate, onOpenSettings, title = "Barefoot Planner" }: {
  readonly accountRow?: AccountRow;
  readonly children: ReactNode;
  readonly activeRoute: RouteKey;
  readonly appVersion: string;
  readonly engineVersion: string;
  /** The name in Settings, for the initials on the menu button. */
  readonly diverName?: string;
  readonly navigation?: readonly NavigationItem[];
  readonly onAddName?: () => void;
  readonly onNavigate?: (route: RouteKey) => void;
  readonly onOpenSettings?: () => void;
  readonly title?: string;
}) {
  const menu = useAppMenu();
  return <div className="bf-app-shell">
    {/* First, so that a menu has closed and given the focus back before the Settings it leads to opens. */}
    <AppMenus accountRow={accountRow} links={projectLinks} menu={menu} name={diverName} onAddName={onAddName} onOpenSettings={onOpenSettings} />
    <aside className="bf-rail">
      <div className="bf-brand"><img alt="" aria-hidden="true" className="bf-brand__mark" src="/logo-64.png" /><strong>{title}</strong></div>
      <nav aria-label="Primary navigation" className="bf-rail-nav">
        {navigation.map((item) => <button aria-current={item.key === activeRoute ? "page" : undefined} className="bf-rail-nav__item" data-active={item.key === activeRoute ? "" : undefined} key={item.key} onClick={() => onNavigate?.(item.key)} type="button">
          {routeIcons[item.key]()}<span>{item.label}</span>{item.count !== undefined && item.count > 0 && <span className="bf-rail-nav__count">{item.count}</span>}
        </button>)}
      </nav>
      <div className="bf-rail__footer"><MenuButtons attention={accountRow?.attention} menu={menu} name={diverName} /></div>
    </aside>
    <div className="bf-workspace">
      <header className="bf-topbar"><div className="bf-topbar__title">{title}</div><MenuButtons attention={accountRow?.attention} menu={menu} name={diverName} /></header>
      <main className="bf-content">{children}</main>
      <footer className="bf-app-footer">
        <dl aria-label="Software versions" className="bf-app-footer__versions">
          <div><dt>App</dt><dd>{appVersion}</dd></div>
          <div><dt>Calculation engine</dt><dd>{engineVersion}</dd></div>
        </dl>
        <nav aria-label="Project links">
          <ul className="bf-app-footer__links">
            {projectLinks.map((link) => <li key={link.href}><a href={link.href} rel="noopener noreferrer" target="_blank">{link.label}<span className="bf-sr-only"> (opens in a new tab)</span></a></li>)}
          </ul>
        </nav>
      </footer>
    </div>
    <NavBar
      active={activeRoute}
      items={navigation.map(({ key, label, count }) => ({ key, label, count, icon: routeIcons[key]() }))}
      label="Primary navigation"
      onNavigate={(key) => onNavigate?.(key as RouteKey)}
    />
  </div>;
}

export function PageHeader({ eyebrow, tone, title, description, actions }: { readonly eyebrow?: string; readonly tone?: "warning" | "danger"; readonly title: string; readonly description?: string; readonly actions?: ReactNode }) {
  return <header className="bf-page-header"><div>{eyebrow && <p className={`bf-eyebrow${tone ? ` bf-eyebrow--${tone}` : ""}`}>{eyebrow}</p>}<h1>{title}</h1>{description && <p className="bf-page-header__description">{description}</p>}</div>{actions && <div className="bf-page-header__actions">{actions}</div>}</header>;
}

export function Panel({ title, eyebrow, actions, children, className = "" }: { readonly title?: string; readonly eyebrow?: string; readonly actions?: ReactNode; readonly children: ReactNode; readonly className?: string }) {
  return <section className={`bf-panel ${className}`.trim()}>{(title || eyebrow || actions) && <header className="bf-panel__header"><div>{eyebrow && <p className="bf-eyebrow">{eyebrow}</p>}{title && <h2>{title}</h2>}</div>{actions}</header>}<div className="bf-panel__body">{children}</div></section>;
}

export function ResultMetric({ label, value, detail, tone = "default", kind = "number" }: { readonly label: string; readonly value: string; readonly detail?: string; readonly tone?: "default" | "warning" | "danger"; readonly kind?: "number" | "text" }) {
  return <div className={`bf-metric bf-metric--${kind}`} data-tone={tone}><span>{tone === "danger" ? <AlertIcon /> : tone === "warning" && <CautionIcon />}{label}</span><strong>{value}</strong>{detail && <small>{detail}</small>}</div>;
}

export type WarningItem = { readonly id: string; readonly message: string; readonly severity?: "info" | "warning" | "error" };
const severityTone: Record<NonNullable<WarningItem["severity"]>, MessageTone> = { info: "info", warning: "caution", error: "alert" };

/** The package's callout as a named region with a heading. A list of mixed severities marks each line with its own icon. */
export function WarningList({ items, title = "Planning notes" }: { readonly items: readonly WarningItem[]; readonly title?: string }) {
  const titleId = useId();
  if (!items.length) return null;
  const tones = items.map((item) => severityTone[item.severity ?? "warning"]);
  const tone: MessageTone = tones.includes("alert") ? "alert" : tones.includes("caution") ? "caution" : "info";
  const mixed = tones.some((itemTone) => itemTone !== tone);
  return <section className="bf-warnings bf-callout" aria-labelledby={titleId} data-tone={tone}>
    <span className="bf-callout__icon">{toneIcon(tone)}</span>
    <div className="bf-callout__body">
      <h2 className="bf-callout__title" id={titleId}>{title}</h2>
      <ul className="bf-callout__text">{items.map((item, index) => <li data-severity={item.severity ?? "warning"} data-tone={tones[index]} key={item.id}>{mixed && toneIcon(tones[index])}<span>{item.message}</span></li>)}</ul>
    </div>
  </section>;
}

/** The state of a workspace or tool result, announced when it changes. Being current is not a verdict, so it stays neutral. */
export function WorkspaceStatusBadge({ state, tone, className, children }: { readonly state: string; readonly tone: StatusTone; readonly className: string; readonly children: string }) {
  return <span aria-atomic="true" aria-live="polite" className={className} data-state={state} role="status"><StatusBadge tone={tone}>{children}</StatusBadge></span>;
}

export function GasChip({ name, oxygen, helium, role }: { readonly name: string; readonly oxygen: number; readonly helium?: number; readonly role?: string }) {
  return <span className="bf-gas-chip" title={role}><strong>{name}</strong><span>O₂ {oxygen}%{helium ? ` · He ${helium}%` : ""}</span></span>;
}

export function CylinderSummary({ name, gas, pressure, workingPressure, reservePressure, status }: { readonly name: string; readonly gas: ReactNode; readonly pressure: string; readonly workingPressure?: string; readonly reservePressure?: string; readonly status?: "ready" | "reserve" | "low" }) {
  return <article className="bf-cylinder" data-status={status ?? "ready"}><div><h3>{name}</h3>{gas}</div><dl><div><dt>Pressure</dt><dd>{pressure}</dd></div>{workingPressure && <div><dt>Rated</dt><dd>{workingPressure}</dd></div>}{reservePressure && <div><dt>Reserve</dt><dd>{reservePressure}</dd></div>}</dl></article>;
}

export function CompletionNotice({ label, description, actions, containerRef }: {
  readonly label: string;
  readonly description?: string;
  readonly actions?: ReactNode;
  readonly containerRef?: RefObject<HTMLDivElement | null>;
}) {
  return <div className="bf-completion-notice" ref={containerRef}>
    <span aria-hidden="true" className="bf-completion-notice__perimeter">
      <span className="bf-completion-notice__edge bf-completion-notice__edge--top" />
      <span className="bf-completion-notice__edge bf-completion-notice__edge--right" />
      <span className="bf-completion-notice__edge bf-completion-notice__edge--bottom" />
      <span className="bf-completion-notice__edge bf-completion-notice__edge--left" />
    </span>
    <span aria-atomic="true" aria-live="polite" className="bf-completion-notice__copy" role="status">
      <strong>{label}</strong>
      {description && <span>{description}</span>}
    </span>
    {actions && <div className="bf-completion-notice__actions">{actions}</div>}
  </div>;
}

export function ConfirmDialog({ open, title, description, confirmLabel, cancelLabel, destructive, onConfirm, onCancel }: { readonly open: boolean; readonly title: string; readonly description: string; readonly confirmLabel: string; readonly cancelLabel?: string; readonly destructive?: boolean; readonly onConfirm: () => void; readonly onCancel: () => void }) {
  return <SharedConfirmDialog
    body={description}
    cancelLabel={cancelLabel}
    confirmIcon={destructive ? <DeleteIcon /> : undefined}
    confirmLabel={confirmLabel}
    confirmTone={destructive ? "irreversible" : "forward"}
    onCancel={onCancel}
    onConfirm={onConfirm}
    open={open}
    title={title}
  />;
}

function SavePlanForm({ titleId, defaultName, onSave, onCancel }: { readonly titleId: string; readonly defaultName: string; readonly onSave: (name: string) => void; readonly onCancel: () => void }) {
  const [name, setName] = useState(defaultName);
  return <form className="bf-dialog__panel" onSubmit={(event) => { event.preventDefault(); if (name.trim()) onSave(name.trim()); }}>
    <h2 className="bf-dialog__title" id={titleId}>Save dive plan</h2>
    <p className="bf-dialog__description">Store this immutable plan snapshot locally on this device.</p>
    <TextField label="Plan name" name="name" onChange={setName} required value={name} />
    <div className="bf-dialog__actions"><Button onClick={onCancel}>Cancel</Button><Button type="submit" variant="primary">Save plan</Button></div>
  </form>;
}

export function SavePlanDialog({ open, defaultName = "", onSave, onCancel }: { readonly open: boolean; readonly defaultName?: string; readonly onSave: (name: string) => void; readonly onCancel: () => void }) {
  const titleId = useId();
  return <DialogFrame focusSelector="input" onCancel={onCancel} open={open} presentation="modal" titleId={titleId}>
    <SavePlanForm defaultName={defaultName} onCancel={onCancel} onSave={onSave} titleId={titleId} />
  </DialogFrame>;
}

export type RuntimeRow = { readonly runtime: string; readonly depth: string; readonly duration: string; readonly gas?: ReactNode; readonly event: string };
export function RuntimeSchedule({ rows }: { readonly rows: readonly RuntimeRow[] }) {
  return <div className="bf-scroll-table"><table className="bf-schedule"><caption>Runtime schedule</caption><thead><tr><th>Runtime (min)</th><th>Depth</th><th>Time</th><th>Gas</th><th>Instruction</th></tr></thead><tbody>{rows.map((row, index) => <tr key={`${row.runtime}-${index}`}><td>{row.runtime}</td><td>{row.depth}</td><td>{row.duration}</td><td>{row.gas ?? "—"}</td><td>{row.event}</td></tr>)}</tbody></table></div>;
}

export type GasLedgerRow = {
  readonly gas: ReactNode;
  readonly used: string;
  readonly reserve?: string;
  readonly remaining?: string;
  /** Gas-only planning: minimum surface volume to carry, expected use plus the reserve policy. */
  readonly required?: string;
  /** Shown as the status when the cylinder keeps its reserve, for example "49.3 ft³ above reserve". */
  readonly margin?: string;
  readonly status: "ok" | "warning" | "short" | "unchecked";
};
const ledgerStatusLabel: Record<GasLedgerRow["status"], string> = {
  ok: "Sufficient",
  warning: "Review",
  short: "Short",
  unchecked: "Not checked (gas only)",
};
export function GasLedger({ rows }: { readonly rows: readonly GasLedgerRow[] }) {
  const showRequired = rows.some((row) => row.required !== undefined);
  const showRemaining = rows.some((row) => row.status !== "unchecked");
  return <div className="bf-scroll-table"><table className="bf-ledger"><caption>Gas ledger</caption><thead><tr><th>Gas</th><th>Used</th><th>Reserve</th>{showRemaining && <th>Remaining</th>}{showRequired && <th>Minimum to carry</th>}<th>Status</th></tr></thead><tbody>{rows.map((row, index) => <tr data-status={row.status} key={index}><td>{row.gas}</td><td>{row.used}</td><td>{row.reserve ?? "—"}</td>{showRemaining && <td>{row.remaining ?? "—"}</td>}{showRequired && <td>{row.required ?? "—"}</td>}<td><span className="bf-ledger__status">{row.status === "short" ? <AlertIcon /> : row.status === "warning" && <CautionIcon />}{row.margin ?? ledgerStatusLabel[row.status]}</span></td></tr>)}</tbody></table></div>;
}
