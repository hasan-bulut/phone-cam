package com.phonecam.encoder

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Build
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
        val channelConfig = if (channels == 2) AudioFormat.CHANNEL_IN_STEREO else AudioFormat.CHANNEL_IN_MONO
        val bytesPerFrame = 2 * channels
        val chunkBytes = (SAMPLE_RATE * CHUNK_MS / 1000) * bytesPerFrame
        val minBuf = AudioRecord.getMinBufferSize(SAMPLE_RATE, channelConfig, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) {
            Log.e(TAG, "AudioRecord.getMinBufferSize failed: $minBuf")
            return false
        }
        val bufferSize = maxOf(minBuf * 2, chunkBytes * 4)

        val audioSource = resolveAudioSource(sourceKey)
        val rec = try {
            createRecorder(audioSource, channelConfig, bufferSize)
        } catch (e: Exception) {
            Log.w(TAG, "Audio source $sourceKey failed (${e.message}), falling back to MIC")
            try {
                createRecorder(MediaRecorder.AudioSource.MIC, channelConfig, bufferSize)
            } catch (e2: Exception) {
                Log.e(TAG, "Fallback AudioRecord MIC failed: ${e2.message}")
                return false
            }
        }

        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            return false
        }

        recorder = rec
        running.set(true)
        rec.startRecording()

        val flags: Byte = if (channels == 2) AudioFlags.STEREO else 0

        worker = Thread({
            val buf = ByteArray(chunkBytes)
            while (running.get()) {
                val read = rec.read(buf, 0, buf.size)
                if (read > 0) {
                    onAudioPacket(flags, System.nanoTime() / 1000L, buf, read)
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
            worker?.join(300)
        } catch (_: InterruptedException) {
        }
        worker = null

        try {
            recorder?.stop()
        } catch (_: Exception) {
        }
        try {
            recorder?.release()
        } catch (_: Exception) {
        }
        recorder = null
    }
}
