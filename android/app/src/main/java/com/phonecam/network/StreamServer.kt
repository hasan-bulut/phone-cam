package com.phonecam.network

import android.os.Looper
import android.util.Log
import org.json.JSONException
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

interface StreamServerListener {
    fun onClientConnected(remoteAddress: String)
    fun onClientDisconnected()
    fun onControlMessage(json: JSONObject, writer: PacketWriter)
    fun onServerError(message: String)
    fun isPinProtectionActive(): Boolean = false
    fun verifyPin(pin: String): Boolean = true
}

class StreamServer(
    val port: Int = DEFAULT_PORT,
    private val listener: StreamServerListener
) {
    companion object {
        private const val TAG = "StreamServer"
        const val DEFAULT_PORT = 9876
        private const val CLIENT_READ_TIMEOUT_MS = 8_500
        private const val MAX_PREAUTH_PIN_ATTEMPTS = 5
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
    private val asyncTxExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "PhoneCam-AsyncTx").apply { isDaemon = true }
    }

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
                    attachSocket(client)
                }
            } catch (e: Exception) {
                Log.e(TAG, "Server fatal error: ${e.message}", e)
                if (running.get()) {
                    listener.onServerError("Bağlantı servisi başlatılamadı (port $port): ${e.message}")
                }
            } finally {
                running.set(false)
                closeServerSocket()
            }
        }, "PhoneCam-TcpAccept").apply { start() }
    }

    private fun attachSocket(socket: Socket) {
        val writer: PacketWriter
        val remote = socket.hostStringOrAddress()
        try {
            socket.tcpNoDelay = true
            socket.sendBufferSize = 1024 * 1024
            socket.receiveBufferSize = 128 * 1024
            socket.keepAlive = true
            socket.soTimeout = CLIENT_READ_TIMEOUT_MS
            // BufferedOutputStream coalesces 14-byte packet header + payload into one syscall/TCP burst
            writer = PacketWriter(BufferedOutputStream(socket.getOutputStream(), 65536))
        } catch (e: Exception) {
            Log.w(TAG, "Failed to initialize client ($remote): ${e.message}")
            closeSocketQuietly(socket)
            return
        }

        val session = ClientSession(socket, writer, remote)
        val mustPreAuth = synchronized(sessionLock) {
            activeSession != null && listener.isPinProtectionActive()
        }

        if (mustPreAuth) {
            // Do not hijack an existing PIN-protected session until the incoming socket proves it knows the PIN
            Log.i(TAG, "Holding incoming connection ($remote) for PIN pre-auth while active session runs")
            Thread({
                var promoted = false
                try {
                    val reader = PacketReader(socket.getInputStream())
                    var failedAttempts = 0
                    while (!socket.isClosed && running.get()) {
                        val packet = reader.readPacket()
                        when (packet.type) {
                            PacketType.PING -> writer.writePong(packet.timestampUs)
                            PacketType.BYE -> break
                            PacketType.CONTROL -> {
                                val text = String(packet.payload, StandardCharsets.UTF_8)
                                val json = try {
                                    JSONObject(text)
                                } catch (_: JSONException) {
                                    continue
                                }
                                val op = json.optString("op")
                                if (op == "DISCONNECT") break
                                if (op == "HELLO") {
                                    val pin = json.optString("pin", "")
                                    if (!listener.isPinProtectionActive() || listener.verifyPin(pin)) {
                                        promoteSession(session)
                                        promoted = true
                                        listener.onControlMessage(json, writer)
                                        break
                                    } else {
                                        if (pin.isNotEmpty()) {
                                            failedAttempts++
                                            try { Thread.sleep(500L) } catch (_: InterruptedException) { break }
                                        }
                                        writer.writeControl(JSONObject().apply {
                                            put("op", "AUTH_REQUIRED")
                                            put("reason", if (pin.isEmpty()) "PIN_REQUIRED" else "PIN_INVALID")
                                        })
                                        if (failedAttempts >= MAX_PREAUTH_PIN_ATTEMPTS) {
                                            Log.w(TAG, "Closing pre-auth socket ($remote) after too many invalid PIN attempts")
                                            break
                                        }
                                    }
                                }
                            }
                            else -> Unit
                        }
                    }

                    if (promoted) {
                        while (!socket.isClosed && activeSession === session) {
                            val packet = reader.readPacket()
                            if (!dispatchIncomingPacket(packet, writer, remote)) {
                                break
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.i(TAG, "Client disconnected ($remote): ${e.message}")
                } finally {
                    if (promoted) {
                        terminateSession(session, sendBye = false)
                    } else {
                        closeSocketQuietly(socket)
                    }
                }
            }, "PhoneCam-PreAuthReader").start()
            return
        }

        promoteSession(session)

        Thread({
            try {
                val reader = PacketReader(socket.getInputStream())
                while (!socket.isClosed && activeSession === session) {
                    val packet = reader.readPacket()
                    if (!dispatchIncomingPacket(packet, writer, remote)) {
                        break
                    }
                }
            } catch (e: Exception) {
                Log.i(TAG, "Client disconnected ($remote): ${e.message}")
            } finally {
                terminateSession(session, sendBye = false)
            }
        }, "PhoneCam-ClientReader").start()
    }

    private fun promoteSession(session: ClientSession) {
        val previous: ClientSession?
        synchronized(sessionLock) {
            previous = activeSession
            activeSession = session
        }

        if (previous != null) {
            previous.disconnectNotified.set(true)
            closeSocketQuietly(previous.socket)
        }

        Log.i(TAG, "Client connected: ${session.remoteAddress}")
        listener.onClientConnected(session.remoteAddress)
    }

    private fun Socket.hostStringOrAddress(): String {
        val addr = inetAddress?.hostAddress
        if (!addr.isNullOrEmpty()) {
            return if (addr == "127.0.0.1") "USB Kablo" else addr
        }
        return remoteSocketAddress?.toString()?.removePrefix("/") ?: "Bilgisayar"
    }

    private fun dispatchIncomingPacket(
        packet: FramePacket,
        writer: PacketWriter,
        remote: String
    ): Boolean {
        when (packet.type) {
            PacketType.PING -> writer.writePong(packet.timestampUs)
            PacketType.BYE -> {
                Log.i(TAG, "Received graceful BYE from $remote")
                return false
            }
            PacketType.CONTROL -> {
                val text = String(packet.payload, StandardCharsets.UTF_8)
                val json = try {
                    JSONObject(text)
                } catch (e: JSONException) {
                    Log.w(TAG, "Ignoring malformed control JSON from $remote: ${e.message}")
                    return true
                }
                if (json.optString("op") == "DISCONNECT") {
                    Log.i(TAG, "Received graceful DISCONNECT from $remote")
                    return false
                }
                listener.onControlMessage(json, writer)
            }
            else -> Unit
        }
        return true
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
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                asyncTxExecutor.execute { terminateSession(cur, sendBye = true) }
            } catch (_: Exception) {
                terminateSession(cur, sendBye = false)
            }
        } else {
            terminateSession(cur, sendBye = true)
        }
    }

    fun sendVideo(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val session = activeSession ?: return
        try {
            session.writer.writePacket(PacketType.VIDEO, flags, timestampUs, data, 0, length)
        } catch (_: Exception) {
            terminateSession(session, sendBye = false)
        }
    }

    fun sendAudio(flags: Byte, timestampUs: Long, data: ByteArray, length: Int) {
        val session = activeSession ?: return
        try {
            session.writer.writePacket(PacketType.AUDIO, flags, timestampUs, data, 0, length)
        } catch (_: Exception) {
            terminateSession(session, sendBye = false)
        }
    }

    fun sendControl(json: JSONObject) {
        val session = activeSession ?: return
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try {
                asyncTxExecutor.execute {
                    if (activeSession === session) {
                        try {
                            session.writer.writeControl(json)
                        } catch (_: Exception) {
                            terminateSession(session, sendBye = false)
                        }
                    }
                }
            } catch (_: Exception) {
            }
            return
        }
        try {
            session.writer.writeControl(json)
        } catch (_: Exception) {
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
        val cur = activeSession
        closeServerSocket()
        if (cur != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                val latch = CountDownLatch(1)
                try {
                    asyncTxExecutor.execute {
                        try {
                            terminateSession(cur, sendBye = true)
                        } finally {
                            latch.countDown()
                        }
                    }
                    latch.await(250, TimeUnit.MILLISECONDS)
                } catch (_: Exception) {
                    terminateSession(cur, sendBye = false)
                }
            } else {
                terminateSession(cur, sendBye = true)
            }
        }
        asyncTxExecutor.shutdown()
        try {
            acceptThread?.join(500)
        } catch (_: InterruptedException) {
        }
        acceptThread = null
    }
}
