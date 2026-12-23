import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { openLibrary, RecordsLost } from "./storage/library";
import { registerPwa } from "./platform/pwa";
import { applyDisplayTheme, readDisplayTheme } from "./platform/displayTheme";
import "barefoot-design/styles.css";
import "./index.css";

applyDisplayTheme(readDisplayTheme());

const root = createRoot(document.getElementById("root")!);
// The records are read before the first screen, so that no screen shows an empty Tank Bank for a moment.
function start(restore: boolean): void {
  openLibrary({ restore }).then(
    (library) => root.render(<StrictMode><App key="open" library={library} /></StrictMode>),
    (error: unknown) => {
      console.error("The stored records did not open.", error);
      const lost = error instanceof RecordsLost;
      const message = lost
        ? `This browser no longer has your latest saved cylinders, plans, and unit settings, or cannot tell whether it has them. An old copy ${error.movedAt === "" ? "from before an update" : `from ${new Date(error.movedAt).toLocaleString()}`} is left. What was saved, changed, or deleted since then may not be in it, so check every pressure and gas before you use it.`
        : `Saved cylinders, plans, and unit settings could not be opened. ${restore ? "The old copy may be in use already, so check every pressure and gas once they open." : "They were not changed."} Reload this page to try again. ${error instanceof Error ? error.message : ""}`.trim();
      root.render(<StrictMode><App key="closed" libraryError={message} {...(lost ? { onRestore: () => start(true) } : {})} /></StrictMode>);
    },
  );
}
start(false);

registerPwa();
