import "./theme/fonts.css";
import "./theme/tokens.css";
import "./styles.css";
import "./designTokens.css";
import "./motion.css";
import "./theme/nightCircuit.css";
import "./theme/dusk.css";
import "./theme/glass.css";
import "./phone.css";
import React from "react";
import ReactDOM from "react-dom/client";
import { Shell } from "./Shell";
import { ErrorBoundary } from "./ErrorBoundary";
import { bootstrapSession, detectEnvironment, isSignedOut } from "./transport";
import { SignedOutPrompt, SignIn } from "./SignIn";
import { initTabTitle } from "./buildTag";
import { initializeTheme } from "./theme/theme";
import { installExternalLinkGuard, installZoomChrome } from "./bootChrome";
import { primeCodexModels } from "./models/codexModelsClient";
import { primeFleetInventory } from "./models/fleetInventoryClient";
import { registerServiceWorker } from "./serviceWorker";
import { installDingUnlock } from "./sound/ding";
import { startDeviceNotifications } from "./notifications/deviceNotifications";
import { listenForOpenRequests, takeOpenRequestFromAddress } from "./notifications/openTask";

initializeTheme();
initTabTitle("Meridian");
installExternalLinkGuard({ document, origin: window.location.origin });
installZoomChrome(detectEnvironment());
registerServiceWorker();
installDingUnlock();
listenForOpenRequests();
takeOpenRequestFromAddress();

await bootstrapSession();
const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
if (isSignedOut()) await new Promise<void>((signedIn) => root.render(<SignIn onSignedIn={signedIn} />));
// The live Codex model list; never rejects, and the static registry applies until it lands.
void primeCodexModels();
void primeFleetInventory();

root.render(
  <React.StrictMode>
    <ErrorBoundary
      fallback={
        <div className="meridian-crash-fallback" role="alert">
          <strong>Meridian crashed</strong>
          <span> — reload this window; your running work is preserved by the Meridian services.</span>
        </div>
      }
    >
      <Shell />
      <SignedOutPrompt />
    </ErrorBoundary>
  </React.StrictMode>,
);
// After the page is drawn: nothing on it waits for this.
startDeviceNotifications();
