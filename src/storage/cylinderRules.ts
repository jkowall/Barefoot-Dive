/**
 * What Tank Bank's editor asks of a cylinder (`validateTankBankDraft`), on the values as they are
 * stored. One from another device has to pass before any screen offers it.
 */
import { calculateMOD } from "../calculations";
import { DEFAULT_ENVIRONMENT } from "../domain/defaults";
import type { Cylinder } from "../domain/types";

/** Percentages and display units are converted on the way in, which can leave a hair. */
const HAIR = 1e-9;

export function cylinderFaults(cylinder: Pick<Cylinder, "waterVolumeL" | "workingPressureBar" | "currentPressureBar" | "minimumPressureBar" | "maximumPPO2" | "gas">): readonly string[] {
  const { waterVolumeL, workingPressureBar, currentPressureBar, minimumPressureBar = 0, maximumPPO2, gas } = cylinder;
  const { oxygen, helium, switchDepthM } = gas;
  const faults = [
    ...(waterVolumeL > 0 ? [] : ["waterVolumeL"]),
    ...(workingPressureBar > 0 ? [] : ["workingPressureBar"]),
    ...(currentPressureBar >= 0 && currentPressureBar <= workingPressureBar + HAIR ? [] : ["currentPressureBar"]),
    ...(minimumPressureBar >= 0 && minimumPressureBar <= currentPressureBar + HAIR ? [] : ["minimumPressureBar"]),
    ...(oxygen > 0 && helium >= 0 && oxygen + helium <= 1 + HAIR ? [] : ["gas"]),
    ...(maximumPPO2 > 0 ? [] : ["maximumPPO2"]),
  ];
  // Whatever its role says: any cylinder can be chosen for a deco or bailout gas, which then takes this depth.
  if (faults.length > 0 || switchDepthM === undefined) return faults;
  const mod = calculateMOD({ oxygen, maximumPPO2, ...DEFAULT_ENVIRONMENT });
  return switchDepthM >= 0 && mod.ok && switchDepthM <= mod.value.depthM + HAIR ? [] : ["switchDepthM"];
}
