package com.bytune.files

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class FolderPathTest {
  private val storage = "com.android.externalstorage.documents"
  private val downloads = "com.android.providers.downloads.documents"

  @Test fun foldersOnTheDevice() {
    assertEquals("/storage/emulated/0/Music/My songs", folderPath(storage, "primary:Music/My songs"))
    assertEquals("/storage/emulated/0", folderPath(storage, "primary:"))
    assertEquals("/storage/1A2B-3C4D/Music", folderPath(storage, "1A2B-3C4D:Music"))
    assertEquals("/storage/emulated/0/Download", folderPath(downloads, "downloads"))
    assertEquals("/storage/emulated/0/Download/x", folderPath(downloads, "raw:/storage/emulated/0/Download/x"))
  }

  @Test fun foldersWithNoPath() {
    assertNull(folderPath("com.google.android.apps.docs.storage", "acc=1;doc=encoded=abc"))
    assertNull(folderPath(downloads, "msd:42"))
    assertNull(folderPath(storage, "primary:Music/../Android"))
    assertNull(folderPath(null, "primary:Music"))
  }
}
