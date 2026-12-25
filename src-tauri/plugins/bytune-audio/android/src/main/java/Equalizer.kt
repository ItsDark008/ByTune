package com.bytune.audio

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import androidx.media3.common.audio.AudioProcessor.UnhandledAudioFormatException
import androidx.media3.common.audio.BaseAudioProcessor
import java.nio.ByteBuffer
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/** The same bands as the desktop graph in `audio-driver-web.ts`. */
val EQ_FREQUENCIES = doubleArrayOf(32.0, 64.0, 125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0, 16000.0)
private const val EQ_Q = 1.41
private const val EQ_MAX_DB = 12.0

/** What the listener asked for. Replaced whole, so the audio thread never reads half a change. */
class EqSettings(val gainsDb: DoubleArray, val level: Double) {
  val isFlat: Boolean get() = level == 1.0 && gainsDb.all { it == 0.0 }

  companion object {
    val FLAT = EqSettings(DoubleArray(EQ_FREQUENCIES.size), 1.0)

    fun gains(enabled: Boolean, gains: List<Double>) =
      DoubleArray(EQ_FREQUENCIES.size) { i ->
        if (enabled) (gains.getOrNull(i) ?: 0.0).coerceIn(-EQ_MAX_DB, EQ_MAX_DB) else 0.0
      }

    fun level(headroomDb: Double) = 10.0.pow(-headroomDb.coerceAtLeast(0.0) / 20)
  }
}

/** One band: the Audio EQ Cookbook filters, which are also Web Audio's. */
class Biquad(val b0: Double, val b1: Double, val b2: Double, val a1: Double, val a2: Double) {
  companion object {
    /** Null when the band does nothing: no gain, or above what this sample rate can carry. */
    fun forBand(index: Int, gainDb: Double, sampleRate: Int): Biquad? {
      val freq = EQ_FREQUENCIES[index]
      if (gainDb == 0.0 || freq >= sampleRate / 2.0) return null
      val a = 10.0.pow(gainDb / 40)
      val w = 2 * PI * freq / sampleRate
      val cosW = cos(w)
      if (index in 1 until EQ_FREQUENCIES.size - 1) {
        val alpha = sin(w) / (2 * EQ_Q)
        return normalized(1 + alpha * a, -2 * cosW, 1 - alpha * a, 1 + alpha / a, -2 * cosW, 1 - alpha / a)
      }
      val shelf = 2 * sqrt(a) * sin(w) / 2 * sqrt(2.0)
      // The high shelf is the low shelf with the cosine turned around.
      val s = if (index == 0) 1 else -1
      return normalized(
        a * ((a + 1) - s * (a - 1) * cosW + shelf),
        s * 2 * a * ((a - 1) - s * (a + 1) * cosW),
        a * ((a + 1) - s * (a - 1) * cosW - shelf),
        (a + 1) + s * (a - 1) * cosW + shelf,
        s * -2 * ((a - 1) + s * (a + 1) * cosW),
        (a + 1) + s * (a - 1) * cosW - shelf
      )
    }

    private fun normalized(b0: Double, b1: Double, b2: Double, a0: Double, a1: Double, a2: Double) =
      Biquad(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0)
  }
}

/** Runs a deck's sound through the bands. Media3 hands custom processors 16-bit samples. */
class Equalizer : BaseAudioProcessor() {
  @Volatile var settings: EqSettings = EqSettings.FLAT

  private var applied: EqSettings? = null
  private var bands: Array<Biquad?> = arrayOfNulls(EQ_FREQUENCIES.size)
  /** Two memory cells per band per channel. */
  private var memory = DoubleArray(0)

  override fun onConfigure(inputAudioFormat: AudioFormat): AudioFormat {
    if (inputAudioFormat.encoding != C.ENCODING_PCM_16BIT) throw UnhandledAudioFormatException(inputAudioFormat)
    return inputAudioFormat
  }

  override fun onFlush() {
    memory = DoubleArray(EQ_FREQUENCIES.size * 2 * inputAudioFormat.channelCount.coerceAtLeast(0))
    applied = null
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    if (!inputBuffer.hasRemaining()) return
    val now = settings
    if (now !== applied) {
      bands = Array(EQ_FREQUENCIES.size) { Biquad.forBand(it, now.gainsDb[it], inputAudioFormat.sampleRate) }
      applied = now
    }
    val out = replaceOutputBuffer(inputBuffer.remaining())
    if (now.isFlat) {
      out.put(inputBuffer)
    } else {
      val channels = inputAudioFormat.channelCount
      while (inputBuffer.remaining() >= 2 * channels) {
        for (channel in 0 until channels) {
          out.putShort(filter(inputBuffer.short.toDouble(), channel, now.level))
        }
      }
    }
    out.flip()
  }

  private fun filter(sample: Double, channel: Int, level: Double): Short {
    var x = sample
    for (i in bands.indices) {
      val f = bands[i] ?: continue
      val at = (channel * EQ_FREQUENCIES.size + i) * 2
      val y = f.b0 * x + memory[at]
      memory[at] = f.b1 * x - f.a1 * y + memory[at + 1]
      memory[at + 1] = f.b2 * x - f.a2 * y
      x = y
    }
    // shortcut: peaks are cut, not limited; add a limiter if boosts distort with auto headroom off.
    return (x * level).coerceIn(-32768.0, 32767.0).toInt().toShort()
  }
}
