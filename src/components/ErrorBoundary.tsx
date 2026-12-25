import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[bytune] renderer crashed:", error, info.componentStack);
    window.bytune?.logClientError?.("ErrorBoundary", `${error.name}: ${error.message}`);
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="h-[100dvh] w-screen grid place-items-center bg-base text-ink">
          <div className="max-w-md text-center px-6 animate-pop-in">
            <div className="relative w-16 h-16 rounded-2xl surface-sheet grid place-items-center mx-auto mb-5 overflow-hidden">
              <div className="absolute inset-0 bg-status-warn/[0.08]" aria-hidden />
              <AlertTriangle className="w-7 h-7 text-status-warn relative" />
            </div>
            <h1 className="font-display text-lg font-bold tracking-tight text-ink-hi mb-2">Something went wrong</h1>
            <p className="text-sm text-ink-dim mb-1.5">
              ByTune hit an unexpected error. Your library is safe — reloading usually fixes it.
            </p>
            <details className="text-left mt-4">
              <summary className="text-xs text-ink-faint cursor-pointer hover:text-ink-dim transition-colors select-none">
                Technical details
              </summary>
              <p className="text-xs text-ink-ghost mt-2 break-words bg-ink-hi/[0.06] rounded-lg p-3 border border-[var(--border-subtle)]">
                {this.state.error.message}
              </p>
            </details>
            <button
              onClick={() => window.location.reload()}
              className="mt-6 h-10 px-5 rounded-full bg-primary text-on-primary text-sm font-semibold hover:brightness-110 transition-all active:scale-[0.98]"
            >
              Reload ByTune
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
