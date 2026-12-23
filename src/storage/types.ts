import type { Cylinder, Diagnostic, DivePlan, DivePlanInput, Gas } from "../domain/types";
import type { CavePlanInput, CavePlanResult } from "../cave";

export const STORAGE_SCHEMA_VERSION = 1 as const;
export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type Clock = () => string;
export type IdGenerator = (kind: "cylinder" | "plan") => string;
export type StorageDiagnostic = {
  readonly code: "STORAGE_UNAVAILABLE" | "STORAGE_QUOTA" | "STORAGE_CORRUPT" | "STORAGE_INVALID" | "STORAGE_CONFLICT" | "STORAGE_RECORD_QUARANTINED";
  readonly message: string;
  readonly key: string;
  readonly cause?: unknown;
  /** Present on `STORAGE_RECORD_QUARANTINED`: locates the stored record that was not loaded. */
  readonly record?: StorageRecordLocation;
};
export type StorageRecordLocation = {
  /** Zero-based position in the stored record array. */
  readonly index: number;
  readonly id?: string;
  readonly name?: string;
  /** Record fields that failed runtime validation, for example `gas.oxygen`; `record` when the entry is not an object. */
  readonly fields: readonly string[];
};
export type StorageResult<T> =
  | { readonly ok: true; readonly value: T; readonly diagnostics: readonly StorageDiagnostic[] }
  | { readonly ok: false; readonly error: StorageDiagnostic; readonly diagnostics: readonly StorageDiagnostic[] };
export type TankDraft = Omit<Cylinder, "id" | "revision" | "archived"> & { readonly archived?: boolean };
export type TankRecord = Cylinder & { readonly createdAt: string; readonly updatedAt: string; readonly archivedAt?: string;
  /** The diver said that its values are wrong and has not confirmed new ones. Only Tank Bank shows it, and it is not stored with the cylinder. */
  readonly unchecked?: true;
};
export type SavedPlanRecord = {
  readonly id: string; readonly title: string; readonly createdAt: string; readonly updatedAt: string;
  readonly archived: boolean; readonly archivedAt?: string; readonly revision: number; readonly lineageId: string;
  readonly parentRevisionId?: string; readonly normalizedInputSnapshot: DivePlanInput;
  readonly resolvedCylinderSnapshots: readonly Cylinder[]; readonly resolvedGasSnapshots: readonly Gas[];
  readonly calculatedPlan: DivePlan; readonly engineVersion: string; readonly conventionId: string;
  readonly conventionVersion: string; readonly warnings: readonly Diagnostic[];
  /** Complete immutable cave context when this record represents a cave plan. */
  readonly caveInputSnapshot?: CavePlanInput;
  readonly caveResultSnapshot?: CavePlanResult;
};
export type SavedPlanDraft = {
  readonly title: string; readonly normalizedInputSnapshot: DivePlanInput; readonly calculatedPlan: DivePlan;
  readonly warnings?: readonly Diagnostic[];
  readonly caveInputSnapshot?: CavePlanInput;
  readonly caveResultSnapshot?: CavePlanResult;
};
/**
 * Where a store keeps its records. By default that is one `localStorage` key. `shared` records are
 * frozen and handed out as they are, since copying every saved plan for each read would be slow.
 */
export type RecordSource<Entry> = {
  readonly shared?: boolean;
  readonly read: () => StorageResult<readonly Entry[]>;
  readonly write: (next: readonly Entry[]) => StorageResult<unknown>;
  /** Absent where a write is stored by the time it answers. `read`: only what is stored. `done`: whether the last write was. */
  readonly stored?: { readonly read: () => StorageResult<readonly Entry[]>; readonly done: () => Promise<boolean> };
};
export type StorageOptions = { readonly storage: StorageLike; readonly clock?: Clock; readonly idGenerator?: IdGenerator };
