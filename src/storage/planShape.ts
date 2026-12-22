/**
 * Checks a saved plan from another device in full. A plan this app saved itself is read with the
 * lighter check in schema.ts. One that arrives must have every part the app shows, or opening it
 * could show a schedule with a part missing.
 */
import { isFiniteNumber, isObject } from "./codec";
import { cylinderIssues, isSavedPlan } from "./schema";

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === "string";
const flag: Check = (value) => typeof value === "boolean";
const number: Check = isFiniteNumber;
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const oneOf = (...values: readonly unknown[]): Check => (value) => values.includes(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const shape = (fields: Readonly<Record<string, Check>>): Check => (value) => isObject(value) && Object.entries(fields).every(([name, check]) => check(value[name]));

const mode = oneOf("oc", "ccr");
const environment = oneOf("open-water", "cave");
const gas = shape({ id: text, name: text, oxygen: number, helium: number, role: text, switchDepthM: optional(number), cylinderId: optional(text), maximumPPO2: optional(number) });
const cylinder: Check = (value) => isObject(value) && cylinderIssues({ createdAt: "", updatedAt: "", ...value }).length === 0;
const diagnostic = shape({
  code: text, message: text, severity: oneOf("info", "warning", "error"), field: optional(text), runtimeSeconds: optional(number), depthM: optional(number), actual: optional(number), limit: optional(number),
  gasId: optional(text), cylinderId: optional(text), depthMentions: optional(list(shape({ valueM: number, rounding: oneOf("nearest", "up", "down") }))),
});
const tissues = shape({ modelId: text, modelVersion: text, compartments: list(shape({ nitrogenBar: number, heliumBar: number })) });
const segment = shape({
  id: text, kind: text, startRuntimeSeconds: number, durationSeconds: number, startDepthM: number, endDepthM: number, gasId: text, gasName: text, setpointBar: optional(number), heldSetpointBar: optional(number),
  gf: number, ceilingDepthM: number, tissuesAfter: tissues,
});
const ledgerEntry = shape({
  gasId: text, gasName: text, cylinderId: optional(text), cylinderName: optional(text), cylinderWaterVolumeL: optional(number), startingPressureBar: optional(number), workingPressureBar: optional(number),
  startingVolumeL: optional(number), bottomUsedL: number, decoUsedL: number, totalUsedL: number, reserveL: optional(number), remainingVolumeL: optional(number), remainingPressureBar: optional(number), sufficient: flag,
  gasOnly: optional(flag), requiredVolumeL: optional(number), preBailoutDeductionL: optional(number),
  reserveCrossing: optional(shape({ runtimeSeconds: number, depthM: number, expectedPressureBar: number, requiredPressureBar: number })),
});
const plan: Check = shape({
  id: text, mode, environment, segments: list(segment), stops: list(shape({ depthM: number, durationSeconds: number, gasId: text, gasName: text })), finalTissues: tissues,
  metadata: shape({ engineVersion: text, modelId: text, coefficientSet: text, coefficientHash: text, conventionId: text, conventionVersion: text, validationStatus: text, assumptionsHash: text }),
  summary: shape({ runtimeSeconds: number, ttsSeconds: number, decompressionSeconds: number, maximumDepthM: number, firstStopDepthM: optional(number) }),
  gasLedger: list(ledgerEntry), diagnostics: list(diagnostic), safetyStatus: oneOf("calculated", "unsafe"), bailoutPlan: optional((value) => plan(value)),
});
const settings = shape({
  gfLow: number, gfHigh: number, descentRateMPerMinute: number, ascentRateMPerMinute: number, decoAscentRateMPerMinute: number, stopIncrementM: number, lastStopDepthM: number, stopTimeQuantumSeconds: number,
  minimumPPO2: number, maximumBottomPPO2: number, maximumDecoPPO2: number, conventionId: text,
});
const reserve: Check = (value) => isObject(value) && (
  value.kind === "fixed" ? number(value.minimumPressureBar)
  : value.kind === "custom" ? number(value.reserveVolumeL)
  : value.kind === "rock-bottom" ? number(value.teamSize) && number(value.stressedRmvLpm)
  : value.kind === "thirds" || value.kind === "sixths");
const baseInput = shape({
  environment, depthM: number, bottomTimeSeconds: number, settings, environmentSettings: shape({ surfacePressureBar: number, metersPerBar: number, waterVaporPressureBar: number }),
  cylinders: list(cylinder), rmv: shape({ bottomLpm: number, decoLpm: number, bailoutLpm: number, bailoutDecoLpm: number }), reservePolicy: reserve, gasOnly: optional(flag),
});
const openCircuit = shape({ bottomGas: gas, travelGas: optional(gas), decoGases: list(gas), decoRmvFrom: optional(text) });
const closedCircuit = shape({
  diluent: gas, setpointBar: number, setpointActivationDepthM: number, lowSetpointBar: optional(number), setpointDeactivationDepthM: optional(number), ascentSetpointMode: optional(text), bailoutGases: list(gas),
  diluentBailout: optional(flag), diluentPreBailoutUseL: optional(number), bailoutTriggerSecondsAtDepth: optional(number), bailoutRmvMode: optional(text), bailoutRmvSwitchSeconds: optional(number), problemSolvingTimeSeconds: optional(number),
});
const diveInput: Check = (value) => isObject(value) && baseInput(value) && (value.mode === "oc" ? openCircuit(value) : value.mode === "ccr" && closedCircuit(value));
const caveInput = shape({ mode, dive: diveInput, route: list(isObject), reserve: isObject, scenarios: optional(list(isObject)) });
const caveResult = shape({
  experimental: oneOf(true), base: plan, route: shape({ penetrationDistanceM: number, exitDistanceM: number, penetrationTimeSeconds: number, exitTimeSeconds: number, runtimeSeconds: number }),
  exitTimeline: list(isObject), gasLedger: list(ledgerEntry), limitingResource: text, reserveMarginL: number,
  scenarios: list(shape({ kind: text, plan: optional(plan), diagnostics: list(diagnostic), safe: flag })),
});

const PARTS: Readonly<Record<string, Check>> = {
  parentRevisionId: optional(text), normalizedInputSnapshot: diveInput, resolvedCylinderSnapshots: list(cylinder), resolvedGasSnapshots: list(gas), calculatedPlan: plan, warnings: list(diagnostic),
  caveInputSnapshot: optional(caveInput), caveResultSnapshot: optional(caveResult),
};

/** The parts of a saved plan that fail; an empty list means that all of it can be shown. */
export function savedPlanIssues(value: unknown): readonly string[] {
  if (!isObject(value) || !isSavedPlan(value)) return ["record"];
  const record: Record<string, unknown> = value;
  return Object.entries(PARTS).flatMap(([name, check]) => check(record[name]) ? [] : [name]);
}
