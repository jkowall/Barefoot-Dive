import type { ReactNode } from "react";
import { Icon, type IconProps } from "barefoot-design";

/* Planner's own places, which the shared set has no icon for, drawn on a 20 unit grid in its frame. */
function PlannerIcon({ children, ...props }: IconProps & { readonly children: ReactNode }) {
  return <Icon strokeWidth="1.5" viewBox="0 0 20 20" {...props}>{children}</Icon>;
}

/** Stepped decompression profile: descent, bottom, staged ascent. */
export function PlanIcon(props: IconProps) {
  return <PlannerIcon {...props}><path d="M2.5 4.5 5 15h4l1-4h2l1-4h2l2.5-2.5" /><path d="M2.5 4.5h15" strokeOpacity=".5" /></PlannerIcon>;
}

/** Overhead environment: a cave arch with a guideline beneath it. */
export function CaveIcon(props: IconProps) {
  return <PlannerIcon {...props}><path d="M3 16V9a7 7 0 0 1 14 0v7" /><path d="M6.5 16v-5a3.5 3.5 0 0 1 7 0v5" /><path d="M2.5 16.5h15" strokeOpacity=".5" /></PlannerIcon>;
}

/** Calculator tools: a wrench. */
export function ToolsIcon(props: IconProps) {
  return <PlannerIcon {...props}><path d="M12.6 3.2a4 4 0 0 0-4.9 5L3 12.9a1.6 1.6 0 0 0 2.2 2.3l4.7-4.7a4 4 0 0 0 5-4.9l-2.2 2.2-2.1-.6-.6-2.1 2.6-2.1Z" /></PlannerIcon>;
}

/** Saved plans: stacked snapshots. */
export function PlansIcon(props: IconProps) {
  return <PlannerIcon {...props}><rect height="11" rx="1.5" width="11" x="3" y="6" /><path d="M6.5 3.5h9a1.5 1.5 0 0 1 1.5 1.5v9" strokeOpacity=".6" /><path d="M6 10h5M6 13h3" /></PlannerIcon>;
}

/** More actions: three dots. */
export function MoreIcon(props: IconProps) {
  return <PlannerIcon {...props}><g fill="currentColor" stroke="none"><circle cx="4.5" cy="10" r="1.5" /><circle cx="10" cy="10" r="1.5" /><circle cx="15.5" cy="10" r="1.5" /></g></PlannerIcon>;
}
