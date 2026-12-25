package com.bytune.auth

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle

/** Receives Google's answer from the browser tab, and closes the tab by bringing ByTune back over it. */
class OAuthRedirectActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    intent.data?.let { onRedirect?.invoke(it) }
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      startActivity(it.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
    }
    finish()
  }

  companion object {
    var onRedirect: ((Uri) -> Unit)? = null
  }
}
