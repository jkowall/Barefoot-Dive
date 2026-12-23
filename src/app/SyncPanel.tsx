/**
 * Sync, in the Account dialog. It starts by itself once the diver has signed in, and asks before
 * this device's records go to another account.
 */
import { Button, Callout } from "barefoot-design";
import type { UnclaimedRecord } from "../storage/database";
import type { Library } from "../storage/library";
import { fillDifferences, fillWords, type UnitPreferences } from "./helpers";
import { formatTime, isComplete, type Sync } from "./sync";
import { HELD_WORDS, SYNC, SYNC_OUTCOMES, fullWords, heldGroup, refusedLine } from "./syncWords";

export function SyncPanel({ sync, accountId, units, editedCylinder, disabled, onAskReplace, onAskDiscard }: {
  readonly sync: Sync;
  readonly accountId: string;
  readonly units: UnitPreferences;
  readonly disabled: boolean;
  readonly onAskReplace: () => void;
  readonly onAskDiscard: (record: UnclaimedRecord) => void;
  /** The cylinder that Tank Bank's editor has open. */
  readonly editedCylinder?: string;
}) {
  const { status, overview } = sync;
  const state = overview?.state;
  const held = disabled || status.running;
  /** Another tab met another account, so this view may be out of date until the server says who is signed in. */
  const asks = held || state?.elsewhere !== undefined;
  const deletions = overview?.unclaimedDeletions ?? [];
  return <div className="bf-account__part">
    <h3 className="bf-account__heading">{SYNC.title}</h3>
    {!sync.supported ? <p>{SYNC.unsupported}</p> : state === undefined ? <>
      <p>{SYNC.offer}</p>
      <p>{SYNC.offerDeletes}</p>
      <OutcomeLine sync={sync} />
      <div className="bf-account__buttons"><Button disabled={held} onClick={() => sync.begin(accountId, false)} variant="secondary">{SYNC.now}</Button></div>
    </> : state.accountId !== accountId ? (
      <Callout actions={<Button disabled={held} onClick={onAskReplace} variant="secondary">{SYNC.otherAdd}</Button>} title={SYNC.otherTitle} tone="caution">
        <p>{SYNC.otherBody}</p>
      </Callout>
    ) : <>
      <dl className="bf-account__times">
        <div><dt>{SYNC.lastSynced}</dt><dd>{state.syncedAt === undefined ? SYNC.neverFinished : formatTime(state.syncedAt)}</dd></div>
        <div><dt>{SYNC.waiting}</dt><dd>{overview?.waiting ?? 0}</dd></div>
      </dl>
      <OutcomeLine sync={sync} />
      {overview?.arriving === true && state.syncedAt !== undefined && !status.running && <p className="bf-field__hint">{SYNC.arriving}</p>}
      {(overview?.unclaimed ?? 0) > 0 && <Callout title={SYNC.unclaimedTitle(overview!.unclaimed)} tone="caution">
        <p>{SYNC.unclaimedBody}</p>
        <ul className="bf-account__waiting">{overview!.unclaimedRecords.map((record) => {
          const { kind, id, name, fill, changes } = record;
          const line = SYNC.unclaimedLine(kind, name, fill === undefined ? "" : fillWords(fill, units).map(({ label, shown }) => `${label}: ${shown}`).join("; "));
          return <li key={id}>
            <p id={`waiting-${id}`}>{line}</p>
            {id === editedCylinder && <p>{SYNC.editingFirst}</p>}
            <div className="bf-account__buttons">
              <Button aria-describedby={`waiting-${id}`} disabled={asks || id === editedCylinder} onClick={() => sync.claim(accountId, changes)} variant="secondary">{SYNC.unclaimedAdd}</Button>
              <Button aria-describedby={`waiting-${id}`} disabled={asks || id === editedCylinder} onClick={() => onAskDiscard(record)} variant="secondary">{SYNC.unclaimedDiscard}</Button>
            </div>
          </li>;
        })}</ul>
      </Callout>}
      {deletions.length > 0 && <Callout
        actions={<>
          <Button disabled={asks} onClick={() => sync.keepDeleted(accountId, deletions)} variant="secondary">{SYNC.deletedKeep}</Button>
          <Button disabled={asks} onClick={() => sync.claim(accountId, deletions)} variant="secondary">{SYNC.deletedDelete}</Button>
        </>}
        title={SYNC.deletedTitle(deletions.length)}
        tone="caution"
      >
        <p>{SYNC.deletedBody}</p>
        <ul className="bf-account__issues">{deletions.map(({ seq, name }) => <li key={seq}>{name || SYNC.deletedUnnamed}</li>)}</ul>
      </Callout>}
      <p className="bf-field__hint">{isComplete(sync) ? `${SYNC.lastNote} ` : ""}{SYNC.otherDevicesNote}</p>
      <div className="bf-account__buttons"><Button disabled={held} onClick={sync.now} variant="secondary">{SYNC.now}</Button></div>
      <p className="bf-field__hint">{SYNC.offerDeletes}</p>
      <p className="bf-field__hint">{SYNC.signOutNote}</p>
    </>}
  </div>;
}

/** That a sync runs, or why the last one did not finish. Nothing after one that did: its time says so. */
function OutcomeLine({ sync: { status, overview } }: { readonly sync: Sync }) {
  if (status.running) return <p className="bf-field__hint" role="status">{SYNC.running}</p>;
  if (status.outcome === undefined || status.outcome === "done" || status.outcome === "stopped") return null;
  // No connection is ordinary at a dive site, so only what waits for the diver is marked.
  const waits = status.outcome === "signed-out" || status.outcome === "other-account" || status.outcome === "storage" || status.outcome === "clock" || status.outcome === "full";
  return <Callout announce title={status.outcome === "full" ? fullWords(overview?.waitingKinds ?? []) : SYNC_OUTCOMES[status.outcome]} tone={waits ? "caution" : "info"} />;
}

/** What did not come here and what did not go out. Shown signed in or not: the records are on this device. */
export function SyncIssues({ sync, library, units, editedCylinder }: { readonly sync: Sync; readonly library?: Library; readonly units: UnitPreferences; readonly editedCylinder?: string }) {
  const held = sync.overview?.held ?? [];
  const refused = sync.overview?.refused ?? [];
  const nameOf = (kind: string, id: string): string | undefined => {
    const found = kind === "cylinder" ? library?.tankBank.get(id) : kind === "settings" ? undefined : library?.savedPlans.get(id);
    if (found === undefined || !found.ok || found.value === undefined) return undefined;
    return "title" in found.value ? found.value.title : found.value.name;
  };
  const groups = (["newer", "ahead", "invalid"] as const).map((group) => ({ group, count: held.filter((reason) => heldGroup(reason) === group).length })).filter(({ count }) => count > 0);
  return <>
    {sync.asides.map((aside) => {
      const { id, name, here, inUse, unsure, mend } = aside;
      const differences = here === undefined ? [] : fillDifferences(inUse, here, units);
      // With nothing to choose from, or twice the same, the diver only says whether it is right.
      const choice = differences.length > 0;
      return <Callout
        actions={<>
          <Button disabled={id === editedCylinder} onClick={() => sync.settleAside(aside, false)} variant="secondary">{!choice ? SYNC.unsureRight : unsure ? SYNC.unsureKeep : SYNC.asideKeep}</Button>
          {choice && <Button disabled={id === editedCylinder} onClick={() => sync.settleAside(aside, true)} variant="secondary">{unsure ? SYNC.unsureUse : SYNC.asideUse}</Button>}
          {unsure && !mend && <Button disabled={id === editedCylinder} onClick={() => sync.settleAside(aside, "correct")} variant="secondary">{choice ? SYNC.unsureNeither : SYNC.unsureWrong}</Button>}
        </>}
        key={id}
        title={mend ? SYNC.mendTitle(name) : choice ? SYNC.asideTitle(name) : SYNC.unsureTitle(name)}
        tone="caution"
      >
        <p>{mend ? SYNC.mendBody : !choice ? SYNC.unsureAlone : unsure ? SYNC.unsureBody : SYNC.asideBody}</p>
        {id === editedCylinder && <p>{SYNC.editingFirst}</p>}
        <ul className="bf-account__issues">
          {choice
            ? differences.map(({ label, a, b }) => <li key={label}>{(unsure ? SYNC.unsureLine : SYNC.asideLine)(label, a, b)}</li>)
            : fillWords(inUse, units).map(({ label, shown }) => <li key={label}>{`${label}: ${shown}`}</li>)}
        </ul>
      </Callout>;
    })}
    {sync.partial > 0 && <Callout title={SYNC.partialTitle(sync.partial)} tone="caution"><p>{SYNC.partialBody}</p></Callout>}
    {held.length > 0 && <Callout title={SYNC.heldTitle} tone="caution">
      <p>{SYNC.heldBody}</p>
      <ul className="bf-account__issues">{groups.map(({ group, count }) => <li key={group}>{HELD_WORDS[group](count)}</li>)}</ul>
    </Callout>}
    {refused.length > 0 && <Callout title={SYNC.refusedTitle} tone="caution">
      <p>{SYNC.refusedBody}</p>
      <ul className="bf-account__issues">{refused.map(({ kind, id, reason }) => <li key={`${kind} ${id}`}>{refusedLine(kind, nameOf(kind, id), reason)}</li>)}</ul>
    </Callout>}
  </>;
}
