/**
 * How a stored record merges. A record is a set of fields, each with the stamp of the change that
 * last set it. Of two versions of a field the later stamp wins, so the result is the same whatever
 * order versions arrive in, and when one arrives twice. Values that are only safe together are one
 * field: a merge never shows a gas that no device ever showed.
 */
import type { SyncKind } from "../sync/transport";
import { isFiniteNumber, isObject } from "./codec";
import { parseHlc } from "./hlc";
import { cylinderIssues, isSavedPlan } from "./schema";
import { savedPlanIssues } from "./planShape";
import type { SavedPlanRecord, TankRecord } from "./types";
import type { UnitPreferences } from "./preferences";

export type RecordKind = SyncKind;
/** A value `x` and the stamp `s` of the change that set it. */
export type Stamped = { readonly s: string; readonly x: unknown };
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
};

export const SETTINGS_ID = "settings";
/** The format of a record as it is sent. A newer one is kept aside until the app is updated. */
export const BODY_VERSION = 1;
export const DAY_MS = 86_400_000;

const isString = (value: unknown): value is string => typeof value === "string";
const oneOf = (...values: readonly string[]) => (value: unknown): boolean => isString(value) && values.includes(value);
const isArchive = (value: unknown): boolean => isObject(value) && typeof value.archived === "boolean" && (value.archivedAt === undefined || isString(value.archivedAt));

/** A cylinder that passes every check, to test one field at a time with the check stored ones get. */
const PLAIN_CYLINDER = { id: "x", name: "x", createdAt: "x", updatedAt: "x", waterVolumeL: 1, workingPressureBar: 1, currentPressureBar: 1, maximumPPO2: 1, revision: 1, gas: { id: "x", name: "x", oxygen: 1, helium: 0, role: "bottom" } };
const cylinderPart = (value: unknown, keys: readonly string[]): boolean =>
  isObject(value) && Object.keys(value).every((key) => keys.includes(key)) && keys.every((key) => key === "minimumPressureBar" || key in value) && cylinderIssues({ ...PLAIN_CYLINDER, ...value }).length === 0;

/** The app never saves a gas that is no mix, so one from another device is a fault and not a choice. */
const isMix = (value: unknown): boolean => {
  const gas = isObject(value) && isObject(value.gas) ? value.gas : {};
  return isFiniteNumber(gas.oxygen) && isFiniteNumber(gas.helium) && gas.oxygen >= 0 && gas.helium >= 0 && gas.oxygen + gas.helium <= 1 + 1e-9;
};

const CHECKS: Readonly<Record<RecordKind, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  settings: { depth: oneOf("imperial", "metric"), pressure: oneOf("psi", "bar"), cylinderCapacity: oneOf("imperial", "metric") },
  cylinder: {
    name: isString,
    role: (value) => value === null || isString(value),
    size: (value) => cylinderPart(value, ["waterVolumeL", "workingPressureBar"]),
    gas: (value) => cylinderPart(value, ["gas", "maximumPPO2", "currentPressureBar", "minimumPressureBar"]) && isMix(value),
    archive: isArchive,
    created: (value) => isObject(value) && isString(value.createdAt) && isString(value.updatedAt),
  },
  savedPlan: { plan: (value) => isObject(value) && savedPlanIssues({ ...value, archived: false, updatedAt: "x" }).length === 0 },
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

/** A record with a version merged in. A deletion is final, whatever its stamp. Returns `row` itself when nothing changes. */
export function mergeRow(row: Row | undefined, version: { readonly kind: RecordKind; readonly id: string; readonly fields: Fields; readonly deleted?: string }): Row {
  const { kind, id } = version;
  if (version.deleted !== undefined) {
    if (row?.deleted !== undefined && row.deleted <= version.deleted) return row;
    return { kind, id, fields: {}, deleted: version.deleted, revision: (row?.revision ?? 0) + 1 };
  }
  if (row === undefined) return { kind, id, fields: version.fields, revision: 1 };
  if (row.deleted !== undefined) return row;
  const fields = mergeFields(row.fields, version.fields);
  return fields === row.fields ? row : { ...row, fields, revision: row.revision + 1 };
}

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

const valueOf = (row: Row | undefined, name: string): unknown => (row !== undefined && Object.hasOwn(row.fields, name) ? row.fields[name].x : undefined);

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
    size: { waterVolumeL, workingPressureBar },
    gas: { gas, maximumPPO2, currentPressureBar, ...(minimumPressureBar === undefined ? {} : { minimumPressureBar }) },
    archive: { archived: archived ?? false, ...(archivedAt === undefined ? {} : { archivedAt }) },
    created: { createdAt, updatedAt },
  };
}

/** The cylinder a record holds, or undefined while it is deleted or a part of it has not arrived. */
export function cylinderOf(row: Row | undefined): TankRecord | undefined {
  if (row === undefined || row.deleted !== undefined) return undefined;
  const name = valueOf(row, "name");
  const size = valueOf(row, "size");
  const gas = valueOf(row, "gas");
  const created = valueOf(row, "created") as { readonly createdAt: string; readonly updatedAt: string } | undefined;
  if (name === undefined || size === undefined || gas === undefined || created === undefined) return undefined;
  const role = valueOf(row, "role");
  return {
    id: row.id, name, ...(role === null || role === undefined ? {} : { role }), ...(size as object), ...(gas as object), archived: false, ...(valueOf(row, "archive") as object | undefined),
    revision: row.revision, createdAt: created.createdAt, updatedAt: lastChange(created.updatedAt, [row]),
  } as TankRecord;
}

/** The calculated plan, which never changes, with the title it was first saved under. */
export function planValues(record: SavedPlanRecord): Values {
  const plan: Record<string, unknown> = { ...record };
  delete plan.archived;
  delete plan.archivedAt;
  delete plan.updatedAt;
  return { plan };
}

/** What can change in a saved plan: its title and whether it is archived. */
export function planStateValues(record: SavedPlanRecord): Values {
  return { title: record.title, archive: { archived: record.archived, ...(record.archivedAt === undefined ? {} : { archivedAt: record.archivedAt }) }, updated: record.updatedAt };
}

export function savedPlanOf(plan: Row | undefined, state: Row | undefined): SavedPlanRecord | undefined {
  const snapshot = plan === undefined || plan.deleted !== undefined ? undefined : valueOf(plan, "plan") as SavedPlanRecord | undefined;
  if (snapshot === undefined) return undefined;
  const title = valueOf(state, "title") ?? snapshot.title;
  const updated = (valueOf(state, "updated") as string | undefined) ?? snapshot.createdAt;
  const record = { ...snapshot, title, archived: false, ...(valueOf(state, "archive") as object | undefined), updatedAt: lastChange(updated, [state]) };
  return isSavedPlan(record) ? record : undefined;
}

export function preferencesOf(row: Row | undefined, defaults: UnitPreferences): UnitPreferences {
  return { ...defaults, ...Object.fromEntries(Object.entries(row?.fields ?? {}).map(([name, field]) => [name, field.x])) };
}
