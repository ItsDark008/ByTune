/** Typed access to the preload bridge, with a friendly error in plain-browser dev. */
import type { RitmoApi } from "../shared/api";

declare global {
  interface Window {
    ritmo?: RitmoApi;
  }
}

export function hasBridge(): boolean {
  return typeof window !== "undefined" && !!window.ritmo;
}

export function requireBridge(): RitmoApi {
  if (typeof window === "undefined" || !window.ritmo) {
    throw new Error("Not running inside the Ritmo desktop shell.");
  }
  return window.ritmo;
}
