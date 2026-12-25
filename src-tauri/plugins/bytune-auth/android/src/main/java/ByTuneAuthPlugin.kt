package com.bytune.auth

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import androidx.activity.result.ActivityResult
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class OAuthAuthorizeArgs {
  lateinit var url: String
  lateinit var callbackScheme: String
  lateinit var state: String
}

/** The sign-ins of `ByTuneAuthPlugin.swift`. */
@TauriPlugin
class ByTuneAuthPlugin(private val activity: Activity) : Plugin(activity) {
  private class PendingOAuth(val invoke: Invoke, val args: OAuthAuthorizeArgs)

  private var pending: PendingOAuth? = null

  // Google, in a browser tab: Google refuses to sign in inside a web view.

  @Command
  fun oauthAuthorize(invoke: Invoke) {
    val args = invoke.parseArgs(OAuthAuthorizeArgs::class.java)
    activity.runOnUiThread {
      finishOAuth("error" to "access_denied")
      pending = PendingOAuth(invoke, args)
      OAuthRedirectActivity.onRedirect = ::onRedirect
      try {
        CustomTabsIntent.Builder().build().launchUrl(activity, Uri.parse(args.url))
      } catch (_: ActivityNotFoundException) {
        pending = null
        invoke.reject("No browser is installed to sign in with")
      }
    }
  }

  @Command
  fun oauthCancel(invoke: Invoke) {
    activity.runOnUiThread {
      finishOAuth("error" to "access_denied")
      invoke.resolve()
    }
  }

  private fun onRedirect(uri: Uri) {
    val args = pending?.args ?: return
    val error = uri.getQueryParameter("error")
    val code = uri.getQueryParameter("code")
    when {
      // Any app can open this address: an answer to a question ByTune didn't ask is dropped.
      uri.getQueryParameter("state") != args.state -> finishOAuth("error" to "state_mismatch")
      !error.isNullOrEmpty() -> finishOAuth("error" to error)
      code.isNullOrEmpty() -> finishOAuth("error" to "missing_code")
      else -> finishOAuth("code" to code, "redirect" to "${args.callbackScheme}:/oauth2redirect")
    }
  }

  /** Back in ByTune with no answer: the tab was closed. */
  override fun onResume(activity: AppCompatActivity) {
    if (activity === this.activity) finishOAuth("error" to "access_denied")
  }

  private fun finishOAuth(vararg result: Pair<String, String>) {
    val done = pending ?: return
    pending = null
    done.invoke.resolveObject(mapOf(*result))
  }

  // PO tokens: the clients ByTune plays from on a phone don't ask for one.

  @Command
  fun mintPoToken(invoke: Invoke) = invoke.resolveObject(mapOf("token" to null))

  @Command
  fun invalidatePoToken(invoke: Invoke) = invoke.resolve()

  // Spotify and Apple Music, by the cookie their site leaves

  @Command
  fun spotifyConnect(invoke: Invoke) =
    openCookieLogin(invoke, "Sign in to Spotify", "https://accounts.spotify.com/login", "https://open.spotify.com", "sp_dc")

  @Command
  fun appleConnect(invoke: Invoke) =
    openCookieLogin(invoke, "Sign in to Apple Music", "https://music.apple.com/", "https://music.apple.com", "media-user-token")

  private fun openCookieLogin(invoke: Invoke, title: String, url: String, cookieUrl: String, cookieName: String) {
    val intent = Intent(activity, CookieLoginActivity::class.java)
      .putExtra(CookieLoginActivity.TITLE, title)
      .putExtra(CookieLoginActivity.URL, url)
      .putExtra(CookieLoginActivity.COOKIE_URL, cookieUrl)
      .putExtra(CookieLoginActivity.COOKIE_NAME, cookieName)
    startActivityForResult(invoke, intent, "cookieLoginResult")
  }

  @ActivityCallback
  fun cookieLoginResult(invoke: Invoke, result: ActivityResult) {
    val value = result.data?.getStringExtra(CookieLoginActivity.VALUE)
    if (value.isNullOrEmpty()) {
      invoke.resolve(JSObject().put("cancelled", true))
    } else {
      invoke.resolve(JSObject().put(if (invoke.command == "appleConnect") "token" else "cookie", value))
    }
  }

  @Command
  fun clearAuthCookies(invoke: Invoke) {
    activity.runOnUiThread {
      CookieLoginActivity.forgetSites()
      invoke.resolve()
    }
  }
}
