package com.phonecam.network

import android.os.SystemClock
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.StandardCharsets

object PacketType {
    const val VIDEO: Byte = 0x01
    const val AUDIO: Byte = 0x02
    const val CONTROL: Byte = 0x03
    const val PING: Byte = 0x04
    const val PONG: Byte = 0x05
    const val BYE: Byte = 0x06
}

object VideoFlags {
    const val CONFIG: Byte = 0x01
    const val KEYFRAME: Byte = 0x02
    const val HEVC: Byte = 0x04
}

object AudioFlags {
    const val STEREO: Byte = 0x01
}

data class FramePacket(
    val type: Byte,
    val flags: Byte,
    val timestampUs: Long,
    val payload: ByteArray
)

class PacketWriter(private val out: OutputStream) {
    private val lock = Any()
    private val headerBytes = ByteArray(14)
    private val headerBuf = ByteBuffer.wrap(headerBytes).order(ByteOrder.BIG_ENDIAN)

    @Throws(IOException::class)
    fun writePacket(type: Byte, flags: Byte, timestampUs: Long, payload: ByteArray, offset: Int = 0, length: Int = payload.size) {
        synchronized(lock) {
            headerBuf.clear()
            headerBuf.put(type)
            headerBuf.put(flags)
            headerBuf.putLong(timestampUs)
            headerBuf.putInt(length)
            out.write(headerBytes, 0, 14)
            if (length > 0) {
                out.write(payload, offset, length)
            }
            out.flush()
        }
    }

    @Throws(IOException::class)
    fun writeControl(json: JSONObject) {
        val bytes = json.toString().toByteArray(StandardCharsets.UTF_8)
        writePacket(PacketType.CONTROL, 0, SystemClock.elapsedRealtimeNanos() / 1000L, bytes)
    }

    @Throws(IOException::class)
    fun writePong(echoTimestampUs: Long) {
        writePacket(PacketType.PONG, 0, echoTimestampUs, ByteArray(0))
    }

    @Throws(IOException::class)
    fun writeBye() {
        writePacket(PacketType.BYE, 0, SystemClock.elapsedRealtimeNanos() / 1000L, ByteArray(0))
    }
}

class PacketReader(input: InputStream) {
    private val dis = DataInputStream(BufferedInputStream(input, 65536))

    companion object {
        private const val MAX_PAYLOAD_BYTES = 16 * 1024 * 1024 // 16 MB safety guard
    }

    @Throws(IOException::class)
    fun readPacket(): FramePacket {
        val type = dis.readByte()
        val flags = dis.readByte()
        val timestampUs = dis.readLong()
        val length = dis.readInt()
        if (length < 0 || length > MAX_PAYLOAD_BYTES) {
            throw IOException("Invalid packet payload length: $length")
        }
        val payload = ByteArray(length)
        if (length > 0) {
            dis.readFully(payload)
        }
        return FramePacket(type, flags, timestampUs, payload)
    }
}
