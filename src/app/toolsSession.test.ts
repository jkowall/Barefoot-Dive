import { barAbsolute, barGauge, fraction, liters } from "../domain/units";
import { describe, expect, it } from "vitest";
import { createInitialToolsSessionState, partlyFrom, updateToolsSession, withCurrentTanks } from "./toolsSession";

describe("Tools session", () => {
  it("starts ephemeral in the library without local persistence", () => {
    const state = createInitialToolsSessionState();
    expect(state.view).toBe("library");
    expect(state.drafts).toEqual({});
    expect(state.results).toEqual({});
  });

  it("retains drafts and the last tool through controlled updates", () => {
    const state = createInitialToolsSessionState();
    const next = updateToolsSession(state, { view: "tool", activeTool: "end", lastTool: "end", drafts: { end: { depthM: 40 } } });
    expect(next.drafts.end).toEqual({ depthM: 40 });
    expect(next.lastTool).toBe("end");
  });

  it("takes a cylinder again only in the tools that took it", () => {
    const tank = { id: "left", name: "Left", waterVolumeL: liters(12), workingPressureBar: barGauge(232), currentPressureBar: barGauge(100), gas: { id: "air", name: "Air", oxygen: fraction(0.21), helium: fraction(0), role: "bottom" as const }, maximumPPO2: barAbsolute(1.4), revision: 3, createdAt: "", updatedAt: "" };
    const state = { ...createInitialToolsSessionState(), drafts: { mod: { tankId: "left", oxygen: 0.32, depthM: 20 }, end: { tankId: "", oxygen: 0.32 } } };
    const next = withCurrentTanks(state, new Set(["left"]), [tank]);
    expect(next.drafts.mod).toMatchObject({ tankId: "left", tankRevision: 3, oxygen: 0.21, startingPressureBar: 100, depthM: 20 });
    expect(next.drafts.end).toEqual(state.drafts.end);
    // One value was typed over: the others still come from the cylinder.
    const partly = partlyFrom("gas-duration", "left", undefined, ["reservePressureBar"]);
    const typed = withCurrentTanks({ ...state, drafts: { "gas-duration": { tankId: "", partly, startingPressureBar: 200, reservePressureBar: 40 } } }, new Set(["left"]), [tank]);
    expect(typed.drafts["gas-duration"]).toMatchObject({ startingPressureBar: 100, reservePressureBar: 40, tankId: "" });
    expect(partlyFrom("mod", "left", undefined, ["oxygen"])).toBeUndefined();
    expect(withCurrentTanks(state, new Set(["right"]), [tank])).toEqual(state);
  });
});
