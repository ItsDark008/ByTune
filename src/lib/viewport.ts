/**
 * Responsive viewport classification for ByTune's adaptive shell:
 *   - `compact`  (< 700px): iPhone Portrait, iPad Slide Over (320px), Split View 1/3
 *   - `medium`   (700..expandedMin-1): iPad Portrait, iPad Mini, Split View 1/2, iPhone Landscape
 *   - `expanded` (>= expandedMin): Desktop Windows (>= 1000px), iPad Landscape (>= 1080px)
 */
import { useEffect, useState } from "react";
import { isDesktop, isIOS } from "./platform";

export type ViewportClass = "compact" | "medium" | "expanded";

export interface ViewportInfo {
  width: number;
  height: number;
  viewportClass: ViewportClass;
  orientation: "portrait" | "landscape";
  isCompact: boolean;
  isMedium: boolean;
  isExpanded: boolean;
  isCompactLandscape: boolean;
}

export const COMPACT_MAX_WIDTH = 699;
export const PHONE_SHORT_EDGE_MAX = 500;
export const DESKTOP_EXPANDED_MIN_WIDTH = 1000;
export const TABLET_EXPANDED_MIN_WIDTH = 1080;

export function classifyViewport(
  width: number,
  height: number,
  desktop = true,
  phone = false
): ViewportInfo {
  const w = Number.isFinite(width) && width > 0 ? Math.round(width) : 1280;
  const h = Number.isFinite(height) && height > 0 ? Math.round(height) : 820;
  const expandedMin = desktop ? DESKTOP_EXPANDED_MIN_WIDTH : TABLET_EXPANDED_MIN_WIDTH;
  const shortEdge = Math.min(w, h);
  const isPhoneLayout = !desktop && (phone || shortEdge <= PHONE_SHORT_EDGE_MAX);
  const viewportClass: ViewportClass =
    isPhoneLayout || w <= COMPACT_MAX_WIDTH ? "compact" : w < expandedMin ? "medium" : "expanded";
  const orientation: "portrait" | "landscape" = w > h ? "landscape" : "portrait";
  const isCompactLandscape = viewportClass === "compact" && orientation === "landscape";

  return {
    width: w,
    height: h,
    viewportClass,
    orientation,
    isCompact: viewportClass === "compact",
    isMedium: viewportClass === "medium",
    isExpanded: viewportClass === "expanded",
    isCompactLandscape,
  };
}

function readViewportInfo(): ViewportInfo {
  if (typeof window === "undefined") return classifyViewport(1280, 820, true, false);
  return classifyViewport(window.innerWidth, window.innerHeight, isDesktop, isIOS);
}

function syncDocumentViewportClass(info: ViewportInfo): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.toggle("vp-compact", info.viewportClass === "compact");
  root.classList.toggle("vp-medium", info.viewportClass === "medium");
  root.classList.toggle("vp-expanded", info.viewportClass === "expanded");
  root.classList.toggle("vp-landscape", info.orientation === "landscape");
}

export function useViewport(): ViewportInfo {
  const [info, setInfo] = useState<ViewportInfo>(() => {
    const initial = readViewportInfo();
    syncDocumentViewportClass(initial);
    return initial;
  });

  useEffect(() => {
    const update = (): void => {
      const next = readViewportInfo();
      syncDocumentViewportClass(next);
      setInfo((prev) =>
        prev.width === next.width &&
        prev.height === next.height &&
        prev.viewportClass === next.viewportClass &&
        prev.orientation === next.orientation
          ? prev
          : next
      );
    };

    update();
    window.addEventListener("resize", update);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("resize", update);
      vv?.removeEventListener("resize", update);
    };
  }, []);

  return info;
}
