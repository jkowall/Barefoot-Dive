/** The two themes of the shared design: Dark, and the high-contrast light theme it calls Sunlight. */
export type DisplayTheme = "dark" | "light-hc";

const THEME_KEY = "barefoot-dive:theme";

export function readDisplayTheme(): DisplayTheme {
  try {
    return localStorage.getItem(THEME_KEY) === "light-hc" ? "light-hc" : "dark";
  } catch {
    return "dark";
  }
}

/** Throws when local storage refuses the write; the theme still applies for this session. */
export function storeDisplayTheme(theme: DisplayTheme): void {
  localStorage.setItem(THEME_KEY, theme);
}

/** Sets the theme on the root element, and the browser's own bar to the color of the app's top bar. */
export function applyDisplayTheme(theme: DisplayTheme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  const color = getComputedStyle(root).getPropertyValue("--bf-surface-1").trim();
  if (color) document.querySelector('meta[name="theme-color"]')?.setAttribute("content", color);
}
