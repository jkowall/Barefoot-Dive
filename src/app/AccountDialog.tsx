import { Button, Callout, CloseIcon, ConfirmDialog, DeleteIcon, DialogFrame, IconButton, type MessageTone } from "barefoot-design";
import { Capacitor } from "@capacitor/core";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  ACCOUNT,
  ACTION_MESSAGES,
  FAILURE_MESSAGES,
  OUTCOME_MESSAGES,
  PROVIDER_NAMES,
  PROVIDERS,
  captureAccountReturn,
  clearAccountOutcome,
  confirmUrl,
  createAccountClient,
  listIsFor,
  peekAccountOutcome,
  startUrl,
  type AccountClient,
  type AccountFailure,
  type AccountResult,
  type AccountSession,
  type Provider,
} from "../auth";
import type { UnclaimedRecord } from "../storage/database";
import type { Library } from "../storage/library";
import { hasSeenAccounts, type AccountStatus } from "./accountStatus";
import type { UnitPreferences } from "./helpers";
import type { Sync } from "./sync";
import { keepSyncNotice, takeSyncNoticeSeen } from "./syncNotice";
import { SyncIssues, SyncPanel } from "./SyncPanel";
import { SYNC, SYNC_OUTCOMES } from "./syncWords";

// A return from a provider lands on /?account=<outcome>. Read it as the app loads, before the first
// render, so the address is clean and the app opens this dialog with the outcome waiting for it.
captureAccountReturn();

/** Whether this page load came back from a sign-in, whose result the Account dialog has yet to show. */
export function cameBackFromSignIn(): boolean {
  return peekAccountOutcome() !== undefined;
}

const client: AccountClient = createAccountClient();

const dateTime = (time: number) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

type View =
  | { readonly kind: "checking"; readonly again: boolean }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unreachable" }
  /** The server answered that this connection asks too often. */
  | { readonly kind: "rate-limited" }
  /** The sign-in changed between the two reads, so what they say cannot be put together. */
  | { readonly kind: "changed" }
  | { readonly kind: "signed-out"; readonly sync: boolean; readonly available: readonly Provider[] }
  | {
    readonly kind: "signed-in";
    /** The session this view shows. Every write names it, so it cannot act on another account. */
    readonly sessionId: string;
    readonly accountId: string;
    /** Whether the server takes records. */
    readonly sync: boolean;
    /** Whether the last sign-in is recent enough to link a method or delete the account. */
    readonly confirmed: boolean;
    readonly providers: readonly Provider[];
    /** The providers the server is set up for: the only ones offered for linking. */
    readonly available: readonly Provider[];
    readonly sessions: readonly AccountSession[] | "failed";
  };

interface Notice {
  readonly tone: MessageTone;
  readonly text: string;
}

interface SignIn {
  readonly provider: Provider;
  readonly linkTo: string | undefined;
  /** Signs in again to the account of this session, instead of linking to it. */
  readonly again?: string;
  /** Whether the diver was shown beside the button what syncing does, and that it starts by itself. */
  readonly noticed?: boolean;
}

/**
 * What the account server says now. Accounts off reads as not available, as does the native app
 * (sign-in is on the website only). No answer to the health check reads as not available too,
 * unless this page or this device has heard that accounts are on: then it is a server that did not
 * answer, which can be asked again. `seenOn` remembers it for the page. Coming back from a
 * provider counts, although anyone can write a link that looks like it: all it does is offer to ask again.
 */
async function readView(seenOn: { current: boolean }): Promise<View> {
  if (Capacitor.isNativePlatform()) return { kind: "unavailable" };
  const { accounts, sync, providers: available } = await client.health();
  if (accounts === "off") return { kind: "unavailable" };
  if (accounts === "no-answer") return seenOn.current || hasSeenAccounts() ? { kind: "unreachable" } : { kind: "unavailable" };
  seenOn.current = true;
  const session = await client.session();
  if (!session.ok) return { kind: session.failure === "unavailable" || session.failure === "rate-limited" ? session.failure : "unreachable" };
  if (!session.value.signedIn) return { kind: "signed-out", sync, available };
  const sessions = await client.sessions();
  // The session can end between the two requests: then this browser is signed out, not signed in
  // with a list that failed.
  if (!sessions.ok && sessions.failure === "signed-out") return { kind: "signed-out", sync, available };
  if (!sessions.ok && (sessions.failure === "unavailable" || sessions.failure === "rate-limited")) return { kind: sessions.failure };
  // Another tab can replace the shared cookie between the two requests: the list is then another
  // session's, and is never shown beside this one's sign-in methods.
  if (sessions.ok && !listIsFor(sessions.value, session.value.sessionId)) return { kind: "changed" };
  return { kind: "signed-in", sessionId: session.value.sessionId, accountId: session.value.accountId, sync, confirmed: session.value.confirmed, providers: session.value.providers, available, sessions: sessions.ok ? sessions.value : "failed" };
}

/** What a view says to the profile menu. */
function statusOf(view: View): AccountStatus {
  return view.kind === "signed-in" || view.kind === "signed-out" ? view.kind : view.kind === "unavailable" ? "off" : "unknown";
}

function failureNotice(failure: AccountFailure): Notice {
  return { tone: "caution", text: FAILURE_MESSAGES[failure] };
}

/**
 * Reads the account each time the dialog opens, and again after every action. Sign-in is a
 * full-page navigation to the Worker; every other action is a request that changes the account on
 * the server and nothing on this device.
 */
function useAccount(open: boolean, onStatus: (status: AccountStatus) => void, onSignedIn: (accountId: string) => void, hasUnsavedWork: () => boolean, settled: () => Promise<void>, headingRef: RefObject<HTMLHeadingElement | null>) {
  const [view, setView] = useState<View>({ kind: "checking", again: false });
  const [busy, setBusy] = useState(false);
  /** The session the delete confirmation was opened for. It closes if the view shows another. */
  const [confirmingFor, setConfirmingFor] = useState<string | undefined>(undefined);
  /** Whether the diver chose something that needs a fresh sign-in, and is asked for one. */
  const [signInFirst, setAsking] = useState(() => peekAccountOutcome() === "confirm-first" || peekAccountOutcome() === "confirm-other");
  /** The sign-in or link that waits for an answer about unsaved work. */
  const [leavingFor, setLeavingFor] = useState<SignIn | undefined>(undefined);
  // Each notice has its own key, so a result that reads the same as the last still mounts a new
  // alert and is announced.
  const noticeCount = useRef(0);
  const [notice, setNotice] = useState<(Notice & { readonly key: number }) | undefined>(() => {
    const outcome = peekAccountOutcome();
    return outcome === undefined ? undefined : { ...OUTCOME_MESSAGES[outcome], key: 0 };
  });
  /** The outcome the page opened with came in its address, so it is not believed against the server's answer. */
  const [arrivedWith] = useState(peekAccountOutcome);
  // Only a server with accounts on sends anyone back, so then no answer can be asked again. Nothing else is taken from it.
  const seenOn = useRef(arrivedWith !== undefined && arrivedWith !== "unavailable");
  /** The latest read: an older one that answers late is dropped. */
  const readCount = useRef(0);
  /** Whether the dialog is open: what answers after it closed is not shown. */
  const showing = useRef(false);

  /** Reads the account and shows it, unless a newer read started meanwhile. */
  const refresh = useCallback(async (mayStart = true) => {
    const ticket = ++readCount.current;
    // It counts for this read alone, whatever comes of it: at a later one somebody else can be signed in.
    const noticed = takeSyncNoticeSeen();
    const next = await readView(seenOn);
    if (ticket !== readCount.current) return;
    onStatus(statusOf(next));
    // Nor does one the diver turned back from: somebody else can have signed in on this browser since.
    if (mayStart && noticed && arrivedWith === "signed-in" && next.kind === "signed-in" && next.sync) onSignedIn(next.accountId);
    if (!showing.current) return;
    setView(next);
    // A delete confirmation stays open only while the view still shows the session it was opened for.
    if (next.kind !== "signed-in" || next.confirmed) setAsking(false);
    setConfirmingFor((shown) => (next.kind === "signed-in" && next.sessionId === shown ? shown : undefined));
  }, [arrivedWith, onSignedIn, onStatus]);

  useEffect(() => {
    if (!open) return;
    showing.current = true;
    // Coming back from a provider: the message is on screen, so forget it.
    clearAccountOutcome();
    void refresh();
    return () => { showing.current = false; };
  }, [open, refresh]);

  // Back from a provider's page can restore this page from the browser's cache as it was left, with
  // the sign-in buttons held. What it shows may be long out of date, so its controls and any open
  // confirmation give way to a fresh read of the account.
  useEffect(() => {
    if (!open) return;
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      setConfirmingFor(undefined);
      setView({ kind: "checking", again: true });
      // Back without an answer from the provider is no sign-in.
      void refresh(false).then(() => setBusy(false));
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [open, refresh]);

  const tryAgain = () => {
    headingRef.current?.focus();
    setView({ kind: "checking", again: true });
    void refresh();
  };

  /**
   * Runs one request; on success shows `done`, on failure says why. Either way the old view, whose
   * controls may no longer apply, gives way to a fresh read of the account, with the focus on the
   * heading and the result under it in view. Answers whether it worked.
   */
  const act = async <T,>(run: () => Promise<AccountResult<T>>, done: (value: T) => Notice) => {
    setBusy(true);
    setNotice(undefined);
    setAsking(false);
    const result = await run();
    headingRef.current?.focus();
    noticeCount.current += 1;
    setNotice({ ...(result.ok ? done(result.value) : failureNotice(result.failure)), key: noticeCount.current });
    if (!result.ok && result.failure === "confirm-first") setAsking(true);
    setView({ kind: "checking", again: true });
    // Signing out or deleting the account can have failed. Then it is no moment to start syncing with it.
    await refresh(false);
    setBusy(false);
    return result.ok;
  };

  const leave = async ({ provider, linkTo, again, noticed = false }: SignIn) => {
    setLeavingFor(undefined);
    setBusy(true);
    // What was just saved may still be on its way to the database.
    await settled();
    keepSyncNotice(noticed);
    window.location.assign(again === undefined ? startUrl(provider, linkTo) : confirmUrl(provider, again));
  };
  /**
   * With `linkTo`, the session this view shows, links the provider to its account and to no other.
   * Going to the provider unloads the page, so work that would be lost is asked about first.
   */
  const go = (to: SignIn) => {
    if (hasUnsavedWork()) setLeavingFor(to);
    else void leave(to);
  };
  const signIn = (provider: Provider, linkTo?: string, noticed = false) => go({ provider, linkTo, noticed });
  const signInAgain = (provider: Provider, sessionId: string) => go({ provider, linkTo: undefined, again: sessionId });
  const setSignInFirst = (ask: boolean) => {
    setNotice(undefined);
    setAsking(ask);
    headingRef.current?.focus();
  };

  /** Leaves nothing of this visit for the next. */
  const reset = () => {
    setNotice(undefined);
    setAsking(false);
    setConfirmingFor(undefined);
    setLeavingFor(undefined);
    setView({ kind: "checking", again: false });
  };

  const isBorneOut = notice?.key !== 0 || arrivedWith === "unavailable"
    || (view.kind !== "unavailable" && (arrivedWith !== "signed-in" || view.kind === "signed-in") && (arrivedWith !== "confirmed" || (view.kind === "signed-in" && view.confirmed)));
  return { view, busy, notice: isBorneOut ? notice : undefined, confirmingFor, setConfirmingFor, leavingFor, setLeavingFor, act, signIn, signInFirst, setSignInFirst, signInAgain, leave, tryAgain, reset };
}
type Account = ReturnType<typeof useAccount>;

/**
 * The account, over the page. While accounts are off it says so and offers nothing to press but
 * Close; when the server does not answer, or the sign-in changes while the account is read, it
 * offers to ask again.
 */
export function AccountDialog({ open, sync, library, units, editedCylinder, hasUnsavedWork, onClose, onStatus }: {
  readonly open: boolean;
  readonly sync: Sync;
  readonly library?: Library;
  readonly units: UnitPreferences;
  /** The cylinder that Tank Bank's editor has open. */
  readonly editedCylinder?: string;
  /** Whether leaving the page would lose something the diver entered or calculated. */
  readonly hasUnsavedWork: () => boolean;
  readonly onClose: () => void;
  readonly onStatus: (status: AccountStatus) => void;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const account = useAccount(open, onStatus, sync.signedIn, hasUnsavedWork, async () => library?.settled(), headingRef);
  const { view, confirmingFor, setConfirmingFor, leavingFor, setLeavingFor, act } = account;
  /** The account the question about another account's records was asked for. */
  const [replacingFor, setReplacingFor] = useState<string>();
  /** What was changed under another account that the diver is asked about once more. */
  const [discarding, setDiscarding] = useState<UnclaimedRecord>();
  const close = () => {
    setReplacingFor(undefined);
    setDiscarding(undefined);
    account.reset();
    onClose();
  };
  return <>
    <DialogFrame focusSelector="#account-title" onCancel={close} open={open} presentation="modal" titleId="account-title">
      <div className="bf-dialog__panel">
        <header className="bf-dialog__header">
          <h2 className="bf-dialog__title" id="account-title" ref={headingRef} tabIndex={-1}>{ACCOUNT.title}</h2>
          <IconButton icon={<CloseIcon />} label={ACCOUNT.close} onClick={close} variant="quiet" />
        </header>
        <AccountPanel account={account} library={library} onAskReplace={setReplacingFor} onAskDiscard={setDiscarding} sync={sync} units={units} editedCylinder={editedCylinder} />
      </div>
    </DialogFrame>
    {/* Beside the dialog and not in it, so that Escape here closes only the question. */}
    <ConfirmDialog
      body={ACCOUNT.confirmBody}
      confirmIcon={<DeleteIcon />}
      confirmLabel={ACCOUNT.confirmLabel}
      confirmTone="irreversible"
      onCancel={() => setConfirmingFor(undefined)}
      onConfirm={() => {
        if (view.kind !== "signed-in") return;
        const shown = view.sessionId;
        setConfirmingFor(undefined);
        void act(async () => { await sync.stop(); return client.deleteAccount(shown); }, () => ({ tone: "info", text: ACTION_MESSAGES.deleted })).then((worked) => { if (worked) sync.now(); });
      }}
      open={open && view.kind === "signed-in" && confirmingFor === view.sessionId}
      title={ACCOUNT.confirmTitle}
    />
    <ConfirmDialog
      body={sync.overview?.state?.cutOff ? `${SYNC.otherConfirmBody} ${SYNC.otherConfirmCutOff}` : SYNC.otherConfirmBody}
      confirmLabel={SYNC.otherConfirm}
      onCancel={() => setReplacingFor(undefined)}
      onConfirm={() => {
        if (replacingFor !== undefined) sync.begin(replacingFor, true);
        setReplacingFor(undefined);
      }}
      open={open && view.kind === "signed-in" && replacingFor === view.accountId}
      title={SYNC.otherConfirmTitle}
    />
    <ConfirmDialog
      body={discarding?.kind === "settings" ? SYNC.unclaimedDiscardUnits : SYNC.unclaimedDiscardBody}
      confirmIcon={<DeleteIcon />}
      confirmLabel={SYNC.unclaimedDiscardConfirm}
      confirmTone="irreversible"
      onCancel={() => setDiscarding(undefined)}
      onConfirm={() => {
        if (view.kind === "signed-in" && discarding !== undefined) sync.discard(view.accountId, discarding.changes);
        setDiscarding(undefined);
      }}
      open={open && view.kind === "signed-in" && discarding !== undefined}
      title={SYNC.unclaimedDiscardTitle(discarding?.kind ?? "cylinder", discarding?.name ?? "")}
    />
    <ConfirmDialog
      body={ACCOUNT.leaveBody}
      confirmLabel={ACCOUNT.leaveLabel}
      onCancel={() => setLeavingFor(undefined)}
      onConfirm={() => { if (leavingFor !== undefined) void account.leave(leavingFor); }}
      open={open && leavingFor !== undefined && (view.kind === "signed-out" || (view.kind === "signed-in" && (leavingFor.again ?? leavingFor.linkTo) === view.sessionId))}
      title={ACCOUNT.leaveTitle}
    />
  </>;
}

function AccountPanel({ account, sync, library, units, editedCylinder, onAskReplace, onAskDiscard }: {
  readonly account: Account;
  readonly sync: Sync;
  readonly library?: Library;
  readonly units: UnitPreferences;
  /** The cylinder that Tank Bank's editor has open. */
  readonly editedCylinder?: string;
  readonly onAskReplace: (accountId: string) => void;
  readonly onAskDiscard: (record: UnclaimedRecord) => void;
}) {
  const { view, busy, notice, setConfirmingFor, act, signIn, signInFirst, setSignInFirst, signInAgain, tryAgain } = account;
  const showsNotice = view.kind === "signed-out" && view.sync && sync.supported && !sync.syncs;
  return (
    <>
      {notice !== undefined && <Callout announce key={notice.key} title={notice.text} tone={notice.tone} />}
      {view.kind === "signed-in" && signInFirst && (
        <Callout
          actions={<>
            {view.providers.filter((provider) => view.available.includes(provider)).map((provider) => (
              <Button disabled={busy} key={provider} onClick={() => signInAgain(provider, view.sessionId)} variant="secondary">{ACCOUNT.confirmWith(PROVIDER_NAMES[provider])}</Button>
            ))}
            <Button disabled={busy} onClick={() => setSignInFirst(false)} variant="quiet">{ACCOUNT.confirmCancel}</Button>
          </>}
          announce
          title={ACCOUNT.confirmFirstTitle}
          tone="info"
        >
          <p>{view.providers.some((provider) => view.available.includes(provider)) ? ACCOUNT.confirmFirstBody : ACCOUNT.confirmNowhere}</p>
        </Callout>
      )}
      <SyncIssues library={library} sync={sync} units={units} editedCylinder={editedCylinder} />
      {view.kind === "checking" && <p className="bf-field__hint" role="status">{view.again ? ACCOUNT.rereading : ACCOUNT.checking}</p>}
      {view.kind === "unavailable" && <p>{ACCOUNT.unavailable}</p>}
      {view.kind === "unreachable" && (
        <Callout
          actions={<Button disabled={busy} onClick={tryAgain} variant="secondary">{ACCOUNT.tryAgain}</Button>}
          title={ACCOUNT.unreachableTitle}
          tone="caution"
        >
          <p>{ACCOUNT.unreachableBody}</p>
        </Callout>
      )}
      {view.kind === "rate-limited" && (
        <Callout actions={<Button disabled={busy} onClick={tryAgain} variant="secondary">{ACCOUNT.tryAgain}</Button>} title={FAILURE_MESSAGES["rate-limited"]} tone="caution" />
      )}
      {view.kind === "changed" && (
        <Callout
          actions={<Button disabled={busy} onClick={tryAgain} variant="secondary">{ACCOUNT.tryAgain}</Button>}
          title={ACCOUNT.changedTitle}
          tone="caution"
        >
          <p>{ACCOUNT.changedBody}</p>
        </Callout>
      )}
      {view.kind === "signed-out" && (
        <>
          <p>{ACCOUNT.intro}</p>
          {sync.syncs ? <Callout title={SYNC_OUTCOMES["signed-out"]} tone="caution" /> : !view.sync ? <p>{ACCOUNT.recordsStay}</p> : !sync.supported ? <p>{SYNC.unsupported}</p> : <>
            <p>{SYNC.signInNote}</p>
            <p>{SYNC.offerDeletes}</p>
          </>}
          {view.available.length === 0 && <p>{ACCOUNT.noProviders}</p>}
          <div className="bf-account__buttons">
            {PROVIDERS.filter((provider) => view.available.includes(provider)).map((provider) => (
              <Button disabled={busy} key={provider} onClick={() => signIn(provider, undefined, showsNotice)} variant="secondary">{ACCOUNT.signIn(PROVIDER_NAMES[provider])}</Button>
            ))}
          </div>
          {view.available.length > 0 && <p className="bf-field__hint">{ACCOUNT.signInHint}</p>}
          <p className="bf-field__hint">{ACCOUNT.holds} <a href="/privacy/" rel="noopener noreferrer" target="_blank">{ACCOUNT.privacy}<span className="bf-sr-only"> (opens in a new tab)</span></a></p>
        </>
      )}
      {view.kind === "signed-in" && (
        <>
          <p>{ACCOUNT.signedIn}</p>
          {view.sync || sync.syncs
            ? <SyncPanel accountId={view.accountId} disabled={busy} editedCylinder={editedCylinder} onAskDiscard={onAskDiscard} onAskReplace={() => onAskReplace(view.accountId)} sync={sync} units={units} />
            : <p>{ACCOUNT.recordsStay}</p>}

          <div className="bf-account__part">
            <h3 className="bf-account__heading">{ACCOUNT.methodsTitle}</h3>
            <ul className="bf-account__list">
              {PROVIDERS.filter((provider) => view.providers.includes(provider) || view.available.includes(provider)).map((provider) => {
                const linked = view.providers.includes(provider);
                const name = PROVIDER_NAMES[provider];
                return (
                  <li className="bf-account__item" key={provider}>
                    <span className="bf-account__name">{name}</span>
                    <span className="bf-account__state">{linked ? ACCOUNT.linked : ACCOUNT.notLinked}</span>
                    {!linked && <Button disabled={busy} onClick={() => (view.confirmed ? signIn(provider, view.sessionId) : setSignInFirst(true))} variant="secondary">{ACCOUNT.link(name)}</Button>}
                    {linked && view.providers.length > 1 && (
                      <Button
                        disabled={busy}
                        onClick={() => void act(() => client.unlink(provider, view.sessionId), () => ({ tone: "info", text: ACTION_MESSAGES.unlinked(name) }))}
                        variant="secondary"
                      >
                        {ACCOUNT.unlink(name)}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="bf-field__hint">{ACCOUNT.methodsNote}</p>
            {view.providers.length === 1 && <p className="bf-field__hint">{ACCOUNT.unlinkHint}</p>}
          </div>

          <div className="bf-account__part">
            <h3 className="bf-account__heading">{ACCOUNT.sessionsTitle}</h3>
            {view.sessions === "failed" ? <p className="bf-field__hint">{ACCOUNT.sessionsFailed}</p> : (
              <ul className="bf-account__list">
                {view.sessions.map((session) => (
                  <li className="bf-account__item" key={session.id}>
                    <div className="bf-account__session">
                      <span className="bf-account__name">{session.current ? ACCOUNT.thisBrowser : ACCOUNT.otherSession(session.app)}</span>
                      <dl className="bf-account__times">
                        <div><dt>{ACCOUNT.signedInAt}</dt><dd>{dateTime(session.createdAt)}</dd></div>
                        <div><dt>{ACCOUNT.lastUsed}</dt><dd>{dateTime(session.lastSeenAt)}</dd></div>
                        <div><dt>{ACCOUNT.endsAt}</dt><dd>{dateTime(session.expiresAt)}</dd></div>
                      </dl>
                    </div>
                    {!session.current && (
                      <Button
                        disabled={busy}
                        onClick={() => void act(() => client.endSession(session.id, view.sessionId), () => ({ tone: "info", text: ACTION_MESSAGES.sessionEnded }))}
                        variant="secondary"
                      >
                        {ACCOUNT.endSession}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <p className="bf-field__hint">{ACCOUNT.sessionsIntro}</p>
          </div>

          <div className="bf-account__buttons">
            <Button disabled={busy} onClick={() => {
              void act(async () => { await sync.stop(); return client.signOut(view.sessionId); }, () => ({ tone: "info", text: ACTION_MESSAGES.signedOut })).then((worked) => { if (worked) sync.now(); });
            }} variant="secondary">{ACCOUNT.signOut}</Button>
            <Button disabled={busy} icon={<DeleteIcon />} onClick={() => (view.confirmed ? setConfirmingFor(view.sessionId) : setSignInFirst(true))} variant="destructive">{ACCOUNT.deleteButton}</Button>
          </div>
          <p className="bf-field__hint">{ACCOUNT.signOutNote}</p>
          <p className="bf-field__hint">{ACCOUNT.deleteIntro}</p>
        </>
      )}
    </>
  );
}
