/**
 * What the sync client and the Worker agree on (documentation/backend.md, Sync transport): the
 * kinds, the limits, and the shape of a call. No imports, so both sides can take it.
 */

/**
 * The record kinds that sync. A saved plan is two records with one id: the calculated plan, which
 * never changes and is large, and its state, the title and whether it is archived, which can change
 * without sending the plan again.
 */
export const SYNC_KINDS = ["settings", "cylinder", "savedPlan", "savedPlanState"] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];
/** The kinds whose records are deleted by a tombstone. A saved plan's takes its state along. */
export const TOMBSTONE_KINDS = ["cylinder", "savedPlan"] as const;
export type TombstoneKind = (typeof TOMBSTONE_KINDS)[number];

/**
 * How far past the server's time a stamp may be. A device whose clock is further ahead has to be set
 * right first: its changes would win over every later one until that time came.
 */
export const MAX_AHEAD_MS = 10 * 60_000;
export const MAX_CHANGES_PER_PUSH = 200;
export const PULL_PAGE = 100;
/** A page stops before it passes this many bytes of bodies, but always holds at least one version. */
export const PULL_PAGE_BYTES = 4_000_000;
/**
 * A saved plan travels compressed. The largest plan measured takes about
 * 580,000 bytes that way. D1 holds at most 2,000,000 bytes in one row or one bound value, and the
 * Worker binds a whole push as one value, so a request stays under that too.
 */
const MAX_SAVED_PLAN_BYTES = 1_000_000;
const MAX_BODY_BYTES = 65_536;
export const MAX_REQUEST_BYTES = 1_500_000;
/**
 * What one account may hold here: each version's body, and VERSION_BYTES for its row. A push with a
 * saved plan has to stay under it. One without may pass it by SMALL_SPARE_BYTES, so that a full account
 * still gets a cylinder's new pressure to the other devices. A deletion always goes through: its mark
 * is counted apart, and of an account with more than MAX_ACCOUNT_MARKS the oldest are dropped.
 */
export const MAX_ACCOUNT_BYTES = 50_000_000;
export const SMALL_SPARE_BYTES = 5_000_000;
/** The last of it takes only what is in a cylinder and whether it is in use, so no name or setting can keep a new pressure out. */
export const FILLS_ONLY_BYTES = 1_000_000;
export const VERSION_BYTES = 512;
export const MAX_ACCOUNT_MARKS = 20_000;
/** What a full account still takes, in bytes: for a push with a saved plan in it, for one without, and for one that only says what is in cylinders or whether they are in use. */
export type Room = { readonly plans: number; readonly small: number; readonly fills: number };

/** The largest body of a kind, in UTF-8 bytes. */
export function maxBodyBytes(kind: SyncKind): number {
  return kind === "savedPlan" ? MAX_SAVED_PLAN_BYTES : MAX_BODY_BYTES;
}

/** The header that names the account a call is for. */
export const ACCOUNT_HEADER = "X-Planner-Account";

/** One record version as it is sent: the body is the text the device made of it, and a tombstone has none. */
export interface PushedChange {
  readonly kind: SyncKind;
  readonly id: string;
  readonly hlc: string;
  readonly deleted: boolean;
  readonly body: string | null;
}

/** One record version of a page. A newer build can have pushed a kind this one does not know. */
export interface PulledChange {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly hlc: string;
  /** The device that pushed it, which need not be the one that made it. */
  readonly deviceId: string;
  readonly deleted: boolean;
  readonly body: string | null;
}

export interface SyncRequest {
  readonly deviceId: string;
  readonly cursor: number;
  readonly changes: readonly PushedChange[];
}

/** Every answer to a call, a push's included. */
export interface SyncPage {
  readonly accepted: number;
  readonly cursor: number;
  readonly more: boolean;
  /** The server's time, by which a device tells whether its clock is right again. */
  readonly now: number;
  readonly changes: readonly PulledChange[];
  /** After a push: what the account still takes. */
  readonly room?: Room;
}

/** Names one version of a record in an answer that refuses it. */
export interface VersionKey {
  readonly kind: string;
  readonly id: string;
  readonly hlc: string;
}
