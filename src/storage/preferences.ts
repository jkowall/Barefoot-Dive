/** The unit choices. They change how numbers are shown, never what is calculated. */
export type UnitPreferences = {
  readonly depth: "imperial" | "metric";
  readonly pressure: "psi" | "bar";
  readonly cylinderCapacity: "imperial" | "metric";
};
