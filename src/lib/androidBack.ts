/**
 * Android's back button and back gesture: closes what is on top, then steps back through the pages, and
 * on the first page puts ByTune in the background (closing it would stop the music).
 */
import { onBackButtonPress } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { hasBlockingOverlay, useUI } from "../stores/ui";
import { resolveBackAction } from "./edgeSwipeBack";
import { isAndroid } from "./platform";

function onBack(): void {
  const ui = useUI.getState();
  switch (
    resolveBackAction({
      // Popovers and the side drawer keep their own state and mark themselves in the page.
      overlay: hasBlockingOverlay(ui) || document.querySelector("[data-closes-on-back]") !== null,
      nowPlayingOpen: ui.nowPlayingOpen,
      lyricsCenter: ui.lyricsCenter,
      navPastLength: ui.navPast.length,
    })
  ) {
    case "overlay":
      // Every overlay already knows how to fold itself, submenus included, on Escape.
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true })
      );
      break;
    case "now-playing":
      ui.toggleNowPlaying();
      break;
    case "lyrics":
      ui.toggleLyrics();
      break;
    case "page":
      ui.goBack();
      break;
    case "background":
      void invoke("plugin:bytune-files|move_to_background").catch(() => undefined);
      break;
  }
}

export function installAndroidBack(): void {
  if (!isAndroid || !("__TAURI_INTERNALS__" in window)) return;
  void onBackButtonPress(onBack).catch((err) => console.warn("[bytune] back button:", err));
}
