import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerPwa } from "./platform/pwa";
import { applyDisplayTheme, readDisplayTheme } from "./platform/displayTheme";
import "barefoot-design/styles.css";
import "./index.css";

applyDisplayTheme(readDisplayTheme());

createRoot(document.getElementById("root")!).render(
  <StrictMode><App /></StrictMode>
);

registerPwa();
