/**
 * Checks a saved plan from another device in full. A plan this app saved itself is read with the
 * lighter check in schema.ts. One that arrives must have every part the app shows, or opening it
 * could show a schedule with a part missing. The parts must agree with each other too: a schedule
 * with a gap, or stops that are not in it, would look like any other.
 */
import { isFiniteNumber, isObject } from "./codec";
import { cylinderIssues, isSavedPlan } from "./schema";
import type { CavePlanInput, CavePlanResult } from "../cave";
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
/** The stops of a schedule, as the engine lists them: what follows at one depth on one gas is one stop. */
function stopsOf(segments: DivePlan["segments"]): DivePlan["stops"] {
  const stops: { depthM: number; durationSeconds: number; gasId: string; gasName: string }[] = [];
  for (const { kind, endDepthM, durationSeconds, gasId, gasName } of segments) {
    if (kind !== "stop") continue;
    const last = stops.at(-1);
    if (last !== undefined && last.depthM === endDepthM && last.gasId === gasId) last.durationSeconds += durationSeconds;
    else stops.push({ depthM: endDepthM, durationSeconds, gasId, gasName });
  }
  return stops as unknown as DivePlan["stops"];
}
/** The schedule runs from the surface back to it without a gap, and the stops, the summary, and the gas say what it does. */
function agrees({ segments, stops, summary, gasLedger }: Pick<DivePlan, "segments" | "stops" | "summary" | "gasLedger">): boolean {
  let time = 0;
  let depth = 0;
  let deepest = 0;
  for (const segment of segments) {
    if (!near(segment.startRuntimeSeconds, time) || !near(segment.startDepthM, depth)) return false;
    time = segment.startRuntimeSeconds + segment.durationSeconds;
    depth = segment.endDepthM;
    deepest = Math.max(deepest, segment.startDepthM, segment.endDepthM);
  }
  const made = stopsOf(segments);
  const stopped = stops.reduce((sum, stop) => sum + stop.durationSeconds, 0);
  const ascends = summary.runtimeSeconds - summary.ttsSeconds;
  // The time to surface counts from the end of the bottom time, or of the way out of a cave. On a
  // bailout in a cave the schedule does not tell where that is.
  const inCave = segments.some((segment) => segment.kind === "penetration");
  const last = inCave && segments.some((segment) => segment.kind === "bailout") ? undefined : segments.filter((segment) => segment.kind === "bottom" || segment.kind === "penetration" || segment.kind === "exit").at(-1);
  // On a bailout, what is breathed from the first moment off the loop.
  const open = segments.slice(Math.max(0, segments.findIndex((segment) => segment.kind === "bailout"))).filter((segment) => segment.setpointBar === undefined && segment.durationSeconds > 0);
  return segments.length > 0 && near(depth, 0)
    && made.length === stops.length && made.every((stop, index) => near(stop.depthM, stops[index].depthM) && near(stop.durationSeconds, stops[index].durationSeconds) && stop.gasId === stops[index].gasId && stop.gasName === stops[index].gasName)
    && near(summary.runtimeSeconds, time) && deepest <= summary.maximumDepthM + 1e-3 && near(summary.decompressionSeconds, stopped)
    && (stops.length === 0 || near(summary.firstStopDepthM ?? -1, stops[0].depthM))
    // The ascent begins where a part of the schedule does, and every stop comes after that.
    && (last === undefined ? near(ascends, time) || segments.some((segment) => near(segment.startRuntimeSeconds, ascends)) : near(ascends, last.startRuntimeSeconds + last.durationSeconds)) && segments.every((segment) => segment.kind !== "stop" || segment.startRuntimeSeconds > ascends - 1e-3)
    && open.every((segment) => gasLedger.some((entry) => entry.gasId === segment.gasId));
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
/** What a cylinder in the ledger holds is what the dive was planned with. */
const isOfDive = (ledger: DivePlan["gasLedger"], input: DivePlanInput): boolean => ledger.every(({ cylinderId, cylinderWaterVolumeL, startingPressureBar }) => {
  if (cylinderId === undefined) return true;
  const cylinder = input.cylinders.find((one) => one.id === cylinderId);
  return cylinder !== undefined && (cylinderWaterVolumeL === undefined || near(cylinderWaterVolumeL, cylinder.waterVolumeL)) && (startingPressureBar === undefined || startingPressureBar <= cylinder.currentPressureBar + 1e-3);
});
/** Every gas a plan breathes is one of the dive it was calculated for, so none is there without its mix. */
function breathes(plan: DivePlan, input: DivePlanInput): boolean {
  const gases = input.mode === "oc" ? [input.bottomGas, ...(input.travelGas ? [input.travelGas] : []), ...input.decoGases] : [input.diluent, ...input.bailoutGases];
  const known = new Map(gases.map((one) => [one.id, one.name]));
  const isKnown = ({ gasId, gasName }: { readonly gasId: string; readonly gasName: string }, onLoop: boolean): boolean => {
    const name = known.get(gasId);
    return name !== undefined && (gasName === name || (onLoop && gasName.replace(LOOP, "") === name));
  };
  return plan.segments.every((part) => isKnown(part, input.mode === "ccr" && part.setpointBar !== undefined))
    && plan.stops.every((part) => isKnown(part, input.mode === "ccr")) && plan.gasLedger.every((part) => isKnown(part, false))
    && isOfDive(plan.gasLedger, input)
    && (plan.bailoutPlan === undefined || breathes(plan.bailoutPlan, input));
}

/** How long the way in took, without the descent to where the route begins. */
const timeIn = ({ segments }: DivePlan): number => segments.reduce((sum, segment) => segment.kind === "penetration" ? sum + segment.durationSeconds : sum, 0);
/**
 * After the loop fails, the time to surface counts from the end of the way out: one second to go
 * off the loop, and the way in once more. A change of gas on the way is not in those. A leg on
 * which the setpoint changes is in parts, each rounded to a second.
 */
function surfacesFromExit(plan: DivePlan): boolean {
  const from = plan.segments.map((segment) => segment.kind).lastIndexOf("penetration") + 1;
  const parts = plan.segments.filter((segment) => segment.kind === "penetration").length;
  const way = 1 + timeIn(plan);
  let time = 0;
  return plan.segments.slice(from).some((segment) => {
    if (segment.kind === "gas-switch") return false;
    time += segment.durationSeconds;
    return Math.abs(time - way) < parts && near(plan.summary.runtimeSeconds - plan.summary.ttsSeconds, segment.startRuntimeSeconds + segment.durationSeconds);
  });
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/**
 * The gas a CCR cave plan needs is that of a loop that fails at the end of the way in. Where that
 * uses no cylinder whose gas is known, there is none to show, and it is that of the dive itself.
 */
function bailsOut(dive: DivePlanInput, result: CavePlanResult): boolean {
  if (dive.mode !== "ccr") return true;
  const failures = result.scenarios.flatMap((scenario) => scenario.kind === "ccr-loop-failure" && scenario.plan !== undefined ? [scenario.plan] : []);
  if (!failures.every(surfacesFromExit)) return false;
  // The times are whole seconds, so one that fails just before the end is told by its depth.
  const wayIn = ({ segments }: DivePlan) => segments.filter((segment) => segment.kind === "penetration").map(({ durationSeconds, startDepthM, endDepthM }) => [durationSeconds, startDepthM, endDepthM]);
  const atEnd = failures.find((plan) => same(wayIn(plan), wayIn(result.base)));
  if (atEnd === undefined) return result.gasLedger.length > 0 || result.base.gasLedger.length === 0;
  const isKnown = atEnd.gasLedger.some((entry) => entry.cylinderId !== undefined && entry.startingVolumeL !== undefined && entry.reserveL !== undefined && entry.totalUsedL > 0)
    && !atEnd.diagnostics.some((item) => item.severity === "warning" && (item.code === "CYLINDER_UNASSIGNED" || item.code === "CYLINDER_ASSIGNMENT_AMBIGUOUS"));
  return same(result.gasLedger, isKnown ? atEnd.gasLedger : result.base.gasLedger);
}

const TURNED = { none: "none", drop: "recover", recover: "drop" } as const;
/** The way out is the way in, turned round, and the totals are those of the legs. */
function routeAgrees({ dive, mode: kind, route }: CavePlanInput, result: CavePlanResult): boolean {
  const total = (of: (leg: CavePlanInput["route"][number]) => number): number => route.reduce((sum, leg) => sum + of(leg), 0);
  const back = [...route].reverse();
  return route.length > 0 && kind === dive.mode && result.exitTimeline.length === back.length
    && result.exitTimeline.every((leg, index) => near(leg.startDepthM, back[index].endDepthM) && near(leg.endDepthM, back[index].startDepthM) && near(leg.distanceM, back[index].distanceM) && near(leg.durationSeconds, back[index].durationSeconds)
      && leg.propulsion === back[index].propulsion && leg.stageCylinderId === back[index].stageCylinderId && (leg.stageAction ?? "none") === TURNED[back[index].stageAction ?? "none"]
      && JSON.stringify(leg.accessibleCylinderIds) === JSON.stringify(back[index].accessibleCylinderIds))
    && route.every((leg) => leg.accessibleCylinderIds.every((id) => dive.cylinders.some((cylinder) => cylinder.id === id)))
    && (kind === "ccr" || result.base.gasLedger.every((entry) => result.gasLedger.some((other) => other.gasId === entry.gasId && other.cylinderId === entry.cylinderId)))
    && near(result.route.penetrationDistanceM, total((leg) => leg.distanceM)) && near(result.route.exitDistanceM, total((leg) => leg.distanceM))
    && near(result.route.penetrationTimeSeconds, total((leg) => leg.durationSeconds)) && near(result.route.exitTimeSeconds, total((leg) => leg.durationSeconds))
    && near(result.route.runtimeSeconds, result.base.summary.runtimeSeconds);
}

/** The parts of a saved plan that fail; an empty list means that all of it can be shown. */
export function savedPlanIssues(value: unknown): readonly string[] {
  if (!isObject(value) || !isSavedPlan(value)) return ["record"];
  const record: Record<string, unknown> = value;
  const missing = Object.entries(PARTS).flatMap(([name, check]) => check(record[name]) ? [] : [name]);
  if (missing.length > 0) return missing;
  const { normalizedInputSnapshot: input, calculatedPlan, caveInputSnapshot, caveResultSnapshot: result } = value;
  const dive = caveInputSnapshot?.dive ?? input;
  const cavePlans = result === undefined ? [] : [result.base, { ...result.base, gasLedger: result.gasLedger }, ...result.scenarios.flatMap((scenario) => scenario.plan ?? [])];
  return [
    ...(breathes(calculatedPlan, input) ? [] : ["calculatedPlan"]),
    ...((caveInputSnapshot === undefined) === (result === undefined) && (caveInputSnapshot === undefined || result === undefined || routeAgrees(caveInputSnapshot, result)) ? [] : ["caveInputSnapshot"]),
    ...(cavePlans.every((one) => breathes(one, dive)) && (result === undefined || bailsOut(dive, result)) ? [] : ["caveResultSnapshot"]),
  ];
}
