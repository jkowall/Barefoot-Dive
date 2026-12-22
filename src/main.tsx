import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { openLibrary } from "./storage/library";
import { registerPwa } from "./platform/pwa";
import { applyDisplayTheme, readDisplayTheme } from "./platform/displayTheme";
import "barefoot-design/styles.css";
import "./index.css";

applyDisplayTheme(readDisplayTheme());

const root = createRoot(document.getElementById("root")!);
// The records are read before the first screen, so that no screen shows an empty Tank Bank for a moment.
openLibrary().then(
  (library) => root.render(<StrictMode><App library={library} /></StrictMode>),
  (error: unknown) => {
    console.error("The stored records did not open.", error);
    root.render(<StrictMode><App libraryError={`Saved cylinders, plans, and unit settings could not be opened. They were not changed. Reload this page to try again. ${error instanceof Error ? error.message : ""}`.trim()} /></StrictMode>);
  },
);

registerPwa();
