package com.bytune.files

/**
 * The real path of a folder chosen in the system's picker, or null when it has none (Drive and other cloud
 * folders). The library scanner and the downloads read and write plain paths.
 */
fun folderPath(authority: String?, documentId: String): String? {
  if (documentId.split('/').contains("..")) return null
  return when (authority) {
    "com.android.externalstorage.documents" -> {
      val volume = documentId.substringBefore(':')
      val folder = documentId.substringAfter(':', "").trim('/')
      val root = when (volume) {
        "primary" -> "/storage/emulated/0"
        "home" -> "/storage/emulated/0/Documents"
        else -> if (Regex("[0-9A-Fa-f-]+").matches(volume)) "/storage/$volume" else return null
      }
      if (folder.isEmpty()) root else "$root/$folder"
    }
    "com.android.providers.downloads.documents" -> when {
      documentId == "downloads" -> "/storage/emulated/0/Download"
      documentId.startsWith("raw:/storage/") -> documentId.removePrefix("raw:")
      else -> null
    }
    else -> null
  }
}
