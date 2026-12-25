import "./lib/tauri-bridge";
import "./lib/dev-preview-bridge";
import React, { Suspense } from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { PipApp } from "./pip/PipApp";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { endIntro } from "./intro";
import { initializeVisualActivity } from "./lib/visualActivity";
import "./lib/platform";
import { installTouchGuards } from "./lib/touchGuards";
import { installAndroidBack } from "./lib/androidBack";
import { installIosDiagnostics } from "./lib/ios-diagnostics";
import "./styles/tokens.css";
import "./index.css";
import "./styles/surfaces.css";
import "./styles/scrollbars.css";
import "./styles/animations.css";

installIosDiagnostics();
installAndroidBack();

const params = new URLSearchParams(window.location.search);
const isPreviewWorkbench = import.meta.env.DEV && params.get("preview") === "ios";
const isPipWindow = params.get("window") === "pip";

const DevicePreviewShell = isPreviewWorkbench
  ? React.lazy(() => import("./components/dev/DevicePreviewShell"))
  : null;

if (!isPreviewWorkbench) {
  const disposeVisualActivity = initializeVisualActivity();
  const disposeTouchGuards = installTouchGuards();
  import.meta.hot?.dispose(() => {
    disposeVisualActivity();
    disposeTouchGuards();
  });
  endIntro();
}

/**
 * One bundle, two windows: the main app shell, and — when this renderer was
 * loaded with ?window=pip — the compact native miniplayer. The PiP window
 * renders no app shell and boots no audio engine; it is a pure view onto the
 * main window's playback state (see src/pip/).
 */
ReactDOM.createRoot(document.getElementById("root")!).render(
  isPreviewWorkbench && DevicePreviewShell ? (
    <ErrorBoundary>
      <Suspense fallback={<div className="h-screen bg-[#09090b]" />}>
        <DevicePreviewShell />
      </Suspense>
    </ErrorBoundary>
  ) : isPipWindow ? (
    <ErrorBoundary>
      <PipApp />
    </ErrorBoundary>
  ) : (
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  )
);
