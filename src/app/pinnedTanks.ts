/**
 * A cylinder that another device or tab changes must not change the plan on screen by itself. Its
 * values from before are pinned for Plan and Cave until the diver takes the new ones, changes the
 * cylinder here, or stops using it.
 */
import type { TankRecord } from "../storage/types";
import type { PlanDraft } from "./planning";

export type PinnedTanks = ReadonlyMap<string, TankRecord>;
export const NO_PINS: PinnedTanks = new Map();

/** Every Tank Bank cylinder the draft names, a gas that is switched off included. */
export function cylindersIn(draft: PlanDraft): ReadonlySet<string> {
  const gases = [draft.bottomGas, draft.travelGas, ...draft.decoGases, draft.diluent, ...draft.bailoutGases];
  return new Set(gases.flatMap((gas) => (gas.cylinderId ? [gas.cylinderId] : [])));
}

/** Pins what changed elsewhere and is in use. A cylinder pinned already keeps its first values. */
export function pinChanged(pins: PinnedTanks, changed: PinnedTanks, used: ReadonlySet<string>): PinnedTanks {
  const added = [...changed].filter(([id]) => used.has(id) && !pins.has(id));
  return added.length === 0 ? pins : new Map([...pins, ...added]);
}

export function keepPins(pins: PinnedTanks, keep: (id: string) => boolean): PinnedTanks {
  const kept = [...pins].filter(([id]) => keep(id));
  return kept.length === pins.size ? pins : new Map(kept);
}

/** The records with the pinned ones as they were. One deleted elsewhere is still there. */
export function withPins(records: readonly TankRecord[], pins: PinnedTanks): readonly TankRecord[] {
  if (pins.size === 0) return records;
  const present = new Set(records.map((record) => record.id));
  return [...records.map((record) => pins.get(record.id) ?? record), ...[...pins.values()].filter((record) => !present.has(record.id))];
}
