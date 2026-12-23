/**
 * The Account dialog's words. One Barefoot account serves Planner, Choptima, and Blender, so what
 * they say of the account covers all three, and what they say of this device covers Planner only.
 * `words.test.ts` holds that nothing here says signing in copies, backs up, or syncs a record.
 */
import type { MessageTone } from "barefoot-design";
import type { AccountFailure, AccountOutcome, Provider } from "./types";

export const PROVIDER_NAMES: Readonly<Record<Provider, string>> = { google: "Google", apple: "Apple" };

export const ACCOUNT = {
  title: "Account",
  close: "Close",
  /** The state in the profile menu's row. */
  valueSignedIn: "Signed in",
  valueSignedOut: "Not signed in",
  checking: "Checking whether accounts are available.",
  /** While the account is read again after an action. */
  rereading: "Reading the account from the server again.",
  unavailable: "Accounts are not available yet. The app works fully without one.",
  /** What an account is, shown whenever sign-in is offered. */
  intro: "An account is optional. One account works in all three Barefoot apps: Planner, Choptima, and Blender. You sign in once in each app.",
  holds: "The account holds a random identifier, the ID each linked provider gives you, your sessions, and any records synced from one of the apps. Planner asks for no name or email address. If you use the account in Choptima or Blender too, it can also hold your email address, whether you want emails, and the name, theme, and units those apps share.",
  privacy: "How Barefoot Planner handles your data",
  recordsStay: "Signing in here does not copy, back up, or sync anything from Planner. Your saved plans and cylinders stay in this browser only, as they do without an account.",
  signIn: (provider: string) => `Sign in with ${provider}`,
  signInHint: "Opens the provider's sign-in page, then brings you back here. Planner starts fresh then, so save your work first.",
  /** The server is set up for no provider. */
  noProviders: "Signing in is not available right now. The app works fully without an account.",
  leaveTitle: "Leave without saving your work?",
  leaveBody: "The provider's page replaces Planner, and Planner starts fresh when you come back, also if you cancel there. What you entered or calculated and did not save is lost. To keep a plan, stay and save it first.",
  leaveLabel: "Leave without saving",
  signedIn: "Signed in to Planner on this browser.",
  methodsTitle: "Sign-in methods",
  linked: "Linked",
  notLinked: "Not linked",
  link: (provider: string) => `Link ${provider}`,
  unlink: (provider: string) => `Unlink ${provider}`,
  methodsNote: "Linking or unlinking a method changes how you sign in to all three Barefoot apps.",
  unlinkHint: "The last sign-in method cannot be unlinked. Deleting the account is the way to remove it.",
  sessionsTitle: "Sessions",
  sessionsIntro: "Every sign-in to this account, in Planner, Choptima, and Blender. Each app has its own, also in one browser. The list names the app where it is known. A session ends by itself 90 days after its sign-in.",
  sessionsFailed: "The list of sessions could not be read.",
  thisBrowser: "Planner, this browser",
  otherSession: (app: string | null) => (app === "planner" ? "Planner, another browser" : app === "choptima" ? "Choptima" : app === "blender" ? "Blender" : "Another sign-in"),
  signedInAt: "Signed in",
  lastUsed: "Last used",
  endsAt: "Ends",
  endSession: "End this session",
  signOut: "Sign out",
  signOutNote: "Signing out ends the session in Planner on this browser. The other Barefoot apps stay signed in.",
  deleteIntro: "Deleting the account deletes it for all three Barefoot apps. What is saved on your devices stays.",
  deleteButton: "Delete the account",
  confirmTitle: "Delete the account for all three apps?",
  confirmBody: "This deletes your Barefoot account for Planner, Choptima, and Blender: its sign-in methods, all its sessions, every record that any of the three apps synced to it, and any email address and shared settings it holds. It cannot be undone. Records on this device stay as they are.",
  confirmLabel: "Delete for all three apps",
  /** Before linking a method or deleting the account, when the last sign-in is over 10 minutes old. */
  confirmFirstTitle: "Sign in again first",
  confirmFirstBody: "Linking a sign-in method and deleting the account need a sign-in from the last 10 minutes. Sign in again with a method that is linked to this account, then choose again.",
  confirmNowhere: "Linking a sign-in method and deleting the account need a sign-in from the last 10 minutes. None of the methods linked to this account can be used here right now. Try again later.",
  confirmWith: (provider: string) => `Sign in again with ${provider}`,
  confirmCancel: "Cancel",
  tryAgain: "Try again",
  unreachableTitle: "No answer from the account server",
  unreachableBody: "The account could not be read just now. The app works fully without an account.",
  /** The two reads of the account came back under different sessions, so neither is shown. */
  changedTitle: "The sign-in changed while the account was being read",
  changedBody: "This browser may have signed in or out in another tab. No account is shown until it is read again.",
} as const;

/** One message after a sign-in or link comes back to the app, with its tone. Never green: nothing here is a check. */
export const OUTCOME_MESSAGES: Readonly<Record<AccountOutcome, { readonly tone: MessageTone; readonly text: string }>> = {
  "signed-in": { tone: "info", text: "Signed in." },
  linked: { tone: "info", text: "The sign-in method is linked to the account that started the link." },
  cancelled: { tone: "info", text: "Sign-in cancelled. Nothing changed." },
  expired: { tone: "caution", text: "The sign-in took longer than 10 minutes or was started in another browser. Nothing changed. Try again from here." },
  failed: { tone: "caution", text: "The sign-in did not complete. Nothing changed." },
  uncertain: { tone: "caution", text: "The server had a problem before it could confirm the sign-in, so whether it was completed is not known. Check the account below, and try again if it is not as you expect." },
  "identity-in-use": { tone: "caution", text: "That sign-in belongs to another account, so it was not linked. Nothing changed." },
  "provider-already-linked": { tone: "caution", text: "This account already has a sign-in from that provider, so it was not linked. Nothing changed." },
  "signed-out": { tone: "caution", text: "This browser was signed out before that finished, so nothing changed." },
  "session-changed": { tone: "caution", text: "This browser signed in or out in another tab since the account was shown, so nothing changed. Check the account below and choose again." },
  confirmed: { tone: "info", text: "You signed in again. For the next 10 minutes you can link a sign-in method or delete the account." },
  "confirm-first": { tone: "caution", text: "Nothing was linked, because your last sign-in was not in the last 10 minutes." },
  "confirm-other": { tone: "caution", text: "That sign-in could not confirm this account. Nothing changed. Sign in again with a method that is linked to it." },
  "rate-limited": { tone: "caution", text: "Too many sign-in attempts from this connection. Nothing changed. Wait a minute and try again." },
  unavailable: { tone: "caution", text: "Sign-in with that provider is not available right now. Nothing changed." },
};

/** After an action, what happened. */
export const ACTION_MESSAGES = {
  signedOut: "Signed out of Planner. Records on this device stay.",
  sessionEnded: "The session is ended.",
  unlinked: (provider: string) => `${provider} is unlinked.`,
  deleted: "The account is deleted for all three Barefoot apps. Records on this device stay.",
} as const;

/**
 * Why an action was not done. Each says that nothing changed, or, where the answer was lost or
 * could not be read, that whether it was done is unconfirmed: the server may have done it before
 * the answer was lost.
 */
export const FAILURE_MESSAGES: Readonly<Record<AccountFailure, string>> = {
  offline: "The account server did not answer, so whether this was done is unconfirmed. Check the account below before trying again.",
  unavailable: "Accounts are not available right now. Nothing changed.",
  "signed-out": "This browser is no longer signed in. Nothing changed.",
  "last-identity": "The last sign-in method cannot be unlinked. Nothing changed.",
  "session-changed": "This browser signed in or out in another tab since the account was shown, so nothing was done. Check the account below and choose again.",
  "confirm-first": "Nothing changed, because your last sign-in was not in the last 10 minutes.",
  "not-found": "That is no longer on the account. The list shows what is.",
  refused: "The server refused the request. Nothing changed.",
  "rate-limited": "Too many requests. Wait a minute and try again. Nothing changed.",
  server: "The account server gave an answer the app could not read, so whether this was done is unconfirmed. Check the account below before trying again.",
};
