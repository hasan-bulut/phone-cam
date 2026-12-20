package com.phonecam.encoder

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import com.phonecam.network.AudioFlags
import java.util.concurrent.atomic.AtomicBoolean

class AudioStreamer(
    private val sourceKey: String,
    private val channels: Int,
    private val onAudioPacket: (flags: Byte, timestampUs: Long, data: ByteArray, length: Int) -> Unit
) {
    companion object {
        private const val TAG = "AudioStreamer"
        const val SAMPLE_RATE = 48000
        private const val CHUNK_MS = 20 // 20ms low-latency audio packet
    }

    private val running = AtomicBoolean(false)
    private var recorder: AudioRecord? = null
    private var worker: Thread? = null

    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        val requestedSource = resolveAudioSource(sourceKey)
        val requestedCh = if (channels == 2) 2 else 1

        // Universal fallback chain: requested source/channels -> MIC/requested -> MIC/mono
        val attempts = buildList {
            add(requestedSource to requestedCh)
            if (requestedSource != MediaRecorder.AudioSource.MIC) {
                add(MediaRecorder.AudioSource.MIC to requestedCh)
            }
            if (requestedCh != 1) {
                add(MediaRecorder.AudioSource.MIC to 1)
            }
        }

        var chosenRec: AudioRecord? = null
        var activeCh = 1
        var activeChunkBytes = (SAMPLE_RATE * CHUNK_MS / 1000) * 2

        for ((src, ch) in attempts) {
            val channelConfig = if (ch == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
            val chunkBytes = (SAMPLE_RATE * CHUNK_MS / 1000) * 2 * ch
            val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, channelConfig, AudioFormat.ENCODING_PCM_16BIT)
            if (minBuf <= 0) continue
            val bufferSize = maxOf(minBuf * 2, chunkBytes * 4)

            val rec = try {
                createRecorder(src, channelConfig, bufferSize)
            } catch (e: Exception) {
                Log.w(TAG, "AudioRecord attempt (src=$src, ch=$ch) threw: ${e.message}")
                null
            }
            if (rec != null && rec.state == AudioRecord.STATE_INITIALIZED) {
                val started = try {
                    rec.startRecording()
                    rec.recordingState == AudioRecord.RECORDSTATE_RECORDING
                } catch (e: Exception) {
                    Log.w(TAG, "AudioRecord startRecording failed (src=$src, ch=$ch): ${e.message}")
                    false
                }
                if (started) {
                    chosenRec = rec
                    activeCh = ch
                    activeChunkBytes = chunkBytes
                    break
                } else {
                    try { rec.stop() } catch (_: Exception) {}
                    try { rec.release() } catch (_: Exception) {}
                }
            } else {
                try { rec?.release() } catch (_: Exception) {}
                Log.w(TAG, "AudioRecord attempt (src=$src, ch=$ch) uninitialized, trying fallback")
            }
        }

        val rec = chosenRec ?: run {
            Log.e(TAG, "All AudioRecord initialization attempts failed")
            return false
        }

        recorder = rec
        running.set(true)

        val flags: Byte = if (activeCh == 2) AudioFlags.STEREO else 0
        val frameAlignBytes = 2 * activeCh

        worker = Thread({
            val buf = ByteArray(activeChunkBytes)
            while (running.get()) {
                val read = rec.read(buf, 0, buf.size)
                if (read > 0) {
                    val aligned = read - (read % frameAlignBytes)
                    if (aligned > 0) {
                        onAudioPacket(flags, SystemClock.elapsedRealtimeNanos() / 1000L, buf, aligned)
                    }
                } else if (read < 0) {
                    Log.w(TAG, "AudioRecord read error: $read")
                    break
                }
            }
        }, "PhoneCam-AudioStream").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
        return true
    }

    @SuppressLint("MissingPermission")
    private fun createRecorder(source: Int, channelConfig: Int, bufferSize: Int): AudioRecord {
        return AudioRecord(
            source,
            SAMPLE_RATE,
            channelConfig,
            AudioFormat.ENCODING_PCM_16BIT,
            bufferSize
        )
    }

    private fun resolveAudioSource(key: String): Int = when (key.lowercase()) {
        "camcorder" -> MediaRecorder.AudioSource.CAMCORDER
        "voice_communication" -> MediaRecorder.AudioSource.VOICE_COMMUNICATION
        "unprocessed" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            MediaRecorder.AudioSource.UNPROCESSED
        } else {
            MediaRecorder.AudioSource.MIC
        }
        else -> MediaRecorder.AudioSource.MIC
    }

    fun stop() {
        running.set(false)
        try {
            recorder?.stop()
        } catch (_: Exception) {
        }
        try {
            worker?.join(500)
        } catch (_: InterruptedException) {
        }
        worker = null

        try {
            recorder?.release()
        } catch (_: Exception) {
        }
        recorder = null
    }
}
