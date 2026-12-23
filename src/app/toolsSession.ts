import type { Diagnostic } from "../domain/types";
import type { TankRecord } from "../storage/types";
import type { ToolId } from "./toolsCatalog";

export type ToolsView = "library" | "tool";
export type ToolDraft = Record<string, unknown>;
export type EmergencyResultSignature = {
  readonly inputHash: string;
  readonly tankId?: string;
  readonly tankRevision?: number;
  readonly calculatedAt: number;
};
export type StoredToolResult = {
  readonly value: unknown;
  readonly warnings: readonly Diagnostic[];
  readonly errors?: readonly Diagnostic[];
  readonly signature?: EmergencyResultSignature;
  readonly emergencyInputSnapshot?: EmergencyInputSnapshot;
};
export type EmergencyInputSnapshot = {
  readonly mode: "oc" | "ccr";
  readonly emergencyMode: "rock-bottom" | "simplified-bailout";
  readonly failureDepthM: number;
  readonly teamSize: number;
  readonly stressedRmvLpm: number;
  readonly segments: readonly { readonly kind: "ascent" | "stop"; readonly startDepthM: number; readonly endDepthM: number; readonly durationSeconds: number; readonly rmvLpm: number }[];
  readonly environment: { readonly surfacePressureBar: number; readonly metersPerBar: number };
  readonly cylinder?: { readonly waterVolumeL: number; readonly workingPressureBar: number; readonly startingPressureBar: number; readonly reservePressureBar: number };
  readonly tank?: { readonly id: string; readonly revision: number; readonly name: string; readonly gas: { readonly id: string; readonly name: string; readonly oxygen: number; readonly helium: number } };
};
export type ToolsSessionState = {
  readonly view: ToolsView;
  readonly activeTool: ToolId;
  readonly lastTool?: ToolId;
  readonly drafts: Readonly<Partial<Record<ToolId, ToolDraft>>>;
  readonly results: Readonly<Partial<Record<ToolId, StoredToolResult>>>;
  readonly emergencyResultSignature?: EmergencyResultSignature;
};

export const createInitialToolsSessionState = (): ToolsSessionState => ({
  view: "library",
  activeTool: "mod",
  lastTool: undefined,
  drafts: {},
  results: {},
  emergencyResultSignature: undefined,
});

/** What a tool takes from a cylinder. */
export const tankSnapshot = (tank: TankRecord) => ({
  tankId: tank.id, tankRevision: tank.revision, tankName: tank.name, tankGasId: tank.gas.id, tankGasName: tank.gas.name,
  oxygen: tank.gas.oxygen, helium: tank.gas.helium,
  cylinderWaterVolumeL: tank.waterVolumeL, workingPressureBar: tank.workingPressureBar, startingPressureBar: tank.currentPressureBar, reservePressureBar: tank.minimumPressureBar ?? 0,
});

/** What each tool calculates with that a cylinder can give. */
const TANK_KEYS: Readonly<Partial<Record<ToolId, readonly (keyof ReturnType<typeof tankSnapshot>)[]>>> = {
  mod: ["oxygen"], ppo2: ["oxygen"], end: ["oxygen", "helium"], "gas-density": ["oxygen", "helium"],
  "sac-rmv": ["cylinderWaterVolumeL", "workingPressureBar", "startingPressureBar"],
  "gas-duration": ["cylinderWaterVolumeL", "workingPressureBar", "startingPressureBar", "reservePressureBar"],
  "cylinder-gas": ["cylinderWaterVolumeL", "workingPressureBar", "startingPressureBar", "reservePressureBar"],
  "emergency-gas": ["cylinderWaterVolumeL", "workingPressureBar", "startingPressureBar", "reservePressureBar"],
};
/** The cylinder some values of a tool still come from after others were typed over. */
export type PartlyFrom = { readonly id: string; readonly keys: readonly string[] };
export function partlyFrom(tool: ToolId, id: string, before: PartlyFrom | undefined, typed: readonly string[]): PartlyFrom | undefined {
  const from = id ? { id, keys: TANK_KEYS[tool] ?? [] } : before;
  const keys = (from?.keys ?? []).filter((key) => !typed.includes(key));
  return from === undefined || keys.length === 0 ? undefined : { id: from.id, keys };
}

/** Every tool that took one of these cylinders takes it again, as it is now. */
export function withCurrentTanks(state: ToolsSessionState, cylinders: { readonly has: (id: string) => boolean }, tanks: readonly TankRecord[]): ToolsSessionState {
  const drafts = Object.fromEntries(Object.entries(state.drafts).map(([tool, draft]) => {
    const partly = draft.partly as PartlyFrom | undefined;
    const from = draft.tankId || partly?.id;
    const tank = typeof from === "string" && cylinders.has(from) ? tanks.find(({ id }) => id === from) : undefined;
    if (tank === undefined) return [tool, draft];
    const now = tankSnapshot(tank);
    return [tool, { ...draft, ...(draft.tankId ? now : Object.fromEntries(Object.entries(now).filter(([key]) => partly?.keys.includes(key)))) }];
  }));
  return { ...state, drafts };
}

export function updateToolsSession(state: ToolsSessionState, change: Partial<ToolsSessionState>): ToolsSessionState {
  return { ...state, ...change };
}
