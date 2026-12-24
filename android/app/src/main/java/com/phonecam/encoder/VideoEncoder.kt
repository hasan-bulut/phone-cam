package com.phonecam.encoder

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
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
    private var currentBitrateBps: Int = (bitrateMbps * 1_000_000f).toInt().coerceIn(500_000, 160_000_000)
    private var minBitrateBps: Int = 500_000
    private var maxBitrateBps: Int = 160_000_000

    @Volatile
    private var cachedConfig: ByteArray? = null

    // Telemetry counters (reset every second by reader)
    private val frameCounter = AtomicInteger(0)
    private val byteCounter = AtomicLong(0)
    private val droppedCounter = AtomicInteger(0)

    fun start(): Surface {
        val (preferredName, clampedBr) = findBestHardwareEncoderAndBitrate()
        currentBitrateBps = clampedBr
        val formats = listOf(
            // Attempt 1: Low-latency CBR hardware profile
            createBaseFormat().apply {
                setInteger(MediaFormat.KEY_BITRATE_MODE, MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)
                setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    setInteger(MediaFormat.KEY_LATENCY, 0)
                    setInteger(MediaFormat.KEY_LOW_LATENCY, 1)
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                }
            },
            // Attempt 2: VBR with operating rate (keeps 60fps, 120/240fps & 8K clocks high on Qualcomm/Exynos/MediaTek)
            createBaseFormat().apply {
                setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    setInteger(MediaFormat.KEY_PRIORITY, 0)
                }
            },
            // Attempt 3: Universal VBR format
            createBaseFormat()
        )

        val encoderTargets: List<String?> = if (preferredName != null) {
            listOf(preferredName, null)
        } else {
            listOf(null)
        }

        var lastError: Exception? = null
        for (encName in encoderTargets) {
            for ((idx, fmt) in formats.withIndex()) {
                var candidateCodec: MediaCodec? = null
                var candidateSurface: Surface? = null
                try {
                    candidateCodec = if (encName != null) {
                        MediaCodec.createByCodecName(encName)
                    } else {
                        MediaCodec.createEncoderByType(mimeType)
                    }
                    candidateCodec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                    candidateSurface = candidateCodec.createInputSurface()
                    candidateCodec.start()

                    codec = candidateCodec
                    inputSurface = candidateSurface
                    running.set(true)

                    drainThread = Thread({ drainLoop(candidateCodec) }, "PhoneCam-VideoDrain").apply {
                        priority = Thread.MAX_PRIORITY
                        start()
                    }
                    Log.i(
                        TAG,
                        "Started encoder ${candidateCodec.name} (${width}x${height}@${fps}fps, profile=${idx + 1})"
                    )
                    return candidateSurface
                } catch (e: Exception) {
                    lastError = e
                    Log.w(TAG, "Encoder start attempt ${idx + 1} (${encName ?: "auto"}) failed (${width}x${height}@${fps}): ${e.message}")
                    try { candidateSurface?.release() } catch (_: Exception) {}
                    try { candidateCodec?.release() } catch (_: Exception) {}
                }
            }
        }

        throw lastError ?: IllegalStateException("Failed to start video encoder for ${width}x${height}@${fps}")
    }

    private fun findBestHardwareEncoderAndBitrate(): Pair<String?, Int> {
        return try {
            val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
            var bestName: String? = null
            var bestCaps: MediaCodecInfo.VideoCapabilities? = null
            var bestScore = -1.0
            for (info in list.codecInfos) {
                if (!info.isEncoder) continue
                if (!info.supportedTypes.any { it.equals(mimeType, ignoreCase = true) }) continue
                val isHw = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    info.isHardwareAccelerated
                } else {
                    val lower = info.name.lowercase()
                    !lower.startsWith("omx.google.") && !lower.startsWith("c2.android.") && !lower.contains("sw")
                }
                if (!isHw) continue
                val vCaps = try { info.getCapabilitiesForType(mimeType)?.videoCapabilities } catch (_: Exception) { null }
                    ?: continue
                val sizeOk = try { vCaps.isSizeSupported(width, height) } catch (_: Exception) { false }
                val maxArea = vCaps.supportedWidths.upper.toDouble() * vCaps.supportedHeights.upper.toDouble()
                val maxRate1080 = try { vCaps.getSupportedFrameRatesFor(1920, 1080).upper.toDouble() } catch (_: Exception) { 30.0 }
                val score = (if (sizeOk) 1e13 else 0.0) + maxArea + maxRate1080 * 1_000_000.0
                if (score > bestScore) {
                    bestScore = score
                    bestName = info.name
                    bestCaps = vCaps
                }
            }
            val br = if (bestCaps != null) {
                val minBr = bestCaps.bitrateRange.lower.coerceAtLeast(500_000)
                val maxBr = bestCaps.bitrateRange.upper.coerceAtLeast(minBr)
                minBitrateBps = minBr
                maxBitrateBps = maxBr.coerceAtMost(160_000_000)
                currentBitrateBps.coerceIn(minBitrateBps, maxBitrateBps)
            } else {
                currentBitrateBps
            }
            bestName to br
        } catch (_: Exception) {
            null to currentBitrateBps
        }
    }

    private fun createBaseFormat(): MediaFormat {
        return MediaFormat.createVideoFormat(mimeType, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, currentBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
        }
    }

    fun updateBitrate(bitrateMbps: Float) {
        val bps = (bitrateMbps * 1_000_000f).toInt().coerceIn(minBitrateBps, maxBitrateBps)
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
                onPacket(flags, SystemClock.elapsedRealtimeNanos() / 1000L, cfg, cfg.size)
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

    /**
     * Fallback extractor for Codec2 encoders that inline VPS/SPS/PPS into the first IDR buffer
     * instead of emitting a standalone BUFFER_FLAG_CODEC_CONFIG packet.
     */
    private fun extractLeadingConfigNalsIfPresent(buf: ByteArray, limit: Int): ByteArray? {
        var i = 0
        var configEnd = 0
        var sawParamSet = false

        while (i < limit - 4) {
            val scLen = when {
                buf[i] == 0.toByte() && buf[i + 1] == 0.toByte() && buf[i + 2] == 1.toByte() -> 3
                buf[i] == 0.toByte() && buf[i + 1] == 0.toByte() && buf[i + 2] == 0.toByte() && buf[i + 3] == 1.toByte() -> 4
                else -> 0
            }
            if (scLen == 0) {
                i++
                continue
            }
            val nalHdrIdx = i + scLen
            if (nalHdrIdx >= limit) break

            val isParamNal = if (isHevc) {
                val nalType = (buf[nalHdrIdx].toInt() ushr 1) and 0x3F
                nalType == 32 || nalType == 33 || nalType == 34 // VPS, SPS, PPS
            } else {
                val nalType = buf[nalHdrIdx].toInt() and 0x1F
                nalType == 7 || nalType == 8 // SPS, PPS
            }

            // Find start of next NAL
            var nextStart = nalHdrIdx + 1
            while (nextStart < limit - 3) {
                if (buf[nextStart] == 0.toByte() && buf[nextStart + 1] == 0.toByte() &&
                    (buf[nextStart + 2] == 1.toByte() ||
                        (buf[nextStart + 2] == 0.toByte() && buf[nextStart + 3] == 1.toByte()))
                ) {
                    break
                }
                nextStart++
            }
            if (nextStart >= limit - 3) nextStart = limit

            if (isParamNal) {
                sawParamSet = true
                configEnd = nextStart
                i = nextStart
            } else {
                break
            }
        }

        return if (sawParamSet && configEnd > 0) buf.copyOf(configEnd) else null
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
                        } else if (isKey && cachedConfig == null) {
                            extractLeadingConfigNalsIfPresent(scratch, bufferInfo.size)?.let { extracted ->
                                cachedConfig = extracted
                                var cfgFlags: Byte = VideoFlags.CONFIG
                                if (isHevc) cfgFlags = cfgFlags or VideoFlags.HEVC
                                onPacket(cfgFlags, bufferInfo.presentationTimeUs, extracted, extracted.size)
                            }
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
                if (running.compareAndSet(true, false)) {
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
