/**
 * Checks a saved plan from another device in full. A plan this app saved itself is read with the
 * lighter check in schema.ts. One that arrives must have every part the app shows, or opening it
 * could show a schedule with a part missing. The parts must agree with each other too: a schedule
 * with a gap, or stops that are not in it, would look like any other.
 */
import { isFiniteNumber, isObject } from "./codec";
import { cylinderIssues, isSavedPlan } from "./schema";
import type { DivePlan, DivePlanInput } from "../domain/types";

type Check = (value: unknown) => boolean;
const text: Check = (value) => typeof value === "string";
const flag: Check = (value) => typeof value === "boolean";
const number: Check = isFiniteNumber;
const amount: Check = (value) => isFiniteNumber(value) && value >= 0;
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const oneOf = (...values: readonly unknown[]): Check => (value) => values.includes(value);
const both = (first: Check, second: Check): Check => (value) => first(value) && second(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const shape = (fields: Readonly<Record<string, Check>>): Check => (value) => isObject(value) && Object.entries(fields).every(([name, check]) => check(value[name]));

/** Those of the ZHL-16C model. */
const COMPARTMENTS = 16;
const mode = oneOf("oc", "ccr");
const environment = oneOf("open-water", "cave");
const gas = shape({ id: text, name: text, oxygen: number, helium: number, role: text, switchDepthM: optional(number), cylinderId: optional(text), maximumPPO2: optional(number) });
const cylinder: Check = (value) => isObject(value) && cylinderIssues({ createdAt: "", updatedAt: "", ...value }).length === 0;
const diagnostic = shape({
  code: text, message: text, severity: oneOf("info", "warning", "error"), field: optional(text), runtimeSeconds: optional(number), depthM: optional(number), actual: optional(number), limit: optional(number),
  gasId: optional(text), cylinderId: optional(text), depthMentions: optional(list(shape({ valueM: number, rounding: oneOf("nearest", "up", "down") }))),
});
const tissues = shape({ modelId: text, modelVersion: text, compartments: both(list(shape({ nitrogenBar: amount, heliumBar: amount })), (value) => (value as readonly unknown[]).length === COMPARTMENTS) });
const segment = shape({
  id: text, kind: oneOf("descent", "bottom", "ascent", "stop", "gas-switch", "setpoint-switch", "penetration", "exit", "bailout"),
  startRuntimeSeconds: amount, durationSeconds: amount, startDepthM: amount, endDepthM: amount, gasId: text, gasName: text, setpointBar: optional(number), heldSetpointBar: optional(number),
  gf: number, ceilingDepthM: number, tissuesAfter: tissues,
});
const ledgerEntry = shape({
  gasId: text, gasName: text, cylinderId: optional(text), cylinderName: optional(text), cylinderWaterVolumeL: optional(number), startingPressureBar: optional(number), workingPressureBar: optional(number),
  startingVolumeL: optional(number), bottomUsedL: number, decoUsedL: number, totalUsedL: number, reserveL: optional(number), remainingVolumeL: optional(number), remainingPressureBar: optional(number), sufficient: flag,
  gasOnly: optional(flag), requiredVolumeL: optional(number), preBailoutDeductionL: optional(number),
  reserveCrossing: optional(shape({ runtimeSeconds: number, depthM: number, expectedPressureBar: number, requiredPressureBar: number })),
});
const planParts: Check = shape({
  id: text, mode, environment, segments: list(segment), stops: list(shape({ depthM: amount, durationSeconds: amount, gasId: text, gasName: text })), finalTissues: tissues,
  metadata: shape({ engineVersion: text, modelId: text, coefficientSet: text, coefficientHash: text, conventionId: text, conventionVersion: text, validationStatus: text, assumptionsHash: text }),
  summary: shape({ runtimeSeconds: amount, ttsSeconds: amount, decompressionSeconds: amount, maximumDepthM: amount, firstStopDepthM: optional(amount) }),
  gasLedger: list(ledgerEntry), diagnostics: list(diagnostic), safetyStatus: oneOf("calculated", "unsafe"), bailoutPlan: optional((value) => plan(value)),
});
// The summary names the depth that was planned, which a route need not reach.
const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-3;
/** The schedule runs from the surface back to it without a gap, and the stops and the summary say what it does. */
function agrees({ segments, stops, summary }: Pick<DivePlan, "segments" | "stops" | "summary">): boolean {
  let time = 0;
  let depth = 0;
  let deepest = 0;
  for (const segment of segments) {
    if (!near(segment.startRuntimeSeconds, time) || !near(segment.startDepthM, depth)) return false;
    time = segment.startRuntimeSeconds + segment.durationSeconds;
    depth = segment.endDepthM;
    deepest = Math.max(deepest, segment.startDepthM, segment.endDepthM);
  }
  const stopped = stops.reduce((sum, stop) => sum + stop.durationSeconds, 0);
  const held = segments.filter((segment) => segment.kind === "stop");
  return segments.length > 0 && near(depth, 0)
    && near(held.reduce((sum, segment) => sum + segment.durationSeconds, 0), stopped) && held.every((segment) => stops.some((stop) => near(stop.depthM, segment.endDepthM)))
    && near(summary.runtimeSeconds, time) && deepest <= summary.maximumDepthM + 1e-3 && near(summary.decompressionSeconds, stopped)
    && stops.every((stop) => segments.some((segment) => segment.gasId === stop.gasId && segment.gasName === stop.gasName && near(segment.endDepthM, stop.depthM)))
    && (stops.length === 0 ? true : near(summary.firstStopDepthM ?? -1, stops[0].depthM));
}
const plan: Check = both(planParts, (value) => agrees(value as DivePlan));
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
const leg = shape({
  id: text, startDepthM: amount, endDepthM: amount, durationSeconds: amount, distanceM: amount, propulsion: oneOf("fins", "scooter", "tow"), accessibleCylinderIds: list(text),
  stageAction: optional(oneOf("none", "drop", "recover")), stageCylinderId: optional(text),
});
const scenarioKind = oneOf("oc-lost-gas", "lost-buddy", "scooter-failure", "stage-failure", "ccr-loop-failure");
const caveInput = shape({
  mode, dive: diveInput, route: list(leg), reserve, turnPressureBar: optional(number), turnTimeSeconds: optional(number), maximumPenetrationDistanceM: optional(number), maximumPenetrationTimeSeconds: optional(number),
  scenarios: optional(list(shape({ kind: scenarioKind, targetLegId: optional(text), targetDistanceM: optional(number) }))),
});
const caveResult = shape({
  experimental: oneOf(true), base: plan, route: shape({ penetrationDistanceM: number, exitDistanceM: number, penetrationTimeSeconds: number, exitTimeSeconds: number, runtimeSeconds: number }),
  exitTimeline: list(leg), gasLedger: list(ledgerEntry), limitingResource: oneOf("turn-pressure", "penetration-distance", "penetration-time", "gas", "none"), reserveMarginL: number,
  limitingCylinderId: optional(text), turnPressureBar: optional(number), turnCylinderId: optional(text), minimumRequiredAtTurnPressureBar: optional(number), turnTimeSeconds: optional(number),
  maximumPermittedPenetrationDistanceM: optional(number), maximumPermittedPenetrationTimeSeconds: optional(number),
  scenarios: list(shape({ kind: scenarioKind, targetLegId: optional(text), plan: optional(plan), diagnostics: list(diagnostic), safe: flag })),
});

const PARTS: Readonly<Record<string, Check>> = {
  parentRevisionId: optional(text), normalizedInputSnapshot: diveInput, resolvedCylinderSnapshots: list(cylinder), resolvedGasSnapshots: list(gas), calculatedPlan: plan, warnings: list(diagnostic),
  caveInputSnapshot: optional(caveInput), caveResultSnapshot: optional(caveResult),
};

/** On the loop, the schedule names the setpoint before the diluent. */
const LOOP = /^CCR \d+\.\d+ \/ /;
/** Every gas a plan breathes is one of the dive it was calculated for, so none is there without its mix. */
function breathes(plan: DivePlan, input: DivePlanInput): boolean {
  const gases = input.mode === "oc" ? [input.bottomGas, ...(input.travelGas ? [input.travelGas] : []), ...input.decoGases] : [input.diluent, ...input.bailoutGases];
  const known = new Map(gases.map((one) => [one.id, one.name]));
  return [...plan.segments, ...plan.stops, ...plan.gasLedger].every((part) => known.get(part.gasId) === part.gasName.replace(LOOP, "")) && (plan.bailoutPlan === undefined || breathes(plan.bailoutPlan, input));
}

/** The parts of a saved plan that fail; an empty list means that all of it can be shown. */
export function savedPlanIssues(value: unknown): readonly string[] {
  if (!isObject(value) || !isSavedPlan(value)) return ["record"];
  const record: Record<string, unknown> = value;
  const missing = Object.entries(PARTS).flatMap(([name, check]) => check(record[name]) ? [] : [name]);
  if (missing.length > 0) return missing;
  const { normalizedInputSnapshot: input, calculatedPlan, caveInputSnapshot, caveResultSnapshot: result } = value;
  const cavePlans = result === undefined ? [] : [result.base, ...result.scenarios.flatMap((scenario) => scenario.plan ?? [])];
  return [
    ...(breathes(calculatedPlan, input) ? [] : ["calculatedPlan"]),
    ...(cavePlans.every((one) => breathes(one, caveInputSnapshot?.dive ?? input)) ? [] : ["caveResultSnapshot"]),
  ];
}
