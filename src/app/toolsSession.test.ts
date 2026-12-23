import { barAbsolute, barGauge, fraction, liters } from "../domain/units";
import { describe, expect, it } from "vitest";
import { createInitialToolsSessionState, partlyFrom, staleSource, updateToolsSession, withCurrentSource } from "./toolsSession";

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

  it("asks before it calculates with values that a cylinder does not have any more", () => {
    const tank = { id: "left", name: "Left", waterVolumeL: liters(12), workingPressureBar: barGauge(232), currentPressureBar: barGauge(100), gas: { id: "air", name: "Air", oxygen: fraction(0.21), helium: fraction(0), role: "bottom" as const }, maximumPPO2: barAbsolute(1.4), revision: 3, createdAt: "", updatedAt: "" };
    const same = { tankId: "left", oxygen: 0.21, startingPressureBar: 200 };
    const none = new Set<string>();
    // The pressure is nothing this tool uses.
    expect(staleSource("mod", same, [tank], none)).toBeUndefined();
    expect(staleSource("mod", { ...same, oxygen: 0.32 }, [tank], none)?.state).toBe("changed");
    expect(staleSource("mod", same, [], none)?.state).toBe("gone");
    expect(staleSource("mod", same, undefined, none)?.state).toBe("unknown");
    expect(staleSource("mod", same, [tank], new Set(["left"]))?.state).toBe("in-doubt");
    expect(staleSource("mod", { oxygen: 0.32 }, [tank], none)).toBeUndefined();
    expect(withCurrentSource("mod", { tankId: "left", oxygen: 0.32, depthM: 20 }, { id: "left", keys: ["oxygen"] }, tank)).toMatchObject({ tankId: "left", tankRevision: 3, oxygen: 0.21, depthM: 20 });
    // One value was typed over: the others still come from the cylinder.
    const partly = partlyFrom("gas-duration", "left", undefined, ["reservePressureBar"])!;
    const draft = { tankId: "", partly, cylinderWaterVolumeL: 12, workingPressureBar: 232, startingPressureBar: 200, reservePressureBar: 40 };
    expect(staleSource("gas-duration", draft, [tank], none)?.state).toBe("changed");
    const taken = withCurrentSource("gas-duration", draft, partly, tank);
    expect(taken).toMatchObject({ startingPressureBar: 100, reservePressureBar: 0, tankId: "" });
    expect(staleSource("gas-duration", taken, [tank], none)).toBeUndefined();
    expect(partlyFrom("mod", "left", undefined, ["oxygen"])).toBeUndefined();
    // A typed capacity goes with the working pressure it was typed for.
    const typed = partlyFrom("cylinder-gas", "left", undefined, ["cylinderWaterVolumeL"])!;
    expect(withCurrentSource("cylinder-gas", { tankId: "", partly: typed, cylinderWaterVolumeL: 11, workingPressureBar: 207, startingPressureBar: 124, reservePressureBar: 0 }, typed, tank))
      .toMatchObject({ cylinderWaterVolumeL: 12, workingPressureBar: 232, startingPressureBar: 100 });
  });
});
