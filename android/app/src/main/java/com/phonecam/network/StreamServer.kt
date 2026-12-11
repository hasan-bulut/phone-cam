package com.phonecam.network

import android.util.Log
import org.json.JSONObject
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

interface StreamServerListener {
    fun onClientConnected(remoteAddress: String)
    fun onClientDisconnected()
    fun onControlMessage(json: JSONObject, writer: PacketWriter)
}

class StreamServer(
    val port: Int = DEFAULT_PORT,
    private val listener: StreamServerListener
) {
    companion object {
        private const val TAG = "StreamServer"
        const val DEFAULT_PORT = 9876
    }

    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null

    @Volatile
    private var activeSocket: Socket? = null

    @Volatile
    var activeWriter: PacketWriter? = null
        private set

    fun start() {
        if (running.getAndSet(true)) return

        acceptThread = Thread({
            try {
                val ss = ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress("0.0.0.0", port))
                }
                serverSocket = ss
                Log.i(TAG, "Listening on 0.0.0.0:$port")

                while (running.get()) {
                    val client = try {
                        ss.accept()
                    } catch (e: IOException) {
                        if (running.get()) Log.w(TAG, "Accept error: ${e.message}")
                        break
                    }
                    handleClient(client)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Server fatal error: ${e.message}", e)
            } finally {
                closeServerSocket()
            }
        }, "PhoneCam-TcpAccept").apply { start() }
    }

    private fun handleClient(socket: Socket) {
        // Close any stale client before accepting new one
        closeActiveClient()

        try {
            socket.tcpNoDelay = true
            socket.sendBufferSize = 512 * 1024
            socket.receiveBufferSize = 128 * 1024
            socket.keepAlive = true
        } catch (_: Exception) {
        }

        val remote = socket.remoteSocketAddress?.toString() ?: "unknown"
        val writer = PacketWriter(socket.getOutputStream())
        activeSocket = socket
        activeWriter = writer

        Log.i(TAG, "Client connected: $remote")
        listener.onClientConnected(remote)

        try {
            val reader = PacketReader(socket.getInputStream())
            while (running.get() && !socket.isClosed) {
                val packet = reader.readPacket()
                when (packet.type) {
                    PacketType.PING -> {
                        writer.writePong(packet.timestampUs)
                    }
                    PacketType.CONTROL -> {
                        val text = String(packet.payload, StandardCharsets.UTF_8)
                        val json = JSONObject(text)
                        listener.onControlMessage(json, writer)
                    }
                    else -> {
                        // Ignore unexpected client->phone media packets
                    }
                }
            }
        } catch (e: Exception) {
            Log.i(TAG, "Client disconnected ($remote): ${e.message}")
        } finally {
            if (activeSocket == socket) {
                closeActiveClient()
                listener.onClientDisconnected()
            } else {
                try {
                    socket.close()
                } catch (_: Exception) {
                }
            }
        }
    }

    fun sendVideo(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val writer = activeWriter ?: return
        try {
            writer.writePacket(PacketType.VIDEO, flags, timestampUs, data, 0, length)
        } catch (_: IOException) {
            closeActiveClient()
        }
    }

    fun sendAudio(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val writer = activeWriter ?: return
        try {
            writer.writePacket(PacketType.AUDIO, flags, timestampUs, data, 0, length)
        } catch (_: IOException) {
            closeActiveClient()
        }
    }

    fun sendControl(json: JSONObject) {
        val writer = activeWriter ?: return
        try {
            writer.writeControl(json)
        } catch (_: IOException) {
            closeActiveClient()
        }
    }

    private fun closeActiveClient() {
        activeWriter = null
        val s = activeSocket
        activeSocket = null
        if (s != null) {
            try {
                s.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun closeServerSocket() {
        val ss = serverSocket
        serverSocket = null
        if (ss != null) {
            try {
                ss.close()
            } catch (_: Exception) {
            }
        }
    }

    fun stop() {
        running.set(false)
        closeActiveClient()
        closeServerSocket()
        try {
            acceptThread?.join(500)
        } catch (_: InterruptedException) {
        }
        acceptThread = null
    }
}
