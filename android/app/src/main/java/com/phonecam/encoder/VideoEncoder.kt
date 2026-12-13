package com.phonecam.encoder

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Surface
import com.phonecam.network.VideoFlags
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.experimental.or

class VideoEncoder(
    private val width: Int,
    private val height: Int,
    private val fps: Int,
    private val codecKey: String,
    bitrateMbps: Float,
    private val keyframeIntervalSec: Int,
    private val onPacket: (flags: Byte, timestampUs: Long, data: ByteArray, length: Int) -> Unit,
    private val onError: (String) -> Unit
) {
    companion object {
        private const val TAG = "VideoEncoder"
    }

    private val isHevc = codecKey.equals("hevc", ignoreCase = true)
    private val mimeType = if (isHevc) MediaFormat.MIMETYPE_VIDEO_HEVC else MediaFormat.MIMETYPE_VIDEO_AVC
    private var codec: MediaCodec? = null
    var inputSurface: Surface? = null
        private set

    private val running = AtomicBoolean(false)
    private var drainThread: Thread? = null
    private var currentBitrateBps: Int = (bitrateMbps * 1_000_000f).toInt().coerceIn(500_000, 120_000_000)

    @Volatile
    private var cachedConfig: ByteArray? = null

    // Telemetry counters (reset every second by reader)
    private val frameCounter = AtomicInteger(0)
    private val byteCounter = AtomicLong(0)
    private val droppedCounter = AtomicInteger(0)

    fun start(): Surface {
        val encoder = MediaCodec.createEncoderByType(mimeType)
        var surface: Surface? = null
        try {
            configureWithFallback(encoder)
            surface = encoder.createInputSurface()
            encoder.start()
        } catch (e: Exception) {
            try {
                surface?.release()
            } catch (_: Exception) {
            }
            try {
                encoder.release()
            } catch (_: Exception) {
            }
            throw e
        }

        codec = encoder
        inputSurface = surface
        running.set(true)

        drainThread = Thread({ drainLoop(encoder) }, "PhoneCam-VideoDrain").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
        return surface
    }

    private fun configureWithFallback(encoder: MediaCodec) {
        // Attempt 1: Low-latency hardware profile
        val format = createBaseFormat().apply {
            setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
            setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                setInteger(MediaFormat.KEY_LATENCY, 0)
                setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                setInteger(MediaFormat.KEY_PRIORITY, 0) // Realtime priority
            }
        }
        try {
            encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            return
        } catch (e: Exception) {
            Log.w(TAG, "Low-latency CBR configure failed, retrying VBR with operating rate: ${e.message}")
        }

        // Attempt 2: VBR with operating rate (keeps 60fps clocks high on Qualcomm/Exynos/MediaTek)
        val midFormat = createBaseFormat().apply {
            setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
        }
        try {
            encoder.configure(midFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            return
        } catch (e: Exception) {
            Log.w(TAG, "Operating-rate configure failed, retrying universal VBR: ${e.message}")
        }

        // Attempt 3: Universal VBR format (works on virtually all OEM encoders)
        val fallbackFormat = createBaseFormat()
        encoder.configure(fallbackFormat, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
    }

    private fun createBaseFormat(): MediaFormat {
        return MediaFormat.createVideoFormat(mimeType, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, currentBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, keyframeIntervalSec.coerceAtLeast(1))
        }
    }

    fun updateBitrate(bitrateMbps: Float) {
        val bps = (bitrateMbps * 1_000_000f).toInt().coerceIn(500_000, 120_000_000)
        if (bps == currentBitrateBps) return
        currentBitrateBps = bps
        try {
            val params = Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps)
            }
            codec?.setParameters(params)
        } catch (e: Exception) {
            Log.w(TAG, "Dynamic bitrate update failed: ${e.message}")
        }
    }

    fun requestKeyframe() {
        try {
            cachedConfig?.let { cfg ->
                var flags: Byte = VideoFlags.CONFIG
                if (isHevc) flags = flags or VideoFlags.HEVC
                onPacket(flags, System.nanoTime() / 1000L, cfg, cfg.size)
            }
            val params = Bundle().apply {
                putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
            }
            codec?.setParameters(params)
        } catch (e: Exception) {
            Log.w(TAG, "Request keyframe failed: ${e.message}")
        }
    }

    fun consumeTelemetry(): Triple<Int, Long, Int> {
        val frames = frameCounter.getAndSet(0)
        val bytes = byteCounter.getAndSet(0L)
        val dropped = droppedCounter.getAndSet(0)
        return Triple(frames, bytes, dropped)
    }

    private fun drainLoop(encoder: MediaCodec) {
        val bufferInfo = MediaCodec.BufferInfo()
        var scratch = ByteArray(256 * 1024)

        while (running.get()) {
            try {
                val outIndex = encoder.dequeueOutputBuffer(bufferInfo, 20_000L)
                if (outIndex >= 0) {
                    val outBuf = encoder.getOutputBuffer(outIndex)
                    if (outBuf != null && bufferInfo.size > 0) {
                        outBuf.position(bufferInfo.offset)
                        outBuf.limit(bufferInfo.offset + bufferInfo.size)

                        if (scratch.size < bufferInfo.size) {
                            scratch = ByteArray(bufferInfo.size + 65536)
                        }
                        outBuf.get(scratch, 0, bufferInfo.size)

                        val isConfig = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        val isKey = (bufferInfo.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0

                        var flags: Byte = 0
                        if (isConfig) {
                            flags = flags or VideoFlags.CONFIG
                            cachedConfig = scratch.copyOf(bufferInfo.size)
                        }
                        if (isKey) {
                            flags = flags or VideoFlags.KEYFRAME
                        }
                        if (isHevc) {
                            flags = flags or VideoFlags.HEVC
                        }

                        if (!isConfig) {
                            frameCounter.incrementAndGet()
                        }
                        byteCounter.addAndGet(bufferInfo.size.toLong())

                        onPacket(flags, bufferInfo.presentationTimeUs, scratch, bufferInfo.size)
                    }
                    encoder.releaseOutputBuffer(outIndex, false)
                }
            } catch (e: IllegalStateException) {
                if (running.get()) {
                    Log.e(TAG, "Encoder illegal state: ${e.message}")
                    onError("Video encoder stopped unexpectedly: ${e.message}")
                }
                break
            } catch (e: Exception) {
                if (running.get()) {
                    droppedCounter.incrementAndGet()
                    Log.w(TAG, "Drain loop error: ${e.message}")
                }
            }
        }
    }

    fun stop() {
        running.set(false)
        try {
            drainThread?.join(500)
        } catch (_: InterruptedException) {
        }
        drainThread = null

        try {
            codec?.stop()
        } catch (_: Exception) {
        }
        try {
            codec?.release()
        } catch (_: Exception) {
        }
        codec = null

        try {
            inputSurface?.release()
        } catch (_: Exception) {
        }
        inputSurface = null
    }
}
