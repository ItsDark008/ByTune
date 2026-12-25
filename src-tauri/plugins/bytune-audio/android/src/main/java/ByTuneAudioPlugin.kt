package com.bytune.audio

import android.app.Activity
import android.os.Handler
import android.os.Looper
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class LoadDeckArgs {
  var deck: Int = 0
  lateinit var url: String
}

@InvokeArg
class DeckArgs {
  var deck: Int = 0
}

@InvokeArg
class SeekDeckArgs {
  var deck: Int = 0
  var position: Double = 0.0
}

@InvokeArg
class SetDeckVolumeArgs {
  var deck: Int = 0
  var volume: Double = 1.0
}

@InvokeArg
class SetDeckRateArgs {
  var deck: Int = 0
  var rate: Double = 1.0
}

@InvokeArg
class SetEqArgs {
  var enabled: Boolean = false
  var gains: List<Double> = emptyList()
  var headroomDb: Double = 0.0
  var autoHeadroom: Boolean = false
}

@InvokeArg
class SetHeadroomArgs {
  var headroomDb: Double = 0.0
}

@InvokeArg
class NowPlayingMeta {
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var thumb: String = ""
  var duration: Double = 0.0
  var position: Double = 0.0
  var rate: Double = 1.0
  var playing: Boolean = false
}

@InvokeArg
class SetNowPlayingArgs {
  var meta: NowPlayingMeta? = null
}

@InvokeArg
class PreArmPayload {
  var deck: Int = 0
  var url: String = ""
  var trackId: String = ""
  var title: String = ""
  var artist: String = ""
  var album: String = ""
  var thumb: String = ""
  var duration: Double = 0.0
  var lufs: Double? = null
  var seekSec: Double? = null
}

@InvokeArg
class PreArmArgs {
  var next: PreArmPayload? = null
}

@InvokeArg
class QueueWindowItem {
  var id: String = ""
  var title: String = ""
  var artist: String = ""
  var album: String? = null
  var thumb: String? = null
  var duration: Double = 0.0
  var url: String = ""
}

@InvokeArg
class SetQueueWindowArgs {
  var items: List<QueueWindowItem> = emptyList()
  var currentIndex: Int = 0
}

/** The commands and events of `ByTuneAudioPlugin.swift`; the work is in [DeckEngine]. */
@TauriPlugin
class ByTuneAudioPlugin(private val activity: Activity) : Plugin(activity) {
  private val main = Handler(Looper.getMainLooper())

  init {
    main.post {
      DeckEngine.attach(activity.applicationContext) { event, payload ->
        triggerObject("bytune-event", mapOf("event" to event, "payload" to payload))
      }
    }
  }

  /** Every command runs on the main thread, in the order it came. */
  private fun run(invoke: Invoke, block: DeckEngine.() -> Unit) {
    main.post {
      try {
        DeckEngine.block()
        invoke.resolve()
      } catch (e: Exception) {
        invoke.reject(e.message ?: e.toString())
      }
    }
  }

  @Command
  fun loadDeck(invoke: Invoke) {
    val args = invoke.parseArgs(LoadDeckArgs::class.java)
    run(invoke) { loadDeck(args.deck, args.url) }
  }

  @Command
  fun playDeck(invoke: Invoke) {
    val args = invoke.parseArgs(DeckArgs::class.java)
    run(invoke) { play(args.deck) }
  }

  @Command
  fun pauseDeck(invoke: Invoke) {
    val args = invoke.parseArgs(DeckArgs::class.java)
    run(invoke) { pause(args.deck) }
  }

  @Command
  fun seekDeck(invoke: Invoke) {
    val args = invoke.parseArgs(SeekDeckArgs::class.java)
    run(invoke) { seek(args.deck, args.position) }
  }

  @Command
  fun setDeckVolume(invoke: Invoke) {
    val args = invoke.parseArgs(SetDeckVolumeArgs::class.java)
    run(invoke) { setVolume(args.deck, args.volume) }
  }

  @Command
  fun setDeckRate(invoke: Invoke) {
    val args = invoke.parseArgs(SetDeckRateArgs::class.java)
    run(invoke) { setRate(args.deck, args.rate) }
  }

  @Command
  fun clearDeck(invoke: Invoke) {
    val args = invoke.parseArgs(DeckArgs::class.java)
    run(invoke) { clear(args.deck) }
  }

  @Command
  fun setEq(invoke: Invoke) {
    val args = invoke.parseArgs(SetEqArgs::class.java)
    run(invoke) {
      setEq(EqSettings.gains(args.enabled, args.gains), if (args.autoHeadroom) args.headroomDb else 0.0)
    }
  }

  @Command
  fun setHeadroom(invoke: Invoke) {
    val args = invoke.parseArgs(SetHeadroomArgs::class.java)
    run(invoke) { setHeadroom(args.headroomDb) }
  }

  @Command
  fun setNowPlaying(invoke: Invoke) {
    val meta = invoke.parseArgs(SetNowPlayingArgs::class.java).meta
    run(invoke) { nowPlaying = meta?.let { Song(it.title, it.artist, it.album, it.thumb, it.duration) } }
  }

  @Command
  fun preArmNext(invoke: Invoke) {
    val next = invoke.parseArgs(PreArmArgs::class.java).next
    run(invoke) { preArm(next) }
  }

  @Command
  fun setQueueWindow(invoke: Invoke) {
    val args = invoke.parseArgs(SetQueueWindowArgs::class.java)
    run(invoke) { setQueueWindow(args.items, args.currentIndex) }
  }

  @Command
  fun openRoutePicker(invoke: Invoke) = run(invoke) { openOutputPicker(activity) }
}
