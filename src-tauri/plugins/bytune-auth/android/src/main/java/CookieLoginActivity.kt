package com.bytune.auth

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.MenuItem
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.addCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

/** The site's own sign-in page; closes itself as soon as the site leaves its session cookie. */
class CookieLoginActivity : AppCompatActivity() {
  private lateinit var root: FrameLayout
  private val main = Handler(Looper.getMainLooper())

  private val lookForCookie = object : Runnable {
    override fun run() {
      val name = intent.getStringExtra(COOKIE_NAME)
      val value = CookieManager.getInstance().getCookie(intent.getStringExtra(COOKIE_URL)).orEmpty()
        .split(";")
        .map { it.trim() }
        .firstOrNull { it.startsWith("$name=") }
        ?.substringAfter("=")
      if (value.isNullOrEmpty()) {
        main.postDelayed(this, 500)
      } else {
        setResult(Activity.RESULT_OK, Intent().putExtra(VALUE, value))
        finish()
      }
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    title = intent.getStringExtra(TITLE)
    supportActionBar?.setDisplayHomeAsUpEnabled(true)
    root = FrameLayout(this)
    setContentView(root)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
      view.setPadding(bars.left, 0, bars.right, bars.bottom)
      insets
    }
    onBackPressedDispatcher.addCallback(this) {
      val top = root.getChildAt(root.childCount - 1) as WebView
      when {
        top.canGoBack() -> top.goBack()
        root.childCount > 1 -> closePopup(top)
        else -> finish()
      }
    }
    // A session left from another time would sign in the wrong account.
    CookieManager.getInstance().removeAllCookies {
      if (isDestroyed) return@removeAllCookies
      addWebView().loadUrl(intent.getStringExtra(URL)!!)
      main.post(lookForCookie)
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  private fun addWebView(): WebView {
    val view = WebView(this)
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      setSupportMultipleWindows(true)
      javaScriptCanOpenWindowsAutomatically = true
      // Sign-in pages turn away what calls itself a web view.
      userAgentString = userAgentString.replace("; wv", "").replace(Regex(" Version/[\\d.]+"), "")
    }
    CookieManager.getInstance().setAcceptThirdPartyCookies(view, true)
    view.webViewClient = object : WebViewClient() {
      // Only pages: a link to the site's app would leave the sign-in.
      override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest) =
        request.url.scheme != "https"
    }
    view.webChromeClient = object : WebChromeClient() {
      override fun onCreateWindow(from: WebView, isDialog: Boolean, isUserGesture: Boolean, result: Message): Boolean {
        (result.obj as WebView.WebViewTransport).webView = addWebView()
        result.sendToTarget()
        return true
      }

      override fun onCloseWindow(window: WebView) = closePopup(window)
    }
    root.addView(view, FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
    return view
  }

  private fun closePopup(view: WebView) {
    if (root.childCount < 2) return
    root.removeView(view)
    view.destroy()
  }

  override fun onOptionsItemSelected(item: MenuItem): Boolean {
    if (item.itemId == android.R.id.home) finish()
    return super.onOptionsItemSelected(item)
  }

  override fun onDestroy() {
    main.removeCallbacks(lookForCookie)
    while (root.childCount > 0) {
      val view = root.getChildAt(0) as WebView
      root.removeView(view)
      view.destroy()
    }
    forgetSites()
    super.onDestroy()
  }

  companion object {
    const val TITLE = "title"
    const val URL = "url"
    const val COOKIE_URL = "cookieUrl"
    const val COOKIE_NAME = "cookieName"
    const val VALUE = "value"

    /**
     * Cookies are shared by every web view of the app, and ByTune's own page keeps none. Its saved data
     * lives in web storage, so only the sites' own storage goes.
     */
    fun forgetSites() {
      CookieManager.getInstance().removeAllCookies(null)
      for (site in listOf("https://accounts.spotify.com", "https://open.spotify.com", "https://music.apple.com")) {
        WebStorage.getInstance().deleteOrigin(site)
      }
    }
  }
}
