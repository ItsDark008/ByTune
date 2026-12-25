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
      ViewCompat.onApplyWindowInsets(view, all)
    }
  }

  inner class InsetsForPage {
    @JavascriptInterface fun get(): String = insets
  }
}
