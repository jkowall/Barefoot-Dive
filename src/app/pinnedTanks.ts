/**
 * A cylinder that another device or tab changes must not change the plan on screen by itself. Its
 * values from before are pinned for Plan and Cave until the diver takes the new ones, changes the
 * cylinder here, or stops using it. They hold only where the cylinder was in use at the time: one
 * chosen for another gas is chosen as Tank Bank shows it now, and then no use of it stays with the
 * old values, since one cylinder has one pressure.
 */
import type { TankRecord } from "../storage/types";
import type { PlanDraft } from "./planning";

export type PinnedTanks = ReadonlyMap<string, TankRecord>;
export const NO_PINNED: PinnedTanks = new Map();
/** For each cylinder, the gases of a draft that use it. */
export type CylinderUses = ReadonlyMap<string, ReadonlySet<string>>;
export type Pins = ReadonlyMap<string, { readonly record: TankRecord; readonly uses: ReadonlySet<string> }>;
export const NO_PINS: Pins = new Map();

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
export function pinsInUse(pins: Pins, used: CylinderUses): Pins {
  let same = true;
  const kept = [...pins].flatMap(([id, pin]) => {
    const uses = used.get(id);
    if (uses !== undefined && uses.size === pin.uses.size && [...uses].every((use) => pin.uses.has(use))) return [[id, pin] as const];
    same = false;
    return uses === undefined || ![...uses].every((use) => pin.uses.has(use)) ? [] : [[id, { ...pin, uses }] as const];
  });
  return same ? pins : new Map(kept);
}

export function withoutPins(pins: Pins, gone: (id: string, record: TankRecord) => boolean): Pins {
  const kept = [...pins].filter(([id, { record }]) => !gone(id, record));
  return kept.length === pins.size ? pins : new Map(kept);
}

export const pinnedRecords = (pins: Pins): PinnedTanks => (pins.size === 0 ? NO_PINNED : new Map([...pins].map(([id, { record }]) => [id, record])));

/** The records with the pinned ones as they were. One deleted elsewhere is still there. */
export function withPins(records: readonly TankRecord[], pinned: PinnedTanks): readonly TankRecord[] {
  if (pinned.size === 0) return records;
  const present = new Set(records.map((record) => record.id));
  return [...records.map((record) => pinned.get(record.id) ?? record), ...[...pinned.values()].filter((record) => !present.has(record.id))];
}
