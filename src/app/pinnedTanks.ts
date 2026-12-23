/**
 * A cylinder that another device or tab changes must not change the plan on screen by itself. Its
 * values from before are pinned for Plan and Cave until the diver takes the new ones, changes the
 * cylinder here, or stops using it. They hold only where the cylinder was in use at the time: one
 * chosen for another gas is chosen as Tank Bank shows it now, and then no use of it stays with the
 * old values, since one cylinder has one pressure.
 */
import { isFill, type Fill } from "../storage/library";
import type { TankRecord } from "../storage/types";
import type { PlanDraft } from "./planning";

export type PinnedTanks = ReadonlyMap<string, TankRecord>;
export const NO_PINNED: PinnedTanks = new Map();
/** For each cylinder, the gases of a draft that use it. */
export type CylinderUses = ReadonlyMap<string, ReadonlySet<string>>;
type InUse<Values> = ReadonlyMap<string, { readonly record: Values; readonly uses: ReadonlySet<string> }>;
export type Pins = InUse<TankRecord>;
export const NO_PINS: Pins = new Map();
/** What the diver discarded of cylinders in use, until they say that they checked what the plan has now. */
export type Replaced = InUse<Fill>;
export const NONE_REPLACED: Replaced = new Map();

/** Every Tank Bank cylinder the draft names, a gas that is switched off included. */
export function cylindersIn(draft: PlanDraft): CylinderUses {
  const uses = new Map<string, Set<string>>();
  const gases = [["bottom", draft.bottomGas], ["travel", draft.travelGas], ["diluent", draft.diluent], ...draft.decoGases.map((gas) => [`deco ${gas.key}`, gas] as const), ...draft.bailoutGases.map((gas) => [`bailout ${gas.key}`, gas] as const)] as const;
  for (const [use, { cylinderId }] of gases) if (cylinderId) uses.set(cylinderId, (uses.get(cylinderId) ?? new Set()).add(use));
  return uses;
}

/** Pins what changed elsewhere and is in use. A cylinder pinned already keeps its first values. */
export function pinChanged(pins: Pins, changed: PinnedTanks, used: CylinderUses): Pins {
  const added = [...changed].flatMap(([id, record]) => {
    const uses = used.get(id);
    return uses === undefined || pins.has(id) ? [] : [[id, { record, uses }] as const];
  });
  return added.length === 0 ? pins : new Map([...pins, ...added]);
}

/** Lets go of every cylinder that is not used any more, or that is now used for another gas too. */
export function pinsInUse<Values>(pins: InUse<Values>, used: CylinderUses): InUse<Values> {
  let same = true;
  const kept = [...pins].flatMap(([id, pin]) => {
    const uses = used.get(id);
    if (uses !== undefined && uses.size === pin.uses.size && [...uses].every((use) => pin.uses.has(use))) return [[id, pin] as const];
    same = false;
    return uses === undefined || ![...uses].every((use) => pin.uses.has(use)) ? [] : [[id, { ...pin, uses }] as const];
  });
  return same ? pins : new Map(kept);
}

export function withoutPins<Values>(pins: InUse<Values>, gone: (id: string, record: Values) => boolean): InUse<Values> {
  const kept = [...pins].filter(([id, { record }]) => !gone(id, record));
  return kept.length === pins.size ? pins : new Map(kept);
}

/** Notes what was discarded and is in use. The latest counts: the plan has what comes after it. */
export function noteDiscarded(replaced: Replaced, discarded: ReadonlyMap<string, Fill>, used: CylinderUses): Replaced {
  const added = [...discarded].flatMap(([id, record]) => {
    const uses = used.get(id);
    return uses === undefined ? [] : [[id, { record, uses }] as const];
  });
  return added.length === 0 ? replaced : new Map([...replaced, ...added]);
}

/** The cylinders the plan has other values of than those discarded. A pinned one is named already, and one that is not here yet has none. */
export const replacedRecords = (replaced: Replaced, records: readonly TankRecord[], pins: ReadonlyMap<string, unknown>): readonly TankRecord[] =>
  records.filter((record) => { const was = replaced.get(record.id); return was !== undefined && !pins.has(record.id) && !isFill(record, was.record); });

export const pinnedRecords = (pins: Pins): PinnedTanks => (pins.size === 0 ? NO_PINNED : new Map([...pins].map(([id, { record }]) => [id, record])));

/** The records with the pinned ones as they were. One deleted elsewhere is still there. */
export function withPins(records: readonly TankRecord[], pinned: PinnedTanks): readonly TankRecord[] {
  if (pinned.size === 0) return records;
  const present = new Set(records.map((record) => record.id));
  return [...records.map((record) => pinned.get(record.id) ?? record), ...[...pinned.values()].filter((record) => !present.has(record.id))];
}
