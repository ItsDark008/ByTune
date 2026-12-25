package com.bytune.music

import android.graphics.Color
import android.os.Bundle
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  /** What the system's bars and the camera cover, in CSS pixels: top, right, bottom, left. */
  @Volatile private var insets = "[0,0,0,0]"

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))
    super.onCreate(savedInstanceState)
  }

  /** The page keeps clear of the bars itself: older web views don't fill in env(safe-area-inset-*). */
  override fun onWebViewCreate(webView: WebView) {
    webView.setBackgroundColor(getColor(R.color.app_background))
    webView.addJavascriptInterface(InsetsForPage(), "ByTuneInsets")
    ViewCompat.setOnApplyWindowInsetsListener(webView) { view, all ->
      val px = all.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      val density = resources.displayMetrics.density
      insets = listOf(px.top, px.right, px.bottom, px.left).joinToString(",", "[", "]") { (it / density).toString() }
      webView.evaluateJavascript("window.dispatchEvent(new Event('bytune-insets'))", null)
      clearKeyboard(webView, all.getInsets(WindowInsetsCompat.Type.ime()).bottom)
      ViewCompat.onApplyWindowInsets(view, all)
    }
  }

  /**
   * The keyboard lies over the page: slides the page up when it covers the field being typed in.
   * shortcut: only as the keyboard opens, do it on focus too once a form has fields to step through.
   */
  private fun clearKeyboard(webView: WebView, keyboard: Int) {
    if (keyboard == 0) {
      webView.translationY = 0f
      return
    }
    val density = resources.displayMetrics.density
    webView.evaluateJavascript("document.activeElement?.getBoundingClientRect().bottom ?? 0") { bottom ->
      val covered = ((bottom.toFloatOrNull() ?: 0f) + 12) * density - (webView.height - keyboard)
      webView.translationY = -covered.coerceIn(0f, keyboard.toFloat())
    }
  }

  inner class InsetsForPage {
    @JavascriptInterface fun get(): String = insets
  }
}
