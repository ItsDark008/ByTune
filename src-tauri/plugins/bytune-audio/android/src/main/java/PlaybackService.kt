package com.bytune.audio

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.SimpleBasePlayer
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import java.io.File

/** Keeps the music alive off screen, with the notification, the lock screen and headset buttons. */
@androidx.annotation.OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {
  private var session: MediaSession? = null

  override fun onCreate() {
    super.onCreate()
    val player = SystemControls(dataDir)
    val builder = MediaSession.Builder(this, player)
    packageManager.getLaunchIntentForPackage(packageName)?.let {
      builder.setSessionActivity(PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE))
    }
    session = builder.build()
    DeckEngine.onChanged = player::refresh
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = session

  override fun onTaskRemoved(rootIntent: Intent?) {
    DeckEngine.stop()
    stopSelf()
  }

  override fun onDestroy() {
    DeckEngine.onChanged = {}
    session?.run {
      player.release()
      release()
    }
    session = null
    super.onDestroy()
  }
}

/**
 * The two decks as the one player the system knows. Buttons only ask: the page decides what plays next, as
 * it does for the buttons in the app.
 */
@androidx.annotation.OptIn(UnstableApi::class)
private class SystemControls(private val dataDir: File) : SimpleBasePlayer(Looper.getMainLooper()) {
  private val commands = Player.Commands.Builder()
    .addAll(
      Player.COMMAND_PLAY_PAUSE,
      Player.COMMAND_STOP,
      Player.COMMAND_SEEK_TO_NEXT,
      Player.COMMAND_SEEK_TO_PREVIOUS,
      Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
      Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
      Player.COMMAND_GET_TIMELINE,
      Player.COMMAND_GET_METADATA,
      Player.COMMAND_RELEASE
    )
    .build()

  fun refresh() = invalidateState()

  override fun getState(): State {
    val state = State.Builder().setAvailableCommands(commands)
    val song = DeckEngine.nowPlaying ?: return state.build()
    val playing = DeckEngine.isPlaying
    val buffering = playing && DeckEngine.isBuffering
    val position = DeckEngine.positionMs
    val rate = DeckEngine.rate
    val metadata = MediaMetadata.Builder()
      .setTitle(song.title)
      .setArtist(song.artist)
      .setAlbumTitle(song.album)
      .setArtworkUri(artwork(song.thumb))
      .build()
    return state
      .setPlaylist(
        listOf(
          MediaItemData.Builder("${song.title}\n${song.artist}\n${song.album}")
            .setMediaItem(MediaItem.Builder().setMediaMetadata(metadata).build())
            .setMediaMetadata(metadata)
            .setDurationUs(if (song.duration > 0) (song.duration * 1_000_000).toLong() else C.TIME_UNSET)
            .setIsSeekable(true)
            .build()
        )
      )
      .setPlaybackState(if (buffering) Player.STATE_BUFFERING else Player.STATE_READY)
      .setPlayWhenReady(playing, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
      .setPlaybackParameters(PlaybackParameters(rate))
      .setContentPositionMs(
        if (playing && !buffering) PositionSupplier.getExtrapolating(position, rate) else PositionSupplier.getConstant(position)
      )
      .build()
  }

  /** Covers of the user's own files live in the app's data (`handle_localart_request` in files.rs). */
  private fun artwork(thumb: String): Uri? = when {
    thumb.isEmpty() -> null
    thumb.startsWith("localart://") ->
      Uri.fromFile(File(dataDir, "ByTune/local-art/${thumb.removePrefix("localart://").trim('/')}"))
    else -> Uri.parse(thumb)
  }

  private fun ask(action: String, seekTime: Double? = null): ListenableFuture<*> {
    DeckEngine.remoteCommand(action, seekTime)
    return Futures.immediateVoidFuture()
  }

  override fun handleSetPlayWhenReady(playWhenReady: Boolean) = ask(if (playWhenReady) "play" else "pause")

  override fun handleStop() = ask("pause")

  override fun handleSeek(mediaItemIndex: Int, positionMs: Long, seekCommand: Int): ListenableFuture<*> =
    when (seekCommand) {
      Player.COMMAND_SEEK_TO_NEXT -> ask("next")
      Player.COMMAND_SEEK_TO_PREVIOUS -> ask("previous")
      else -> ask("seek", positionMs.coerceAtLeast(0) / 1000.0)
    }

  override fun handleRelease(): ListenableFuture<*> = Futures.immediateVoidFuture()
}
