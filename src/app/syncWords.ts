/**
 * What the app says of sync. Sync is never called a backup, being offline is not an error, and
 * nothing here says that a plan was checked. `syncWords.test.ts` holds that.
 */
import type { SyncOutcome } from "../sync/service";
import type { HeldReason, RefusedReason } from "../storage/database";
import type { RecordKind } from "../storage/fields";

const changes = (count: number): string => (count === 1 ? "1 change" : `${count} changes`);

export const SYNC = {
  title: "Sync",
  /** Beside the sign-in buttons, once the server takes records. */
  signInNote: "Once you sign in, this device syncs by itself: its cylinders, saved plans, and unit settings are copied to your account on the server, and the account's come to this device. Your name, the display theme, and the plan you are working on stay on this device.",
  offer: "Syncing copies this device's cylinders, saved plans, and unit settings to your account on the server, and brings the account's to this device. Your name, the display theme, and the plan you are working on stay on this device.",
  offerDeletes: "Sync is not a backup. A cylinder or saved plan deleted on one device is deleted on every device that syncs, and on the server.",
  unsupported: "This browser is too old to sync. Everything on this device works as before.",
  otherTitle: "This device last synced with another account",
  otherBody: "Nothing syncs until you choose. Sign out and sign in to the other account to go on with it, or add this device's records to this account.",
  otherAdd: "Add this device's records to this account",
  otherConfirmTitle: "Add this device's records to this account?",
  otherConfirmBody: "Every cylinder and saved plan on this device, those that came from the other account included, is copied to the account you are signed in to now, and its records come to this device. This device then syncs with this account only. The other account keeps what it has.",
  /** While part of the other account's records is still to come. */
  otherConfirmCutOff: "Not everything from the other account had come to this device yet, so a pressure or gas here may be an old one. To be sure of having the latest, sign in to that account and sync first. Otherwise check every cylinder before you use it.",
  otherConfirm: "Add them",
  running: "Syncing now.",
  lastSynced: "Last synced",
  neverFinished: "The first sync has not finished",
  waiting: "Waiting to be sent",
  now: "Sync now",
  lastNote: "This device has everything the server had then.",
  otherDevicesNote: "A device that has not synced since you last used it may have newer pressures or gases.",
  unclaimedTitle: (count: number) => (count === 1 ? "1 record changed around the time another account was signed in" : `${count} records changed around the time another account was signed in`),
  unclaimedBody: "These changes are on this device only, and so is what you change in the same records from now on, until you add them to this account or discard them.",
  /** Which record waits, and of a cylinder what its other devices do not know. */
  unclaimedLine: (kind: RecordKind, name: string, fill: string) =>
    `${kind === "settings" ? "Your units" : name || "A record without a name"}${fill === "" ? "" : ` (${fill})`}`,
  unclaimedAdd: "Add to this account",
  unclaimedDiscard: "Discard",
  unclaimedDiscardTitle: (kind: RecordKind, name: string) => `Discard the changes to ${kind === "settings" ? "your units" : name === "" ? "this record" : `“${name}”`}?`,
  unclaimedDiscardBody: "What was changed on this device since the other account was signed in is gone then, also what you changed yourself. This account's version then comes from the server, so this needs a connection. Without one, nothing is discarded. If this account does not have the record, it is deleted from this device.",
  unclaimedDiscardUnits: "This account's units then come from the server, so this needs a connection. Without one, nothing is discarded. If this account has none, the units go back to feet and PSI. Reload this page to see them.",
  /** Where a sync broke off. */
  arriving: "Not everything from this account is on this device yet, so a cylinder or saved plan can be missing or out of date. The next sync brings the rest.",
  unclaimedDiscardConfirm: "Discard the changes",
  /** On the cylinder in Tank Bank, where the next pressure is typed. */
  unclaimedNote: "Changes to this cylinder are on this device only, since another account was signed in. Your other devices may show another gas or pressure. Open Account to add or discard them.",
  deletedTitle: (count: number) => (count === 1 ? "1 record deleted around the time another account was signed in" : `${count} records deleted around the time another account was signed in`),
  deletedBody: "They are deleted on this device only. Keep them, and those that the server has come back here. Delete them, and they are gone from every device that syncs with this account, and from the server.",
  deletedUnnamed: "A record without a name",
  deletedKeep: "Keep them in this account",
  deletedDelete: "Delete them from this account",
  asideTitle: (name: string) => `Which values of “${name}” are right?`,
  asideBody: "Its size, gas, or pressures were changed on a device whose clock was wrong, and on another device too. Nobody can tell which came last. Check the cylinder before you choose.",
  asideLine: (label: string, inUse: string, other: string) => `${label}: ${inUse} in use. ${other} is the other value.`,
  asideKeep: "Keep the values in use",
  asideUse: "Use the other values",
  /** After another account was chosen though not everything of the one before had come. */
  unsureBody: "This device moved to another account before it was clear which values are the latest, so its size, gas, or pressures are one of two below, or neither. No screen offers the cylinder, and nothing of it is sent, until you choose. Check the cylinder first.",
  unsureLine: (label: string, here: string, other: string) => `${label}: ${here}, or ${other}.`,
  unsureKeep: "Use the first values",
  unsureUse: "Use the second values",
  unsureNeither: "Neither is right",
  /** Where nothing else came, or the same, so there is nothing to choose between. */
  unsureTitle: (name: string) => `Are the values of “${name}” right?`,
  unsureAlone: "This device moved to another account before everything from the one before had come, so its size, gas, or pressures here may not be the latest. No screen offers the cylinder, and nothing of it is sent, until you have checked them.",
  unsureRight: "They are right",
  unsureWrong: "They are wrong",
  /** After "wrong", until the diver says that the values are right. */
  mendTitle: (name: string) => `Correct “${name}” in Tank Bank`,
  mendBody: "Tank Bank shows the cylinder again, with the values below. Edit its size, gas, and pressures there. No plan or tool offers it, and nothing of it is sent, until you say that they are right.",
  uncheckedNote: "You said that these values are wrong. Edit them. No plan or tool offers this cylinder, and nothing of it is sent to your other devices, until you say that they are right.",
  /** Where a plan or tool holds values of a cylinder that nobody has confirmed yet. */
  waitingTitle: (names: string) => `The values of “${names}” may be wrong`,
  waitingTool: "Nothing is calculated from them. Check the cylinder, and see under Account what to do. This tool can then take the values you say are right. To go on without the cylinder, enter your own.",
  waitingOwn: "Enter my own values",
  waitingPlan: "This plan holds a copy of its mix, and cannot be calculated or saved for now. Check the cylinder, and see under Account what to do. Then this plan can take the mix you say is right.",
  /** Where a plan or tool calculates with a copy of what Tank Bank had. */
  copyTitle: (name: string) => `“${name}” changed in Tank Bank`,
  copyBody: (role: string, now: string, here: string) => `The plan's ${role} gas has ${here}. Tank Bank now has ${now}, and using that replaces all of it, also what you typed. Nothing is calculated or saved until you choose. Check the cylinder first.`,
  copyKeep: "Keep the values in this plan",
  copyGoneTitle: (gas: string) => `The cylinder that “${gas}” came from is not in Tank Bank any more`,
  copyGone: (role: string, here: string) => `The plan's ${role} gas still has a copy of its mix: ${here}. Nothing is calculated or saved before you have checked it. Correct it in Setup if needed.`,
  copyMine: "I have checked them, use them",
  unknownTitle: "Tank Bank could not be read, so a copy of a cylinder's values may be out of date",
  copyStatus: "The plan has a copy of a cylinder's values that needs your answer. Nothing is calculated or saved until then.",
  toolChanged: (now: string, here: string) => `This tool has ${here}. Tank Bank now has ${now}. Nothing is calculated until you choose. Check the cylinder first.`,
  toolWaits: "No result until you have answered for the cylinder's values.",
  toolKeep: "Keep the values in this tool",
  toolGoneTitle: "The cylinder that these values came from is not in Tank Bank any more",
  toolGone: (here: string) => `This tool still has ${here}. Nothing is calculated before you have checked that.`,
  waitingAction: "Check the cylinder first",
  editingFirst: "Tank Bank has this cylinder open for editing. Save or cancel that first.",
  confirmChanged: "The values of this cylinder changed since they were shown. Look at them again, then say whether they are right.",
  partialTitle: (count: number) => (count === 1 ? "1 record came here only in part" : `${count} records came here only in part`),
  partialBody: "No screen shows it, because a part is missing. Sync the device it was changed on, and look there under Account for what was not sent.",
  signOutNote: "Signing out stops syncing on this device. Its records stay here, and what you change waits until you sign in again.",
  heldTitle: "Some changes from your other devices are missing here",
  heldBody: "The app could not use them, so what you see here may be out of date. A cylinder that may have another pressure or gas by now is not shown until they can be used.",
  refusedTitle: "Some records were not sent",
  refusedBody: "They stay on this device and are missing on your other devices.",
  /** The profile menu's row, and what is added to the menu button's name. */
  rowSynced: (when: string) => `Synced ${when}`,
  rowRunning: "Syncing",
  rowNotFinished: "Signed in, first sync not finished",
  rowPending: "Some changes are not synced yet",
  rowSignedOut: "Not signed in, sync is paused",
  rowAttention: "Sync needs your attention",
  attention: "sync needs your attention",
  deleteEverywhere: "It is also deleted on your other devices that sync, and on the server.",
  /** In Tank Bank's editor, when the cylinder changed elsewhere while it was open. */
  editTitle: "This cylinder changed on another device or in another tab while you edited it",
  editBody: "Check the cylinder, then choose which values to go on with. Your choice sets its size, gas, and pressures together, those you did not change included.",
  editLine: (label: string, stored: string, typed: string) => `${label}: ${stored} stored, ${typed} here.`,
  editTheirs: "Load the stored values",
  editMine: "Keep what I typed",
  /** On Plan and Cave, when a cylinder in use changed elsewhere. */
  pinnedTitle: "A cylinder in this plan changed on another device or in another tab",
  pinnedBody: (names: string) => `This plan still uses the values from before for ${names}. Check the cylinder before you take the new ones.`,
  pinnedUse: "Use the values in Tank Bank now",
  /** On Plan and Cave, when what they had of a cylinder was discarded and the account's version is another. */
  replacedTitle: "The values of a cylinder in this plan were replaced",
  replacedBody: (names: string) => `What this plan had for ${names} was discarded. It now uses this account's size, gas, and pressures. Check the cylinder before you go on.`,
  replacedSeen: "I have checked it",
} as const;

const MAKE_ROOM = "To make room, delete saved plans you no longer need. That deletes them on every device that syncs.";
/** What a full account did not take. A cylinder is named first: elsewhere its old pressure can look right. */
export const fullWords = (waiting: readonly string[]): string => (waiting.includes("cylinder")
  ? `Your account is full, and changes to your cylinders may not have been sent. Your other devices may show earlier gases and pressures, so check each cylinder there before you plan with it. ${MAKE_ROOM}`
  : waiting.includes("savedPlan") ? `Your account has no room for more saved plans, so some stay on this device only. ${MAKE_ROOM}` : SYNC_OUTCOMES.full);

/** How the last sync ended, when it did not finish. */
export const SYNC_OUTCOMES: Readonly<Record<Exclude<SyncOutcome, "done" | "stopped">, string>> = {
  offline: "The server did not answer. Your records stay on this device, and the app tries again by itself.",
  server: "Syncing failed because of a problem on the server. Nothing on this device was lost, and the app tries again by itself.",
  "rate-limited": "The server asked for a pause. The app tries again by itself.",
  storage: "This browser could not save what the server sent. The app tries again by itself. If it keeps happening, free some space on this device.",
  clock: "This device's clock is ahead of the server's, so nothing was sent. Set the date and time on this device. The app then tries again by itself.",
  full: `Your account is full, so what waits to be sent stays on this device. ${MAKE_ROOM}`,
  "account-changed": "Another tab signed in to a different account, so syncing stopped. Nothing was sent to that account.",
  off: "Syncing is switched off on the server for now. Your records stay on this device.",
  "signed-out": "Syncing is paused, because this browser is signed out. What you change waits on this device until you sign in again.",
  "other-account": "Syncing is paused, because this browser is signed in to another account than the one this device last synced with.",
};

export const HELD_WORDS: Readonly<Record<"newer" | "ahead" | "invalid", (count: number) => string>> = {
  newer: (count) => `${changes(count)} from a newer version of the app. Update the app on this device.`,
  ahead: (count) => `${changes(count)} dated more than a day in the future. Check the date and time on this device and on the others.`,
  invalid: (count) => `${changes(count)} that the app cannot read.`,
};
export const heldGroup = (reason: HeldReason): keyof typeof HELD_WORDS => (reason === "unknown-kind" ? "newer" : reason);

const KINDS: Readonly<Record<RecordKind, string>> = { settings: "Unit settings", cylinder: "Cylinder", savedPlan: "Saved plan", savedPlanState: "Saved plan title" };
const REASONS: Readonly<Record<RefusedReason, string>> = { "too-large": "too large to send", invalid: "refused by the server" };
export const refusedLine = (kind: RecordKind, name: string | undefined, reason: RefusedReason): string => `${KINDS[kind]}${name === undefined ? "" : ` “${name}”`}: ${REASONS[reason]}`;
