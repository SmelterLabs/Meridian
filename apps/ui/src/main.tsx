import "./theme/fonts.css";
import "./theme/tokens.css";
import "./styles.css";
import "./designTokens.css";
import "./motion.css";
import "./theme/nightCircuit.css";
import "./theme/dusk.css";
import "./theme/glass.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { Shell } from "./Shell";
import { ErrorBoundary } from "./ErrorBoundary";
import { bootstrapDaemonToken, detectEnvironment } from "./transport";
import { initTabTitle } from "./buildTag";
import { initializeTheme } from "./theme/theme";
import { installExternalLinkGuard, installZoomChrome } from "./bootChrome";
import { migrateMeridianStorage } from "./storageMigration";
import { primeCodexModels } from "./models/codexModelsClient";
import { primeFleetInventory } from "./models/fleetInventoryClient";
import { registerServiceWorker } from "./serviceWorker";
import { installDingUnlock } from "./sound/ding";

try { migrateMeridianStorage(window.localStorage); } catch { /* Storage can be disabled. */ }
initializeTheme();
initTabTitle("Meridian");
installExternalLinkGuard({ document, origin: window.location.origin });
installZoomChrome(detectEnvironment());
registerServiceWorker();
installDingUnlock();

await bootstrapDaemonToken();
// The live Codex model list; never rejects, and the static registry applies until it lands.
void primeCodexModels();
void primeFleetInventory();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary
      fallback={
        <div className="atlas-crash-fallback" role="alert">
          <strong>Meridian crashed</strong>
          <span> — reload this window; your running work is preserved by the Meridian services.</span>
        </div>
      }
    >
      <Shell />
    </ErrorBoundary>
  </React.StrictMode>,
);
