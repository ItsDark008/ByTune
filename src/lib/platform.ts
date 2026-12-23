/**
 * Platform surface for the renderer (Windows-only).
 */
export const platform = "win32";

export const isWindows = true;

if (typeof document !== "undefined") {
  document.documentElement.classList.add("platform-windows");
}
