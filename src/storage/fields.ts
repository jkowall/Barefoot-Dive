/**
 * How a stored record merges. A record is a set of fields, each with the stamp of the change that
 * last set it. Of two versions of a field the later stamp wins, so the result is the same whatever
 * order versions arrive in, and when one arrives twice. Values that are only safe together are one
 * field: a merge never shows a gas, or an amount of it, that no device ever showed.
 */
import type { SyncKind } from "../sync/transport";
import { isFiniteNumber, isObject } from "./codec";
import { parseHlc } from "./hlc";
import { cylinderFaults } from "./cylinderRules";
import { cylinderIssues, isSavedPlan } from "./schema";
import { savedPlanIssues } from "./planShape";
import type { SavedPlanRecord, TankRecord } from "./types";
import type { UnitPreferences } from "./preferences";

export type RecordKind = SyncKind;
/**
 * A value `x` and the stamp `s` of the change that set it. `after`: it was set under a wrong clock and
 * stamped again later, so all that is known is that it was set after this stamp and before its own.
 */
export type Stamped = { readonly s: string; readonly x: unknown; readonly after?: string };
/** `until`: this one was made under a wrong clock, some time before this stamp, so another from before it does not take its place. */
export type Pending = Stamped & { readonly until?: string };
/** A fill that may be later than the one in use. `s`: a fill made after this settles it. `made`: its own stamp. */
export type Aside = { readonly s: string; readonly x: unknown; readonly made: string };
export type Fields = Readonly<Record<string, Stamped>>;
export type Values = Readonly<Record<string, unknown>>;

/** A stored record. A deleted one keeps its id and stamp, so that nothing brings it back. */
export type Row = {
  readonly kind: RecordKind;
  readonly id: string;
  readonly fields: Fields;
  readonly deleted?: string;
  /**
   * Counts the changes to this record on this device, those another device made included. Plan and
   * Tools tell by it that a cylinder changed. It is not synced and orders nothing.
   */
  readonly revision: number;
  /** Which row with this name this is. One that was taken away and came back counts from the start again, and is another. */
  readonly born?: string;
  /**
   * The latest fill the server is known to have, whichever device made it. It counts only when one
   * made here turns out to have been made under a clock that was ahead: then it may be the later one.
   */
  readonly server?: Stamped;
  /** The last fills this device gave out to be sent, as `givenMark` names them. One that comes back is no other device's. */
  readonly given?: readonly string[];
  /** A fill from around the time of the one in use, where one of the two was made under such a clock. It waits for the diver. */
  readonly aside?: Aside;
  /**
   * Only the diver can say what is in this cylinder: its account changed while the rest of what that
   * one had was still to come. `pending` is the latest fill that came since the one here, with its stamp.
   */
  readonly unsure?: true;
  readonly pending?: Pending;
  /** The diver said that it is wrong. It shows in Tank Bank to be corrected, and nothing else gets it before they say that it is right. */
  readonly mend?: true;
  /** The stamp of the latest version of this cylinder that this app has and cannot use. */
  readonly unread?: string;
};

export const SETTINGS_ID = "settings";
/** The format of a record as it is sent. A newer one is kept aside until the app is updated. */
export const BODY_VERSION = 1;
export const DAY_MS = 86_400_000;

const isString = (value: unknown): value is string => typeof value === "string";
const oneOf = (...values: readonly string[]) => (value: unknown): boolean => isString(value) && values.includes(value);
/** A part is spread over the record it belongs to, so a key it does not have must not come along: it could name a pressure. */
const hasOnly = (value: object, ...keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const isArchive = (value: unknown): boolean => isObject(value) && hasOnly(value, "archived", "archivedAt") && typeof value.archived === "boolean" && (value.archivedAt === undefined || isString(value.archivedAt));

/** The gas in a cylinder is its size times its pressure, so these are only right together. */
const FILL = ["waterVolumeL", "workingPressureBar", "gas", "maximumPPO2", "currentPressureBar", "minimumPressureBar"] as const;

/** A cylinder that passes every check, to test one field at a time with the check stored ones get. */
const PLAIN_CYLINDER = { id: "x", name: "x", createdAt: "x", updatedAt: "x", waterVolumeL: 1, workingPressureBar: 1, currentPressureBar: 1, maximumPPO2: 1, revision: 1, gas: { id: "x", name: "x", oxygen: 1, helium: 0, role: "bottom" } };
const cylinderPart = (value: unknown, keys: readonly string[]): boolean =>
  isObject(value) && hasOnly(value, ...keys) && keys.every((key) => key === "minimumPressureBar" || key in value) && cylinderIssues({ ...PLAIN_CYLINDER, ...value }).length === 0;

/** What can change in a saved plan is a record of its own, and has no place in the plan. */
const STATE_KEYS = ["title", "archived", "archivedAt", "updatedAt"];

const CHECKS: Readonly<Record<RecordKind, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  settings: { depth: oneOf("imperial", "metric"), pressure: oneOf("psi", "bar"), cylinderCapacity: oneOf("imperial", "metric") },
  cylinder: {
    name: isString,
    role: (value) => value === null || isString(value),
    // Tank Bank saves none of these faults, so one from another device is a fault and not a choice.
    fill: (value) => cylinderPart(value, FILL) && cylinderFaults(value as TankRecord).length === 0,
    archive: isArchive,
    created: (value) => isObject(value) && hasOnly(value, "createdAt", "updatedAt") && isString(value.createdAt) && isString(value.updatedAt),
  },
  savedPlan: { plan: (value) => isObject(value) && !STATE_KEYS.some((key) => key in value) && savedPlanIssues({ ...value, title: "x", archived: false, updatedAt: "x" }).length === 0 },
  savedPlanState: { title: isString, archive: isArchive, updated: isString },
};

const sameValue = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

/** Whether `next` replaces `current`: by its stamp, and for one stamp with two values by the values themselves. */
function replaces(next: Stamped, current: Stamped | undefined): boolean {
  if (current === undefined || next.s > current.s) return true;
  return next.s === current.s && !sameValue(next.x, current.x) && JSON.stringify(next.x) > JSON.stringify(current.x);
}

/** Both sets of fields as one. Returns `current` itself when nothing in it changes. */
export function mergeFields(current: Fields, incoming: Fields): Fields {
  const won = Object.entries(incoming).filter(([name, field]) => replaces(field, Object.hasOwn(current, name) ? current[name] : undefined));
  return won.length === 0 ? current : { ...current, ...Object.fromEntries(won) };
}

type Version = { readonly kind: RecordKind; readonly id: string; readonly fields: Fields; readonly deleted?: string; readonly aside?: Aside };

/**
 * The fill that may be later than `fill`, of those that lost against it: one that was made after what
 * the device with the wrong clock knew of. A later one made with a right clock leaves none.
 */
function asideOf(fill: Stamped | undefined, before: readonly (Stamped | undefined)[], asides: readonly (Aside | undefined)[]): Aside | undefined {
  if (fill === undefined) return undefined;
  const { after } = fill;
  const lost = after === undefined ? [] : before.flatMap((other) => (other !== undefined && other.s < fill.s && other.s > after && !sameValue(other.x, fill.x) ? [{ s: fill.s, x: other.x, made: other.s }] : []));
  const open = asides.filter((aside) => aside !== undefined && aside.s >= fill.s && !sameValue(aside.x, fill.x)) as Aside[];
  return [...open, ...lost].reduce<Aside | undefined>((latest, one) => (latest === undefined || one.made > latest.made ? one : latest), undefined);
}

/** A record with a version merged in. A deletion is final, whatever its stamp. Returns `row` itself when nothing changes. */
export function mergeRow(row: Row | undefined, version: Version): Row {
  const { kind, id } = version;
  if (version.deleted !== undefined) {
    if (row?.deleted !== undefined && row.deleted <= version.deleted) return row;
    return { kind, id, fields: {}, deleted: version.deleted, revision: (row?.revision ?? 0) + 1, ...(row?.born === undefined ? {} : { born: row.born }) };
  }
  if (row === undefined) return { kind, id, fields: version.fields, revision: 1, ...(version.aside === undefined ? {} : { aside: version.aside }) };
  if (row.deleted !== undefined) return row;
  const fields = mergeFields(row.fields, version.fields);
  const aside = kind === "cylinder" ? asideOf(fields.fill, [row.fields.fill, version.fields.fill], [row.aside, version.aside]) : undefined;
  if (fields === row.fields && aside?.made === row.aside?.made) return row;
  const next: Row = { ...row, fields, revision: row.revision + 1 };
  delete (next as { aside?: Aside }).aside;
  return aside === undefined ? next : { ...next, aside };
}

/** The stamp of a field, when the record has it. */
export const stampOf = (row: Row | undefined, name: string): string | undefined => (row !== undefined && Object.hasOwn(row.fields, name) ? row.fields[name].s : undefined);

export type BodyProblem = "newer" | "invalid" | "ahead";

/** The fields of a pulled version, or why it is kept aside. */
export function readBody(kind: RecordKind, text: string, nowMs: number): { readonly fields: Fields } | BodyProblem {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (!isObject(body) || !isFiniteNumber(body.v)) return "invalid";
  if (body.v > BODY_VERSION) return "newer";
  if (body.v !== BODY_VERSION || !isObject(body.fields)) return "invalid";
  const fields = Object.entries(body.fields);
  if (fields.length === 0) return "invalid";
  for (const [name, field] of fields) {
    if (!isObject(field) || !isString(field.s)) return "invalid";
    const stamp = parseHlc(field.s);
    if (field.after !== undefined && (!isString(field.after) || parseHlc(field.after) === undefined)) return "invalid";
    if (stamp === undefined || !Object.hasOwn(CHECKS[kind], name) || !CHECKS[kind][name](field.x)) return "invalid";
    if (stamp.ms > nowMs + DAY_MS) return "ahead";
  }
  return { fields: body.fields as Fields };
}

export function writeBody(fields: Fields): string {
  return JSON.stringify({ v: BODY_VERSION, fields });
}

/** The values as one change stamps them. */
export function stamped(values: Values, stamp: string): Fields {
  return Object.fromEntries(Object.entries(values).map(([name, x]) => [name, { s: stamp, x }]));
}

/** The values in `next` that differ from those in `current`. */
export function changedValues(current: Values, next: Values): Values {
  return Object.fromEntries(Object.entries(next).filter(([name, value]) => !Object.hasOwn(current, name) || !sameValue(current[name], value)));
}

/** Differs between any two states of a row that the screens show differently. */
export const versionOf = (row: Row | undefined): string | undefined => (row === undefined ? undefined : `${row.born ?? ""} ${row.revision}`);

export const valueOf = (row: Row | undefined, name: string): unknown => (row !== undefined && Object.hasOwn(row.fields, name) ? row.fields[name].x : undefined);

/** The time of the last change, for display. What was saved before stamps keeps the time it had. */
function lastChange(known: string, rows: readonly (Row | undefined)[]): string {
  const ms = Math.max(...rows.flatMap((row) => Object.values(row?.fields ?? {}).map((field) => parseHlc(field.s)?.ms ?? 0)), 0);
  const time = ms === 0 ? "" : new Date(ms).toISOString();
  return time > known ? time : known;
}

export function cylinderValues(record: TankRecord): Values {
  const { name, role, waterVolumeL, workingPressureBar, gas, maximumPPO2, currentPressureBar, minimumPressureBar, archived, archivedAt, createdAt, updatedAt } = record;
  return {
    name,
    role: role ?? null,
    fill: { waterVolumeL, workingPressureBar, gas, maximumPPO2, currentPressureBar, ...(minimumPressureBar === undefined ? {} : { minimumPressureBar }) },
    archive: { archived: archived ?? false, ...(archivedAt === undefined ? {} : { archivedAt }) },
    created: { createdAt, updatedAt },
  };
}

/** Whether a later version of what is in this cylinder is here that this app cannot use. */
export const isUnread = (row: Row): boolean => row.unread !== undefined && row.unread > (stampOf(row, "fill") ?? "");
/** Whether another device may have changed what is in this cylinder, and nobody knows to what. */
export const isOutdated = (row: Row): boolean => (row.unsure === true && row.mend !== true) || isUnread(row);
/** An unsure cylinder with another fill to choose from. What the diver said before was not about this one. */
export function askedOf(row: Row, fill: Stamped): Row {
  const { pending } = row;
  // Of the three, the one here is then the oldest.
  const next: Row = pending?.until !== undefined && fill.s <= pending.until
    ? { ...row, fields: { ...row.fields, fill }, pending: { ...pending, s: fill.s }, revision: row.revision + 1 }
    : { ...row, pending: fill, revision: row.revision + 1 };
  delete (next as { mend?: true }).mend;
  return next;
}
/** The other fill the diver has to choose from, when there is one. */
export const otherFill = (row: Row): unknown => (row.unsure ? row.pending?.x ?? row.aside?.x : row.aside?.x);
/** A record about which the diver has said what is in it. */
export function settled(row: Row): Row {
  const next = { ...row };
  for (const name of ["aside", "unsure", "pending", "mend"] as const) delete (next as Partial<Record<typeof name, unknown>>)[name];
  return next;
}

/** The cylinder a record holds, or undefined while it is deleted, a part of it has not arrived, or its pressure may be an old one. */
export function cylinderOf(row: Row | undefined): TankRecord | undefined {
  if (row === undefined || isOutdated(row)) return undefined;
  const held = cylinderHeld(row);
  return held !== undefined && row.mend ? { ...held, unchecked: true } : held;
}
/** The same though its pressure may be an old one, to ask the diver about it. */
export function cylinderHeld(row: Row): TankRecord | undefined {
  if (row.deleted !== undefined) return undefined;
  const name = valueOf(row, "name");
  const fill = valueOf(row, "fill");
  const created = valueOf(row, "created") as { readonly createdAt: string; readonly updatedAt: string } | undefined;
  const archive = valueOf(row, "archive");
  if (name === undefined || fill === undefined || created === undefined || archive === undefined) return undefined;
  const role = valueOf(row, "role");
  return {
    id: row.id, name, ...(role === null || role === undefined ? {} : { role }), ...(fill as object), ...(archive as object),
    revision: row.revision, createdAt: created.createdAt, updatedAt: lastChange(created.updatedAt, [row]),
  } as TankRecord;
}

/** The calculated plan, which never changes. Its title does, so that is not in it. */
export function planValues(record: SavedPlanRecord): Values {
  const plan: Record<string, unknown> = { ...record };
  for (const key of STATE_KEYS) delete plan[key];
  return { plan };
}

/** What can change in a saved plan: its title and whether it is archived. */
export function planStateValues(record: SavedPlanRecord): Values {
  return { title: record.title, archive: { archived: record.archived, ...(record.archivedAt === undefined ? {} : { archivedAt: record.archivedAt }) }, updated: record.updatedAt };
}

/** The saved plan two records hold, or undefined while either is missing: without its state, nobody knows whether it is archived. */
export function savedPlanOf(plan: Row | undefined, state: Row | undefined): SavedPlanRecord | undefined {
  const snapshot = plan === undefined || plan.deleted !== undefined ? undefined : valueOf(plan, "plan") as SavedPlanRecord | undefined;
  const title = valueOf(state, "title");
  const archive = valueOf(state, "archive");
  if (snapshot === undefined || title === undefined || archive === undefined) return undefined;
  const updated = (valueOf(state, "updated") as string | undefined) ?? snapshot.createdAt;
  const record = { ...snapshot, title, ...(archive as object), updatedAt: lastChange(updated, [state]) };
  return isSavedPlan(record) ? record : undefined;
}

export function preferencesOf(row: Row | undefined, defaults: UnitPreferences): UnitPreferences {
  return { ...defaults, ...Object.fromEntries(Object.entries(row?.fields ?? {}).map(([name, field]) => [name, field.x])) };
}
