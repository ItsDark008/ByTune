package com.bytune.audio

import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRouter2
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import com.google.common.util.concurrent.ListenableFuture
import java.util.Locale

/** What the system's controls show. */
data class Song(val title: String, val artist: String, val album: String, val thumb: String, val duration: Double)

/**
 * The two decks, and what has to go on with the web view asleep: stepping through the queue, audio focus,
 * unplugged headphones. A port of `ByTuneAudioPlugin.swift`. Lives as long as the app's process, and only
 * on the main thread.
 */
@SuppressLint("StaticFieldLeak") // Holds the application context only.
@androidx.annotation.OptIn(UnstableApi::class)
object DeckEngine {
  private const val TICK_MS = 250L
  private const val TAG = "bytune-audio"

  private class Deck(val player: ExoPlayer, val equalizer: Equalizer) {
    /** The length the web view knew, until the player finds the real one. */
    var hintedDuration = 0.0

    val wantsPlay: Boolean
      get() = player.playWhenReady &&
        (player.playbackState == Player.STATE_READY || player.playbackState == Player.STATE_BUFFERING)
    val position: Double get() = player.currentPosition.coerceAtLeast(0) / 1000.0
    val duration: Double
      get() = player.duration.let { if (it == C.TIME_UNSET || it <= 0) hintedDuration else it / 1000.0 }
    val buffered: Double
      get() = duration.let { if (it > 0) (player.bufferedPosition / 1000.0 / it).coerceIn(0.0, 1.0) else 0.0 }
  }

  private lateinit var context: Context
  private var emit: (String, Any) -> Unit = { _, _ -> }
  private lateinit var decks: List<Deck>
  private var activeDeck = 0
  private var armed: PreArmPayload? = null
  private var window: List<QueueWindowItem> = emptyList()
  private var windowIndex = 0
  private var eqGains = EqSettings.FLAT.gainsDb
  private var controller: ListenableFuture<MediaController>? = null
  private val main = Handler(Looper.getMainLooper())

  /** Tells the system's controls to read the decks again. Set by the service while it runs. */
  var onChanged: () -> Unit = {}

  var nowPlaying: Song? = null
    set(value) {
      field = value
      if (value != null) startService()
      onChanged()
    }

  private val shownDeck: Deck get() = decks[activeDeck].takeIf { it.wantsPlay } ?: decks.find { it.wantsPlay } ?: decks[activeDeck]
  val isPlaying: Boolean get() = decks.any { it.wantsPlay }
  val isBuffering: Boolean get() = shownDeck.player.playbackState == Player.STATE_BUFFERING
  val positionMs: Long get() = shownDeck.player.currentPosition.coerceAtLeast(0)
  val rate: Float get() = shownDeck.player.playbackParameters.speed

  fun attach(appContext: Context, emit: (String, Any) -> Unit) {
    this.emit = emit
    if (::decks.isInitialized) return
    context = appContext
    decks = List(2) { createDeck(it) }
    setVolume(1, 0.0)
    ContextCompat.registerReceiver(
      context,
      object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          pauseAll()
          this@DeckEngine.emit("bytune-audio://route-unplug", emptyMap<String, Any>())
        }
      },
      IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
      ContextCompat.RECEIVER_NOT_EXPORTED
    )
    main.post(tick)
  }

  private fun createDeck(index: Int): Deck {
    val equalizer = Equalizer()
    val renderers = object : DefaultRenderersFactory(context) {
      override fun buildAudioSink(context: Context, enableFloatOutput: Boolean, enableAudioTrackPlaybackParams: Boolean): AudioSink =
        DefaultAudioSink.Builder(context).setAudioProcessors(arrayOf(equalizer)).build()
    }
    val player = ExoPlayer.Builder(context, renderers)
      // One focus request covers both decks (see [takeFocus]): two would fight each other in a crossfade.
      .setAudioAttributes(
        AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
        false
      )
      .setWakeMode(C.WAKE_MODE_NETWORK)
      .build()
    player.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        if (isPlaying) emitState(index, "playing")
        onChanged()
      }

      override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
        if (!playWhenReady && player.playbackState != Player.STATE_ENDED) emitState(index, "paused")
        onChanged()
      }

      override fun onPlaybackStateChanged(state: Int) {
        when (state) {
          Player.STATE_BUFFERING -> if (player.playWhenReady) emitState(index, "waiting")
          Player.STATE_READY -> {
            emitTime(index)
            emitState(index, "ready")
          }
          Player.STATE_ENDED -> if (player.playWhenReady) onDeckEnded(index)
        }
        onChanged()
      }

      override fun onPlayerError(error: PlaybackException) {
        player.playWhenReady = false
        // The codes of HTMLMediaElement: 2 the network, 3 the decoder, 4 a format that can't be played.
        val code = when (error.errorCode / 1000) {
          2 -> 2
          3 -> 4
          else -> 3
        }
        Log.w(TAG, "deck $index: ${error.errorCodeName}", error)
        emit("bytune-audio://error", mapOf("deck" to index, "code" to code, "message" to error.errorCodeName))
        onChanged()
      }
    })
    return Deck(player, equalizer)
  }

  // Decks

  private fun clamp(deck: Int) = if (deck == 1) 1 else 0

  fun loadDeck(deck: Int, url: String) {
    activeDeck = clamp(deck)
    load(activeDeck, url, 0.0)
  }

  private fun load(index: Int, url: String, startAt: Double) {
    val deck = decks[index]
    deck.hintedDuration = Uri.parse(url).getQueryParameter("dur")?.toDoubleOrNull() ?: 0.0
    deck.player.playWhenReady = false
    deck.player.setMediaItem(MediaItem.fromUri(url), (startAt * 1000).toLong())
    deck.player.prepare()
  }

  fun play(deck: Int) {
    val index = clamp(deck)
    val player = decks[index].player
    if (player.mediaItemCount == 0) return
    if (!takeFocus()) {
      emit("bytune-audio://interruption", mapOf("phase" to "began", "shouldResume" to false))
      return
    }
    if (player.playbackState == Player.STATE_IDLE) player.prepare()
    if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
    player.play()
  }

  fun pause(deck: Int) {
    decks[clamp(deck)].player.pause()
  }

  private fun pauseAll() = decks.forEach { it.player.pause() }

  fun seek(deck: Int, position: Double) {
    decks[clamp(deck)].player.seekTo((position.coerceAtLeast(0.0) * 1000).toLong())
    onChanged()
  }

  fun setVolume(deck: Int, volume: Double) {
    decks[clamp(deck)].player.volume = volume.coerceIn(0.0, 1.0).toFloat()
  }

  fun setRate(deck: Int, rate: Double) {
    decks[clamp(deck)].player.setPlaybackSpeed(rate.coerceIn(0.5, 2.0).toFloat())
    onChanged()
  }

  fun clear(deck: Int) {
    val player = decks[clamp(deck)].player
    player.playWhenReady = false
    player.stop()
    player.clearMediaItems()
  }

  fun setEq(gains: DoubleArray, headroomDb: Double) {
    eqGains = gains
    setHeadroom(headroomDb)
  }

  fun setHeadroom(db: Double) {
    val settings = EqSettings(eqGains, EqSettings.level(db))
    decks.forEach { it.equalizer.settings = settings }
  }

  // The queue, without the web view

  fun preArm(next: PreArmPayload?) {
    armed = next
    if (next != null) load(clamp(next.deck), withDurationHint(next.url, next.duration), next.seekSec ?: 0.0)
  }

  fun setQueueWindow(items: List<QueueWindowItem>, currentIndex: Int) {
    window = items
    windowIndex = currentIndex.coerceIn(0, (items.size - 1).coerceAtLeast(0))
  }

  private fun onDeckEnded(index: Int) {
    if (index == activeDeck) {
      val next = armed ?: armedFromWindow(windowIndex, 1 - index)?.also { load(it.deck, it.url, 0.0) }
      if (next != null) {
        advanceTo(next)
        return
      }
    }
    decks[index].player.playWhenReady = false
    emitState(index, "ended")
  }

  /** The web view may be asleep: the next song starts here, and it catches up when it wakes. */
  private fun advanceTo(next: PreArmPayload) {
    val target = clamp(next.deck)
    activeDeck = target
    armed = null
    setVolume(target, 1.0)
    setVolume(1 - target, 0.0)
    play(target)
    decks[1 - target].player.playWhenReady = false
    nowPlaying = Song(next.title, next.artist, next.album, next.thumb, next.duration)
    val at = window.indexOfFirst { it.id == next.trackId }
    if (at >= 0) {
      windowIndex = at
      preArm(armedFromWindow(at, 1 - target))
    }
    emit(
      "bytune-audio://background-advanced",
      mapOf("trackId" to next.trackId, "index" to at.takeIf { it >= 0 }, "deck" to target)
    )
  }

  private fun armedFromWindow(after: Int, deck: Int): PreArmPayload? {
    val item = window.getOrNull(after + 1) ?: return null
    return PreArmPayload().apply {
      this.deck = deck
      url = withDurationHint(item.url, item.duration)
      trackId = item.id
      title = item.title
      artist = item.artist
      album = item.album ?: "ByTune"
      thumb = item.thumb.orEmpty()
      duration = item.duration
    }
  }

  private fun withDurationHint(url: String, duration: Double): String {
    if (!duration.isFinite() || duration <= 0 || url.contains("dur=")) return url
    return "$url${if (url.contains("?")) "&" else "?"}dur=${String.format(Locale.ROOT, "%.1f", duration)}"
  }

  // Audio focus

  private val audio by lazy { context.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
  private var hasFocus = false
  /** Another app took the sound for a moment (a call): it comes back with [AudioManager.AUDIOFOCUS_GAIN]. */
  private var interrupted = false

  private val focusRequest by lazy {
    AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
      .setAudioAttributes(
        android.media.AudioAttributes.Builder()
          .setUsage(android.media.AudioAttributes.USAGE_MEDIA)
          .setContentType(android.media.AudioAttributes.CONTENT_TYPE_MUSIC)
          .build()
      )
      .setOnAudioFocusChangeListener({ onFocusChange(it) }, main)
      .build()
  }

  private fun takeFocus(): Boolean {
    if (!hasFocus) hasFocus = audio.requestAudioFocus(focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    return hasFocus
  }

  private fun onFocusChange(change: Int) {
    when (change) {
      AudioManager.AUDIOFOCUS_GAIN -> {
        hasFocus = true
        if (interrupted) {
          interrupted = false
          emit("bytune-audio://interruption", mapOf("phase" to "ended", "shouldResume" to true))
        }
      }
      AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
        hasFocus = false
        // Only music that was playing starts again by itself.
        interrupted = change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT && isPlaying
        pauseAll()
        emit("bytune-audio://interruption", mapOf("phase" to "began", "shouldResume" to false))
      }
      // A notification sound: the system lowers the music by itself.
    }
  }

  // Events

  private val tick = object : Runnable {
    override fun run() {
      if (decks[activeDeck].player.isPlaying) emitTime(activeDeck)
      main.postDelayed(this, TICK_MS)
    }
  }

  private fun emitState(deck: Int, state: String) =
    emit("bytune-audio://state", mapOf("deck" to deck, "state" to state))

  private fun emitTime(index: Int) {
    val deck = decks[index]
    emit(
      "bytune-audio://timeupdate",
      mapOf(
        "deck" to index,
        "currentTime" to deck.position,
        "duration" to deck.duration,
        "bufferedFraction" to deck.buffered
      )
    )
  }

  fun remoteCommand(action: String, seekTime: Double? = null) =
    emit("bytune-audio://remote-command", mapOf("action" to action, "seekTime" to seekTime))

  // The system

  /** Connecting a controller is what starts [PlaybackService], and with it the notification. */
  private fun startService() {
    if (controller != null) return
    controller = MediaController.Builder(
      context,
      SessionToken(context, ComponentName(context, PlaybackService::class.java))
    ).buildAsync()
  }

  /** The app was swiped away: its page is gone, so nothing could drive the music. */
  fun stop() {
    // Android may bring the service back by itself, in a new process where no page has set up the decks.
    if (!::decks.isInitialized) return
    decks.indices.forEach { clear(it) }
    armed = null
    window = emptyList()
    nowPlaying = null
    controller?.let { MediaController.releaseFuture(it) }
    controller = null
    audio.abandonAudioFocusRequest(focusRequest)
    hasFocus = false
  }

  fun openOutputPicker(activity: Activity) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
      MediaRouter2.getInstance(activity).showSystemOutputSwitcher()
    ) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      // The same request AndroidX's media router sends on these versions.
      activity.sendBroadcast(
        Intent("com.android.systemui.action.LAUNCH_MEDIA_OUTPUT_DIALOG")
          .setPackage("com.android.systemui")
          .putExtra("package_name", activity.packageName)
      )
      return
    }
    activity.startActivity(Intent(Settings.ACTION_BLUETOOTH_SETTINGS))
  }
}
