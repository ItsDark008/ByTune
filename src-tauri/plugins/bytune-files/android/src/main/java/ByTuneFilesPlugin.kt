package com.bytune.files

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import android.view.HapticFeedbackConstants
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.tauri.PermissionState
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.MessageDigest

@InvokeArg
class ImageArgs {
  lateinit var pngBase64: String
  var name: String? = null
}

@InvokeArg
class HapticArgs {
  var style: String = "light"
}

@InvokeArg
class ImportOpenedArgs {
  var uris: List<String> = emptyList()
  lateinit var dir: String
}

@InvokeArg
class DisplayNameArgs {
  lateinit var uri: String
}

/**
 * The parts of `ByTuneFilesPlugin.swift` the app uses, and what only Android needs. The rest (Keychain,
 * share sheet, bookmarks) has no caller and is not here.
 */
@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.READ_MEDIA_AUDIO], alias = "audio"),
    Permission(strings = [Manifest.permission.READ_EXTERNAL_STORAGE], alias = "storage"),
    Permission(
      strings = [Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE],
      alias = "legacyStorage"
    )
  ]
)
class ByTuneFilesPlugin(private val activity: Activity) : Plugin(activity) {
  private val storageAlias = when {
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> "audio"
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> "storage"
    else -> "legacyStorage"
  }

  // Folders

  @Command
  fun pickFolder(invoke: Invoke) {
    if (getPermissionState(storageAlias) == PermissionState.GRANTED) openFolderPicker(invoke)
    else requestPermissionForAlias(storageAlias, invoke, "folderPermissionResult")
  }

  @PermissionCallback
  fun folderPermissionResult(invoke: Invoke) {
    if (getPermissionState(storageAlias) == PermissionState.GRANTED) openFolderPicker(invoke)
    else invoke.reject("ByTune needs permission to read your music. Allow it in Android's settings for ByTune.")
  }

  private fun openFolderPicker(invoke: Invoke) =
    startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), "folderResult")

  @ActivityCallback
  fun folderResult(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null) {
      invoke.resolve(JSObject().put("cancelled", true))
      return
    }
    val path = folderPath(uri.authority, DocumentsContract.getTreeDocumentId(uri))
    if (path == null) invoke.reject("ByTune can only use folders on this device. Choose one that isn't in the cloud.")
    else invoke.resolve(JSObject().put("path", path))
  }

  // Images

  @Command
  fun saveImageToPhotos(invoke: Invoke) {
    val needsPermission = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
    if (needsPermission && getPermissionState(storageAlias) != PermissionState.GRANTED) {
      requestPermissionForAlias(storageAlias, invoke, "imagePermissionResult")
    } else {
      saveImage(invoke)
    }
  }

  @PermissionCallback
  fun imagePermissionResult(invoke: Invoke) {
    if (getPermissionState(storageAlias) == PermissionState.GRANTED) saveImage(invoke)
    else invoke.reject("ByTune needs permission to save images. Allow it in Android's settings for ByTune.")
  }

  private fun saveImage(invoke: Invoke) = inBackground(invoke) {
    val args = invoke.parseArgs(ImageArgs::class.java)
    val resolver = activity.contentResolver
    val values = ContentValues().apply {
      put(MediaStore.Images.Media.DISPLAY_NAME, "${(args.name ?: "ByTune Replay").removeSuffix(".png")}.png")
      put(MediaStore.Images.Media.MIME_TYPE, "image/png")
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/ByTune")
      }
    }
    val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("Android refused to save the image")
    try {
      resolver.openOutputStream(uri)!!.use { it.write(Base64.decode(args.pngBase64, Base64.DEFAULT)) }
    } catch (e: Exception) {
      resolver.delete(uri, null, null)
      throw e
    }
    invoke.resolve(JSObject().put("path", uri.toString()))
  }

  @Command
  fun copyImage(invoke: Invoke) = inBackground(invoke) {
    val args = invoke.parseArgs(ImageArgs::class.java)
    val file = File(activity.cacheDir, "ByTune Replay.png")
    file.writeBytes(Base64.decode(args.pngBase64, Base64.DEFAULT))
    // The provider of the app's own manifest, which shares the cache folder.
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    clipboard.setPrimaryClip(ClipData.newUri(activity.contentResolver, "ByTune Replay", uri))
    invoke.resolve(JSObject().put("ok", true))
  }

  // Files other apps open with ByTune

  /**
   * Copies each one: the permission to read a `content://` address ends with the app. The same address goes
   * to the same place, so opening a song twice keeps one copy.
   */
  @Command
  fun importOpened(invoke: Invoke) = inBackground(invoke) {
    val args = invoke.parseArgs(ImportOpenedArgs::class.java)
    val paths = args.uris.mapNotNull { address ->
      try {
        val uri = Uri.parse(address)
        val key = MessageDigest.getInstance("SHA-256").digest(address.toByteArray())
          .take(8).joinToString("") { "%02x".format(it) }
        val file = File(File(args.dir, key), fileName(uri))
        if (!file.exists()) {
          file.parentFile!!.mkdirs()
          val part = File(file.path + ".part")
          activity.contentResolver.openInputStream(uri)!!.use { from -> part.outputStream().use { from.copyTo(it) } }
          check(part.renameTo(file)) { "couldn't keep the copy" }
        }
        file.path
      } catch (e: Exception) {
        Log.w("bytune-files", "couldn't open a shared file", e)
        null
      }
    }
    invoke.resolveObject(mapOf("paths" to paths))
  }

  @Command
  fun displayName(invoke: Invoke) = inBackground(invoke) {
    val uri = Uri.parse(invoke.parseArgs(DisplayNameArgs::class.java).uri)
    invoke.resolveObject(mapOf("name" to queryName(uri)))
  }

  private fun queryName(uri: Uri): String? =
    if (uri.scheme != "content") uri.lastPathSegment
    else activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
      if (it.moveToFirst()) it.getString(0) else null
    }

  /** Another app chooses this name, so it can't be allowed to name another folder. */
  private fun fileName(uri: Uri): String {
    val name = queryName(uri).orEmpty().replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), " ").trim().trimStart('.').takeLast(120)
      .ifEmpty { "Song" }
    if (name.contains('.')) return name
    val mime = activity.contentResolver.getType(uri)
    return MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)?.let { "$name.$it" } ?: name
  }

  // The device

  @Command
  fun triggerHaptic(invoke: Invoke) {
    val style = invoke.parseArgs(HapticArgs::class.java).style
    activity.runOnUiThread {
      activity.window.decorView.performHapticFeedback(
        if (style == "medium" || style == "heavy") HapticFeedbackConstants.LONG_PRESS
        else HapticFeedbackConstants.CONTEXT_CLICK
      )
      invoke.resolve()
    }
  }

  @Command
  fun moveToBackground(invoke: Invoke) {
    activity.runOnUiThread {
      activity.moveTaskToBack(true)
      invoke.resolve()
    }
  }

  private fun inBackground(invoke: Invoke, block: () -> Unit) {
    Thread {
      try {
        block()
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }.start()
  }
}
