import type { FamilyApp } from "barefoot-design";
import blenderBadge from "./badges/blender.webp";
import choptimaBadge from "./badges/choptima.webp";
import plannerBadge from "./badges/planner.webp";

/** The Barefoot apps for the app switcher, this one first. The others are plain links: this app sends them nothing. */
export const BAREFOOT_APPS: readonly FamilyApp[] = [
  { name: "Barefoot Planner", short: "Planner", does: "Dive planning", badge: plannerBadge },
  { name: "Barefoot Choptima", short: "Choptima", does: "Rebreather checklist", badge: choptimaBadge, href: "https://choptima.barefootdive.app/" },
  { name: "Barefoot Blender", short: "Blender", does: "Gas blending", badge: blenderBadge, href: "https://trimix-blender.com/" },
];
