package com.phonecam.network

import android.os.Looper
import android.util.Log
import org.json.JSONException
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.security.cert.CertificateException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket

interface StreamServerListener {
    fun onClientConnected(remoteAddress: String, encrypted: Boolean, preAuthenticated: Boolean)
    fun onClientDisconnected()
    fun onControlMessage(json: JSONObject, writer: PacketWriter)
    fun onServerError(port: Int, message: String)
    fun isPinProtectionActive(): Boolean = false
    fun verifyPin(pin: String): Boolean = true
}

class StreamServer(
    val port: Int = DEFAULT_PORT,
    private val listener: StreamServerListener,
    private val sslContextProvider: () -> SSLContext? = { null },
    private val usbLabel: String = "USB",
    private val pcLabel: String = "PC"
) {
    companion object {
        private const val TAG = "StreamServer"
        const val DEFAULT_PORT = 9876
        private const val CLIENT_READ_TIMEOUT_MS = 8_500
        private const val REVERSE_CONNECT_TIMEOUT_MS = 3_500
        private const val MAX_PREAUTH_PIN_ATTEMPTS = 5
    }

    private class ClientSession(
        val socket: Socket,
        val writer: PacketWriter,
        val remoteAddress: String,
        val encrypted: Boolean,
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
                    // Handshake & protocol peeking run off the accept thread so slow peers never block USB/new clients
                    Thread({
                        handleIncomingSocket(client)
                    }, "PhoneCam-ClientConn").start()
                }
            } catch (e: Exception) {
                Log.e(TAG, "Server fatal error: ${e.message}", e)
                if (running.get()) {
                    listener.onServerError(port, e.message ?: "Bind failed")
                }
            } finally {
                running.set(false)
                closeServerSocket()
            }
        }, "PhoneCam-TcpAccept").apply { start() }
    }

    private fun configureSocket(socket: Socket) {
        socket.tcpNoDelay = true
        socket.sendBufferSize = 1024 * 1024
        socket.receiveBufferSize = 128 * 1024
        socket.keepAlive = true
        socket.soTimeout = CLIENT_READ_TIMEOUT_MS
    }

    private fun handleIncomingSocket(rawSocket: Socket) {
        val remote = rawSocket.hostStringOrAddress()
        val isLoopback = rawSocket.inetAddress?.isLoopbackAddress == true
        var activeSocket: Socket = rawSocket
        val inputStream: InputStream
        var isEncrypted = false

        try {
            configureSocket(rawSocket)

            val sslCtx = if (!isLoopback) sslContextProvider() else null
            if (sslCtx != null) {
                // Non-loopback Wi-Fi connections are upgraded directly to TLS 1.2/1.3 (API 26-35 compatible)
                val host = rawSocket.inetAddress?.hostAddress ?: "0.0.0.0"
                val sslSock = sslCtx.socketFactory.createSocket(rawSocket, host, rawSocket.port, true) as SSLSocket
                sslSock.useClientMode = false
                sslSock.soTimeout = CLIENT_READ_TIMEOUT_MS
                sslSock.startHandshake()
                activeSocket = sslSock
                inputStream = sslSock.inputStream
                isEncrypted = true
            } else {
                inputStream = rawSocket.getInputStream()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Failed to initialize client ($remote): ${e.message}")
            closeSocketQuietly(activeSocket)
            if (activeSocket !== rawSocket) closeSocketQuietly(rawSocket)
            return
        }

        val writer = try {
            // BufferedOutputStream coalesces 14-byte packet header + payload into one syscall/TCP burst
            PacketWriter(BufferedOutputStream(activeSocket.getOutputStream(), 65536))
        } catch (e: Exception) {
            Log.w(TAG, "Failed to create writer ($remote): ${e.message}")
            closeSocketQuietly(activeSocket)
            return
        }

        val session = ClientSession(activeSocket, writer, remote, isEncrypted)
        val mustPreAuth = synchronized(sessionLock) {
            activeSession != null && listener.isPinProtectionActive()
        }

        if (mustPreAuth) {
            // Do not hijack an existing PIN-protected session until the incoming socket proves it knows the PIN
            Log.i(TAG, "Holding incoming connection ($remote) for PIN pre-auth while active session runs")
            var promoted = false
            try {
                val reader = PacketReader(inputStream)
                var failedAttempts = 0
                while (!activeSocket.isClosed && running.get()) {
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
                                    promoteSession(session, preAuthenticated = false)
                                    promoted = true
                                    listener.onControlMessage(json, writer)
                                    break
                                } else {
                                    if (pin.isNotEmpty()) {
                                        failedAttempts++
                                        try {
                                            Thread.sleep(500L)
                                        } catch (_: InterruptedException) {
                                            break
                                        }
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
                    while (!activeSocket.isClosed && activeSession === session) {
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
                    closeSocketQuietly(activeSocket)
                }
            }
            return
        }

        promoteSession(session, preAuthenticated = false)

        try {
            val reader = PacketReader(inputStream)
            while (!activeSocket.isClosed && activeSession === session) {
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
    }

    /**
     * Reverse QR pairing: dials the Desktop QrPairingServer over TLS (pinned to the QR cert fingerprint),
     * sends `PAIR_HELLO` with the one-time token, and promotes the socket as an authenticated session.
     */
    fun connectReverse(
        hosts: List<String>,
        port: Int,
        token: String,
        expectedFingerprint: String?,
        deviceName: String
    ): Result<String> {
        if (hosts.isEmpty()) {
            return Result.failure(IllegalArgumentException("No PC host in QR code"))
        }

        var lastError: Throwable? = null
        val sslCtx = try {
            TlsHelper.createPinnedClientSslContext(expectedFingerprint)
        } catch (e: Exception) {
            return Result.failure(e)
        }

        for (host in hosts) {
            var raw: Socket? = null
            var sslSock: SSLSocket? = null
            try {
                raw = Socket().apply {
                    tcpNoDelay = true
                    sendBufferSize = 1024 * 1024
                    receiveBufferSize = 128 * 1024
                    keepAlive = true
                    connect(InetSocketAddress(host, port), REVERSE_CONNECT_TIMEOUT_MS)
                    soTimeout = 5_000
                }
                sslSock = (sslCtx.socketFactory.createSocket(raw, host, port, true) as SSLSocket).apply {
                    useClientMode = true
                    soTimeout = 5_000
                    startHandshake()
                    soTimeout = CLIENT_READ_TIMEOUT_MS
                }

                val writer = PacketWriter(BufferedOutputStream(sslSock.outputStream, 65536))
                writer.writeControl(JSONObject().apply {
                    put("op", "PAIR_HELLO")
                    put("token", token)
                    put("name", deviceName)
                })

                val session = ClientSession(sslSock, writer, host, encrypted = true)
                promoteSession(session, preAuthenticated = true)

                val acceptedSock = sslSock
                Thread({
                    try {
                        val reader = PacketReader(acceptedSock.inputStream)
                        while (!acceptedSock.isClosed && activeSession === session) {
                            val packet = reader.readPacket()
                            if (!dispatchIncomingPacket(packet, writer, host)) {
                                break
                            }
                        }
                    } catch (e: Exception) {
                        Log.i(TAG, "Reverse QR client disconnected ($host): ${e.message}")
                    } finally {
                        terminateSession(session, sendBye = false)
                    }
                }, "PhoneCam-QrClientReader").start()

                return Result.success(host)
            } catch (e: Exception) {
                closeSocketQuietly(sslSock)
                closeSocketQuietly(raw)
                lastError = e
                Log.w(TAG, "Reverse QR connect attempt to $host:$port failed: ${e.message}")
                if (hasCertificateMismatch(e)) {
                    return Result.failure(e)
                }
            }
        }

        return Result.failure(lastError ?: IOException("Could not reach PC"))
    }

    private fun hasCertificateMismatch(error: Throwable?): Boolean {
        var cur: Throwable? = error
        while (cur != null) {
            if (cur is CertificateException) return true
            if (cur.message?.contains("TLS fingerprint mismatch", ignoreCase = true) == true) return true
            cur = cur.cause
        }
        return false
    }

    private fun promoteSession(session: ClientSession, preAuthenticated: Boolean) {
        val previous: ClientSession?
        synchronized(sessionLock) {
            previous = activeSession
            activeSession = session
        }

        if (previous != null) {
            previous.disconnectNotified.set(true)
            closeSocketQuietly(previous.socket)
        }

        Log.i(TAG, "Client connected: ${session.remoteAddress} (tls=${session.encrypted}, preAuth=$preAuthenticated)")
        listener.onClientConnected(session.remoteAddress, session.encrypted, preAuthenticated)
    }

    private fun Socket.hostStringOrAddress(): String {
        val addr = inetAddress?.hostAddress
        if (!addr.isNullOrEmpty()) {
            return if (addr == "127.0.0.1" || addr == "::1") usbLabel else addr
        }
        return remoteSocketAddress?.toString()?.removePrefix("/") ?: pcLabel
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
