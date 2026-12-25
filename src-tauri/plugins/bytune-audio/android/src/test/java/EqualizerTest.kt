package com.bytune.audio

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor.AudioFormat
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.sin
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EqualizerTest {
  private val rate = 48_000

  /** How much louder (dB) a tone comes out of the equalizer, once the filters have settled. */
  private fun gainAt(freq: Double, settings: EqSettings): Double {
    val eq = Equalizer()
    eq.settings = settings
    eq.configure(AudioFormat(rate, 2, C.ENCODING_PCM_16BIT))
    eq.flush()
    val input = ByteBuffer.allocateDirect(rate * 4).order(ByteOrder.nativeOrder())
    for (i in 0 until rate) {
      val s = (sin(2 * PI * freq * i / rate) * 4000).toInt().toShort()
      input.putShort(s).putShort(s)
    }
    input.flip()
    eq.queueInput(input)
    val out = eq.output
    var peak = 0
    for (i in rate / 2 until rate) peak = maxOf(peak, abs(out.getShort(i * 4).toInt()))
    return 20 * log10(peak / 4000.0)
  }

  private fun only(band: Int, db: Double) = EqSettings(DoubleArray(10).also { it[band] = db }, 1.0)

  @Test fun flatLeavesTheSoundAlone() = assertEquals(0.0, gainAt(1000.0, EqSettings.FLAT), 0.01)

  @Test fun eachKindOfBandReachesItsGain() {
    assertEquals(6.0, gainAt(1000.0, only(5, 6.0)), 0.1)
    assertEquals(-6.0, gainAt(1000.0, only(5, -6.0)), 0.1)
    assertEquals(6.0, gainAt(5.0, only(0, 6.0)), 0.2)
    assertEquals(0.0, gainAt(1000.0, only(0, 6.0)), 0.1)
    assertEquals(6.0, gainAt(23_000.0, only(9, 6.0)), 0.3)
    assertEquals(0.0, gainAt(1000.0, only(9, 6.0)), 0.1)
  }

  @Test fun headroomLowersTheLevel() =
    assertEquals(-6.0, gainAt(1000.0, EqSettings(DoubleArray(10), EqSettings.level(6.0))), 0.05)

  @Test fun gainsAreClampedAndOffMeansFlat() {
    assertEquals(12.0, EqSettings.gains(true, listOf(40.0))[0], 0.0)
    assertEquals(0.0, EqSettings.gains(false, listOf(6.0))[0], 0.0)
  }

  @Test fun bandsAboveTheSampleRateAreSkipped() = assertNull(Biquad.forBand(9, 6.0, 22_050))
}
