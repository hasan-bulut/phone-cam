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
    fun onClientConnected(remoteAddress: String, trustedViaQr: Boolean)
    fun onClientDisconnected()
    fun onControlMessage(json: JSONObject, writer: PacketWriter)
    fun onServerError(message: String)
}

class StreamServer(
    val port: Int = DEFAULT_PORT,
    private val listener: StreamServerListener
) {
    companion object {
        private const val TAG = "StreamServer"
        const val DEFAULT_PORT = 9876
        private const val CLIENT_READ_TIMEOUT_MS = 4_500
    }

    private class ClientSession(
        val socket: Socket,
        val writer: PacketWriter,
        val remoteAddress: String,
        val disconnectNotified: AtomicBoolean = AtomicBoolean(false)
    )

    private val running = AtomicBoolean(false)
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private val sessionLock = Any()

    @Volatile
    private var activeSession: ClientSession? = null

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
                    attachSocket(client, trustedViaQr = false)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Server fatal error: ${e.message}", e)
                if (running.get()) {
                    listener.onServerError("TCP sunucu başlatılamadı (port $port): ${e.message}")
                }
            } finally {
                running.set(false)
                closeServerSocket()
            }
        }, "PhoneCam-TcpAccept").apply { start() }
    }

    /**
     * Connects outbound from the phone to the PC's reverse QR pairing server.
     * Tries each candidate LAN IP in order so multi-adapter PCs (Wi-Fi + VPN/Ethernet) pair seamlessly.
     */
    fun connectToPc(
        hosts: List<String>,
        pcPort: Int,
        token: String,
        displayName: String,
        onError: (String) -> Unit
    ) {
        Thread({
            var lastErr = "PC'ye ulaşılamadı"
            val targets = hosts.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
            val timeoutPerHost = if (targets.size > 1) 2800 else 5000

            for (host in targets) {
                var sock: Socket? = null
                try {
                    val s = Socket()
                    sock = s
                    s.connect(InetSocketAddress(host, pcPort), timeoutPerHost)
                    s.tcpNoDelay = true
                    s.sendBufferSize = 512 * 1024
                    s.receiveBufferSize = 128 * 1024
                    s.keepAlive = true
                    s.soTimeout = CLIENT_READ_TIMEOUT_MS

                    val writer = PacketWriter(s.getOutputStream())
                    writer.writeControl(JSONObject().apply {
                        put("op", "PAIR_HELLO")
                        put("token", token)
                        put("name", displayName)
                        put("protocolVersion", 1)
                    })

                    attachSocket(s, trustedViaQr = true, existingWriter = writer)
                    return@Thread
                } catch (e: Exception) {
                    Log.w(TAG, "Outbound QR connect to $host:$pcPort failed: ${e.message}")
                    lastErr = "PC'ye bağlanılamadı ($host:$pcPort): ${e.message}"
                    try {
                        sock?.close()
                    } catch (_: Exception) {
                    }
                }
            }
            onError(lastErr)
        }, "PhoneCam-QrDial").start()
    }

    private fun attachSocket(
        socket: Socket,
        trustedViaQr: Boolean,
        existingWriter: PacketWriter? = null
    ) {
        val writer: PacketWriter
        val remote = socket.remoteSocketAddress?.toString() ?: "unknown"
        try {
            socket.tcpNoDelay = true
            socket.sendBufferSize = 512 * 1024
            socket.receiveBufferSize = 128 * 1024
            socket.keepAlive = true
            socket.soTimeout = CLIENT_READ_TIMEOUT_MS
            writer = existingWriter ?: PacketWriter(socket.getOutputStream())
        } catch (e: Exception) {
            Log.w(TAG, "Failed to initialize client ($remote): ${e.message}")
            try {
                socket.close()
            } catch (_: Exception) {
            }
            return
        }

        val session = ClientSession(socket, writer, remote)
        val previous: ClientSession?
        synchronized(sessionLock) {
            previous = activeSession
            activeSession = session
        }

        // Silently close previous session without firing stale disconnect after new client is already active
        if (previous != null) {
            previous.disconnectNotified.set(true)
            closeSocketQuietly(previous.socket)
        }

        Log.i(TAG, "Client connected: $remote (viaQR=$trustedViaQr)")
        listener.onClientConnected(remote, trustedViaQr)

        Thread({
            try {
                val reader = PacketReader(socket.getInputStream())
                while (!socket.isClosed && activeSession === session) {
                    val packet = reader.readPacket()
                    when (packet.type) {
                        PacketType.PING -> writer.writePong(packet.timestampUs)
                        PacketType.BYE -> {
                            Log.i(TAG, "Received graceful BYE from $remote")
                            break
                        }
                        PacketType.CONTROL -> {
                            val text = String(packet.payload, StandardCharsets.UTF_8)
                            val json = JSONObject(text)
                            if (json.optString("op") == "DISCONNECT") {
                                Log.i(TAG, "Received graceful DISCONNECT from $remote")
                                break
                            }
                            listener.onControlMessage(json, writer)
                        }
                        else -> Unit
                    }
                }
            } catch (e: Exception) {
                Log.i(TAG, "Client disconnected ($remote): ${e.message}")
            } finally {
                terminateSession(session, sendBye = false)
            }
        }, "PhoneCam-ClientReader").start()
    }

    private fun terminateSession(session: ClientSession, sendBye: Boolean) {
        var shouldNotify = false
        synchronized(sessionLock) {
            if (activeSession === session) {
                activeSession = null
                shouldNotify = session.disconnectNotified.compareAndSet(false, true)
            }
        }
        if (sendBye) {
            try {
                session.writer.writeBye()
            } catch (_: Exception) {
            }
        }
        closeSocketQuietly(session.socket)
        if (shouldNotify) {
            listener.onClientDisconnected()
        }
    }

    fun disconnectClient() {
        val cur = activeSession ?: return
        terminateSession(cur, sendBye = true)
    }

    fun sendVideo(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val session = activeSession ?: return
        try {
            session.writer.writePacket(PacketType.VIDEO, flags, timestampUs, data, 0, length)
        } catch (_: IOException) {
            terminateSession(session, sendBye = false)
        }
    }

    fun sendAudio(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val session = activeSession ?: return
        try {
            session.writer.writePacket(PacketType.AUDIO, flags, timestampUs, data, 0, length)
        } catch (_: IOException) {
            terminateSession(session, sendBye = false)
        }
    }

    fun sendControl(json: JSONObject) {
        val session = activeSession ?: return
        try {
            session.writer.writeControl(json)
        } catch (_: IOException) {
            terminateSession(session, sendBye = false)
        }
    }

    private fun closeSocketQuietly(s: Socket?) {
        if (s == null) return
        try {
            s.close()
        } catch (_: Exception) {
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
        disconnectClient()
        closeServerSocket()
        try {
            acceptThread?.join(500)
        } catch (_: InterruptedException) {
        }
        acceptThread = null
    }
}
