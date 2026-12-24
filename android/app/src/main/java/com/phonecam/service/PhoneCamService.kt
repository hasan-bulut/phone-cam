package com.phonecam.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.camera2.CameraManager
import android.os.BatteryManager
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.phonecam.MainActivity
import com.phonecam.R
import com.phonecam.camera.Camera2Controller
import com.phonecam.camera.CapabilityScanner
import com.phonecam.encoder.AudioStreamer
import com.phonecam.encoder.GlVideoSurfaceBridge
import com.phonecam.encoder.VideoEncoder
import com.phonecam.network.NsdAdvertiser
import com.phonecam.network.PacketWriter
import com.phonecam.network.StreamServer
import com.phonecam.network.StreamServerListener
import com.phonecam.network.TlsHelper
import com.phonecam.protocol.CameraSettings
import com.phonecam.protocol.DeviceCapabilities
import com.phonecam.protocol.TelemetryData
import com.phonecam.ui.ScannedPcQr
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLContext
import kotlin.math.abs

data class ServiceUiState(
    val serverRunning: Boolean = false,
    val clientConnected: Boolean = false,
    val clientAddress: String = "",
    val connectionEncrypted: Boolean = false,
    val tlsFingerprint: String = "",
    val streaming: Boolean = false,
    val wifiIp: String = "0.0.0.0",
    val port: Int = StreamServer.DEFAULT_PORT,
    val pinEnabled: Boolean = false,
    val pinCode: String = "",
    val screenDim: Boolean = false,
    val settings: CameraSettings = CameraSettings(),
    val capabilities: DeviceCapabilities? = null,
    val actualFps: Float = 0f,
    val bitrateMbps: Float = 0f,
    val batteryPercent: Int = 100,
    val batteryTempC: Float = 30f,
    val lastError: String? = null
)

class PhoneCamService : Service(), StreamServerListener {

    companion object {
        private const val TAG = "PhoneCamService"
        private const val CHANNEL_ID = "phonecam_stream_channel"
        private const val NOTIFICATION_ID = 1001
        const val ACTION_START = "com.phonecam.ACTION_START"
        const val ACTION_STOP = "com.phonecam.ACTION_STOP"
    }

    inner class LocalBinder : Binder() {
        fun getService(): PhoneCamService = this@PhoneCamService
    }

    private val binder = LocalBinder()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    private val _uiState = MutableStateFlow(ServiceUiState())
    val uiState: StateFlow<ServiceUiState> = _uiState.asStateFlow()

    private lateinit var capabilityScanner: CapabilityScanner
    private lateinit var cameraController: Camera2Controller
    private lateinit var nsdAdvertiser: NsdAdvertiser
    private lateinit var sysCameraManager: CameraManager
    private lateinit var tlsHelper: TlsHelper
    private var streamServer: StreamServer? = null

    @Volatile
    private var serverSslContext: SSLContext? = null

    @Volatile
    private var serverTlsFingerprint: String = ""

    private var videoEncoder: VideoEncoder? = null
    private var glSurfaceBridge: GlVideoSurfaceBridge? = null
    private var audioStreamer: AudioStreamer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var telemetryJob: Job? = null
    private var standaloneTorchCameraId: String? = null

    @Volatile
    private var authenticated = false

    private val secureRandom = SecureRandom()
    private val failedPinAttempts = AtomicInteger(0)
    private val sessionGen = AtomicLong(0L)
    private val controlExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "PhoneCam-ControlExec").apply { isDaemon = true }
    }

    @Volatile
    private var activeFgsType = 0

    private val streamLock = Any()
    private val serverInitLock = Any()
    private val scanLock = Any()

    override fun onCreate() {
        super.onCreate()
        sysCameraManager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        capabilityScanner = CapabilityScanner(this)
        nsdAdvertiser = NsdAdvertiser(this)
        tlsHelper = TlsHelper(this)
        cameraController = Camera2Controller(this) { code, msg ->
            sendError(code, msg)
            _uiState.update { it.copy(lastError = msg) }
            if (code == "CAMERA_DISCONNECTED" || code == "CAMERA_OPEN_ERROR") {
                val gen = sessionGen.get()
                controlExecutor.execute {
                    if (sessionGen.get() != gen) return@execute
                    synchronized(streamLock) {
                        if (videoEncoder != null) {
                            stopVideoLocked()
                            val nowStreaming = audioStreamer != null
                            if (!nowStreaming) releaseWakeLock()
                            _uiState.update {
                                it.copy(
                                    streaming = nowStreaming,
                                    actualFps = 0f,
                                    bitrateMbps = 0f
                                )
                            }
                            updateStreamNotification(_uiState.value.settings, nowStreaming)
                            sendStateSync()
                        }
                    }
                }
            }
        }
        createNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder = binder

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopEverything()
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                if (!startForegroundCompat(getString(R.string.notif_ready))) {
                    Log.w(TAG, "Cannot start foreground service without camera/mic permissions on Android 14+")
                    stopSelf()
                    return START_NOT_STICKY
                }
                ensureServerStarted()
            }
        }
        return START_STICKY
    }

    private fun computeGrantedFgsType(): Int {
        var fgsType = 0
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
        }
        return fgsType
    }

    private fun startForegroundCompat(text: String): Boolean {
        val notification = buildNotification(text)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val fgsType = computeGrantedFgsType()
                if (fgsType != 0) {
                    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
                    activeFgsType = fgsType
                    true
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    false
                } else {
                    startForeground(NOTIFICATION_ID, notification)
                    true
                }
            } else {
                startForeground(NOTIFICATION_ID, notification)
                true
            }
        } catch (e: Exception) {
            Log.e(TAG, "startForegroundCompat failed: ${e.message}", e)
            false
        }
    }

    private fun refreshForegroundTypeIfNeeded(statusText: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val grantedType = computeGrantedFgsType()
            if (grantedType != 0 && (grantedType and activeFgsType.inv()) != 0) {
                startForegroundCompat(statusText)
            }
        }
    }

    fun ensureServerStarted() {
        synchronized(serverInitLock) {
            if (_uiState.value.serverRunning) return

            streamServer?.stop()
            streamServer = null

            val ip = detectLocalIpv4()
            _uiState.update {
                it.copy(
                    wifiIp = ip,
                    serverRunning = true,
                    lastError = null
                )
            }

            val server = StreamServer(
                port = StreamServer.DEFAULT_PORT,
                listener = this,
                sslContextProvider = { ensureServerTlsContext() },
                usbLabel = getString(R.string.remote_usb),
                pcLabel = getString(R.string.remote_pc)
            )
            streamServer = server
            server.start()

            // Run TLS key loading + Camera2/MediaCodec probing off the main thread to prevent ANR on launch
            scope.launch(Dispatchers.IO) {
                ensureServerTlsContext()
                val caps = getOrScanCapabilities()
                if (_uiState.value.serverRunning) {
                    nsdAdvertiser.start(
                        port = StreamServer.DEFAULT_PORT,
                        displayName = caps.device.displayName,
                        pinRequired = _uiState.value.pinEnabled,
                        tlsFingerprint = serverTlsFingerprint.ifEmpty { null }
                    )
                }
            }

            startTelemetryLoop()
        }
    }

    private fun ensureServerTlsContext(): SSLContext? {
        serverSslContext?.let { return it }
        val pair = tlsHelper.getOrCreateServerTls() ?: return null
        serverSslContext = pair.first
        serverTlsFingerprint = pair.second
        _uiState.update { it.copy(tlsFingerprint = pair.second.take(16)) }
        return pair.first
    }

    fun prepareForQrScanner(onReady: () -> Unit) {
        if (!_uiState.value.streaming && videoEncoder == null) {
            onReady()
            return
        }
        scope.launch(Dispatchers.IO) {
            synchronized(streamLock) {
                if (videoEncoder != null) {
                    stopVideoLocked()
                    val nowStreaming = audioStreamer != null
                    if (!nowStreaming) releaseWakeLock()
                    _uiState.update {
                        it.copy(
                            streaming = nowStreaming,
                            actualFps = 0f,
                            bitrateMbps = 0f
                        )
                    }
                    updateStreamNotification(_uiState.value.settings, nowStreaming)
                    sendStateSync()
                }
            }
            withContext(Dispatchers.Main) {
                onReady()
            }
        }
    }

    fun connectByQr(qr: ScannedPcQr) {
        ensureServerStarted()
        val srv = streamServer ?: return
        _uiState.update { it.copy(lastError = null) }
        scope.launch(Dispatchers.IO) {
            val caps = getOrScanCapabilities()
            val deviceName = caps.device.displayName.ifBlank { Build.MODEL }
            val result = srv.connectReverse(
                hosts = qr.hosts,
                port = qr.port,
                token = qr.token,
                expectedFingerprint = qr.certFingerprint,
                deviceName = deviceName
            )
            result.onFailure { err ->
                val isCertMismatch = isCertificateMismatch(err)
                val msg = if (isCertMismatch) {
                    getString(R.string.err_qr_tls_mismatch)
                } else {
                    getString(R.string.err_qr_connect_failed, qr.primaryHost)
                }
                Log.w(TAG, "QR reverse connect failed: ${err.message}")
                _uiState.update { it.copy(lastError = msg) }
            }
        }
    }

    private fun isCertificateMismatch(err: Throwable?): Boolean {
        var cur: Throwable? = err
        while (cur != null) {
            if (cur is CertificateException) return true
            if (cur.message?.contains("TLS fingerprint mismatch", ignoreCase = true) == true) return true
            cur = cur.cause
        }
        return false
    }

    fun refreshNetworkInfo() {
        val ip = detectLocalIpv4()
        _uiState.update { it.copy(wifiIp = ip) }
    }

    private fun generateSecurePin(): String {
        return String.format(Locale.US, "%06d", secureRandom.nextInt(1_000_000))
    }

    override fun isPinProtectionActive(): Boolean {
        val st = _uiState.value
        return st.pinEnabled && st.pinCode.isNotEmpty()
    }

    override fun verifyPin(pin: String): Boolean {
        val st = _uiState.value
        if (!st.pinEnabled) return true
        if (st.pinCode.isEmpty() || pin.isEmpty()) return false
        return MessageDigest.isEqual(
            pin.toByteArray(StandardCharsets.UTF_8),
            st.pinCode.toByteArray(StandardCharsets.UTF_8)
        )
    }

    fun setPinEnabled(enabled: Boolean) {
        val code = if (enabled) {
            _uiState.value.pinCode.ifEmpty { generateSecurePin() }
        } else ""

        _uiState.update { it.copy(pinEnabled = enabled, pinCode = code) }
        val caps = _uiState.value.capabilities
        if (_uiState.value.serverRunning && caps != null) {
            nsdAdvertiser.start(
                StreamServer.DEFAULT_PORT,
                caps.device.displayName,
                enabled,
                serverTlsFingerprint.ifEmpty { null }
            )
        }
    }

    fun regeneratePin() {
        val code = generateSecurePin()
        _uiState.update { it.copy(pinEnabled = true, pinCode = code) }
        val caps = _uiState.value.capabilities
        if (_uiState.value.serverRunning && caps != null) {
            nsdAdvertiser.start(
                StreamServer.DEFAULT_PORT,
                caps.device.displayName,
                true,
                serverTlsFingerprint.ifEmpty { null }
            )
        }
    }

    fun setScreenDim(dim: Boolean) {
        _uiState.update { it.copy(screenDim = dim, settings = it.settings.copy(screenDim = dim)) }
        sendStateSync()
    }

    fun disconnectClient() {
        streamServer?.disconnectClient()
    }

    override fun onServerError(port: Int, message: String) {
        nsdAdvertiser.stop()
        _uiState.update {
            it.copy(
                serverRunning = false,
                lastError = getString(R.string.err_server_start, port, message)
            )
        }
    }

    override fun onClientConnected(remoteAddress: String, encrypted: Boolean, preAuthenticated: Boolean) {
        sessionGen.incrementAndGet()
        failedPinAttempts.set(0)
        authenticated = false
        // Always stop any leftover stream from a superseded TCP session before greeting the new client
        stopStreamingInternal()
        authenticated = preAuthenticated || !_uiState.value.pinEnabled
        _uiState.update {
            it.copy(
                clientConnected = true,
                clientAddress = remoteAddress,
                connectionEncrypted = encrypted,
                streaming = false,
                actualFps = 0f,
                bitrateMbps = 0f,
                lastError = null
            )
        }
        updateNotification(getString(R.string.notif_connected, remoteAddress))
    }

    override fun onClientDisconnected() {
        sessionGen.incrementAndGet()
        authenticated = false
        stopStreamingInternal()
        _uiState.update {
            it.copy(
                clientConnected = false,
                clientAddress = "",
                connectionEncrypted = false,
                streaming = false,
                actualFps = 0f,
                bitrateMbps = 0f
            )
        }
        updateNotification(getString(R.string.notif_ready))
    }

    override fun onControlMessage(json: JSONObject, writer: PacketWriter) {
        val op = json.optString("op", "")
        val gen = sessionGen.get()
        when (op) {
            "HELLO" -> handleHello(json, writer)
            "START_STREAM" -> {
                if (!authenticated) return
                val settingsObj = json.optJSONObject("settings")
                controlExecutor.execute {
                    if (sessionGen.get() != gen || !authenticated) return@execute
                    val nextSettings = if (settingsObj != null) {
                        _uiState.value.settings.merge(settingsObj)
                    } else {
                        _uiState.value.settings
                    }
                    startStreamingInternal(nextSettings)
                }
            }
            "SET_PARAMS" -> {
                if (!authenticated) return
                val paramsObj = json.optJSONObject("params") ?: return
                controlExecutor.execute {
                    if (sessionGen.get() != gen || !authenticated) return@execute
                    applySettingsUpdate(paramsObj)
                }
            }
            "TAP_FOCUS" -> {
                if (!authenticated) return
                val x = json.optDouble("x", 0.5).toFloat()
                val y = json.optDouble("y", 0.5).toFloat()
                cameraController.triggerTapFocus(x, y)
            }
            "REQUEST_KEYFRAME" -> {
                if (!authenticated) return
                controlExecutor.execute {
                    if (sessionGen.get() != gen || !authenticated) return@execute
                    videoEncoder?.requestKeyframe()
                }
            }
            "STOP_STREAM" -> {
                if (!authenticated) return
                controlExecutor.execute {
                    if (sessionGen.get() != gen) return@execute
                    stopStreamingInternal()
                    sendStateSync()
                }
            }
        }
    }

    private fun getOrScanCapabilities(): DeviceCapabilities {
        _uiState.value.capabilities?.let { return it }
        synchronized(scanLock) {
            _uiState.value.capabilities?.let { return it }
            val scanned = capabilityScanner.scan()
            val defaults = CameraSettings.defaultFor(scanned)
            _uiState.update {
                if (it.capabilities == null) it.copy(capabilities = scanned, settings = defaults)
                else it
            }
            return _uiState.value.capabilities ?: scanned
        }
    }

    private fun handleHello(json: JSONObject, writer: PacketWriter) {
        val state = _uiState.value
        if (!authenticated && state.pinEnabled) {
            val providedPin = json.optString("pin", "")
            if (!verifyPin(providedPin)) {
                authenticated = false
                if (providedPin.isNotEmpty()) {
                    val attempts = failedPinAttempts.incrementAndGet()
                    try {
                        Thread.sleep(500L)
                    } catch (_: InterruptedException) {
                    }
                    writer.writeControl(JSONObject().apply {
                        put("op", "AUTH_REQUIRED")
                        put("reason", "PIN_INVALID")
                    })
                    if (attempts >= 5) {
                        Log.w(TAG, "Disconnecting client after $attempts failed PIN attempts")
                        streamServer?.disconnectClient()
                    }
                    return
                }
                writer.writeControl(JSONObject().apply {
                    put("op", "AUTH_REQUIRED")
                    put("reason", "PIN_REQUIRED")
                })
                return
            }
        }
        failedPinAttempts.set(0)
        authenticated = true
        val caps = getOrScanCapabilities()
        writer.writeControl(caps.toCapabilitiesMessage(_uiState.value.settings))
    }

    private fun applySettingsUpdate(paramsObj: JSONObject) {
        synchronized(streamLock) {
            val prev = _uiState.value.settings
            val next = sanitizeSettings(prev.merge(paramsObj))
            _uiState.update { it.copy(settings = next, screenDim = next.screenDim) }

            val wasActive = _uiState.value.streaming || videoEncoder != null || audioStreamer != null
            if (!wasActive) {
                applyStandaloneTorch(next)
                sendStateSync()
                return
            }

            if (prev.videoEnabled != next.videoEnabled) {
                if (next.videoEnabled) {
                    clearStandaloneTorch()
                    startVideoLocked(next)
                } else {
                    stopVideoLocked()
                    applyStandaloneTorch(next)
                }
            } else if (next.videoEnabled && prev.requiresVideoReconfigure(next)) {
                stopVideoLocked()
                startVideoLocked(next)
            } else if (next.videoEnabled) {
                if (prev.bitrateMbps != next.bitrateMbps) {
                    videoEncoder?.updateBitrate(next.bitrateMbps)
                }
                cameraController.applyLiveSettings(next)
            } else {
                // Camera video is off: support standalone torch + API 33+ torch strength levels via CameraManager!
                applyStandaloneTorch(next)
            }

            if (prev.requiresAudioReconfigure(next)) {
                restartAudioLocked(next)
            }

            val nowStreaming = videoEncoder != null || audioStreamer != null
            if (nowStreaming) acquireWakeLock() else releaseWakeLock()

            _uiState.update {
                it.copy(
                    streaming = nowStreaming,
                    settings = next,
                    screenDim = next.screenDim,
                    actualFps = if (videoEncoder == null) 0f else it.actualFps,
                    bitrateMbps = if (videoEncoder == null) 0f else it.bitrateMbps
                )
            }
            updateStreamNotification(next, nowStreaming)
            sendStateSync()
        }
    }

    private fun applyStandaloneTorch(settings: CameraSettings) {
        val caps = _uiState.value.capabilities ?: return
        val cam = caps.cameras.firstOrNull { it.id == settings.cameraId }
        if (cam == null || !cam.flash.supported || !settings.torchEnabled) {
            clearStandaloneTorch()
            return
        }
        val targetTorchCamId = cam.parentLogicalId ?: cam.id.substringBefore(":phys:")
        if (standaloneTorchCameraId != null && standaloneTorchCameraId != targetTorchCamId) {
            clearStandaloneTorch()
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && cam.flash.strengthControlSupported) {
                val level = settings.torchStrength.coerceIn(1, cam.flash.maxStrength)
                sysCameraManager.turnOnTorchWithStrengthLevel(targetTorchCamId, level)
            } else {
                sysCameraManager.setTorchMode(targetTorchCamId, true)
            }
            standaloneTorchCameraId = targetTorchCamId
        } catch (e: Exception) {
            Log.w(TAG, "Standalone torch control failed ($targetTorchCamId): ${e.message}")
        }
    }

    private fun clearStandaloneTorch() {
        val prevId = standaloneTorchCameraId ?: return
        standaloneTorchCameraId = null
        try {
            sysCameraManager.setTorchMode(prevId, false)
        } catch (_: Exception) {
        }
    }

    private fun startStreamingInternal(requested: CameraSettings) {
        synchronized(streamLock) {
            stopStreamingInternal()

            val settings = sanitizeSettings(requested)
            refreshForegroundTypeIfNeeded(getString(R.string.notif_active))
            if (settings.videoEnabled) {
                startVideoLocked(settings)
            } else {
                applyStandaloneTorch(settings)
            }
            restartAudioLocked(settings)

            val nowStreaming = videoEncoder != null || audioStreamer != null
            if (nowStreaming) {
                acquireWakeLock()
            } else {
                releaseWakeLock()
            }

            _uiState.update {
                it.copy(
                    streaming = nowStreaming,
                    settings = settings,
                    screenDim = settings.screenDim,
                    lastError = null
                )
            }
            updateStreamNotification(settings, nowStreaming)
            sendStateSync()
        }
    }

    private fun startVideoLocked(settings: CameraSettings) {
        stopVideoLocked()
        val caps = _uiState.value.capabilities ?: return
        val camCap = caps.cameras.firstOrNull { it.id == settings.cameraId }
            ?: caps.cameras.firstOrNull()
            ?: run {
                sendError("NO_CAMERA", getString(R.string.err_no_camera))
                return
            }

        try {
            val enc = VideoEncoder(
                width = settings.width,
                height = settings.height,
                fps = settings.fps,
                codecKey = settings.codec,
                bitrateMbps = settings.bitrateMbps,
                onPacket = { flags, tsUs, data, len ->
                    if (authenticated) {
                        streamServer?.sendVideo(flags, tsUs, data, len)
                    }
                },
                onError = { msg ->
                    sendError("ENCODER_ERROR", msg)
                    _uiState.update { it.copy(lastError = msg) }
                    val gen = sessionGen.get()
                    controlExecutor.execute {
                        if (sessionGen.get() != gen) return@execute
                        synchronized(streamLock) {
                            if (videoEncoder != null) {
                                stopVideoLocked()
                                val nowStreaming = audioStreamer != null
                                if (!nowStreaming) releaseWakeLock()
                                _uiState.update {
                                    it.copy(
                                        streaming = nowStreaming,
                                        actualFps = 0f,
                                        bitrateMbps = 0f
                                    )
                                }
                                updateStreamNotification(_uiState.value.settings, nowStreaming)
                                sendStateSync()
                            }
                        }
                    }
                }
            )
            val encSurface = enc.start()
            videoEncoder = enc

            val useDirectSurface = cameraController.prefersDirectEncoderSurface(settings)
            var camSurface = encSurface
            var zoomCb: ((Float) -> Unit)? = null
            var directFallback: (() -> List<android.view.Surface>)? = null

            if (!useDirectSurface) {
                try {
                    val bridge = GlVideoSurfaceBridge(settings.width, settings.height, settings.fps, encSurface)
                    camSurface = bridge.start()
                    glSurfaceBridge = bridge
                    zoomCb = { z -> bridge.setZoom(z) }
                    directFallback = {
                        glSurfaceBridge?.release()
                        glSurfaceBridge = null
                        listOf(encSurface)
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "GL surface bridge unavailable (${e.message}), falling back to direct encoder surface")
                    glSurfaceBridge?.release()
                    glSurfaceBridge = null
                    camSurface = encSurface
                }
            }

            val opened = cameraController.openAndStart(
                settings = settings,
                capability = camCap,
                surfaces = listOf(camSurface),
                onGpuZoom = zoomCb,
                acquireDirectFallbackSurfaces = directFallback
            )
            if (!opened) {
                stopVideoLocked()
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to start video: ${e.message}", e)
            sendError("STREAM_START_FAILED", e.message ?: getString(R.string.err_stream_start))
            stopVideoLocked()
        }
    }

    private fun stopVideoLocked() {
        cameraController.closeCamera()
        glSurfaceBridge?.release()
        glSurfaceBridge = null
        videoEncoder?.stop()
        videoEncoder = null
    }

    private fun updateStreamNotification(settings: CameraSettings, nowStreaming: Boolean) {
        val text = when {
            videoEncoder != null -> getString(R.string.notif_streaming_video, settings.width, settings.height, settings.fps)
            audioStreamer != null -> getString(R.string.notif_streaming_audio)
            nowStreaming -> getString(R.string.notif_active)
            _uiState.value.clientConnected -> getString(R.string.notif_connected_simple)
            else -> getString(R.string.notif_ready)
        }
        updateNotification(text)
    }

    private fun restartAudioLocked(settings: CameraSettings) {
        audioStreamer?.stop()
        audioStreamer = null

        if (settings.audioEnabled) {
            val hasAudioPerm = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.RECORD_AUDIO
            ) == PackageManager.PERMISSION_GRANTED
            if (!hasAudioPerm) {
                Log.w(TAG, "RECORD_AUDIO permission not granted; skipping audio stream")
                sendError("AUDIO_PERMISSION_DENIED", getString(R.string.err_audio_permission))
                return
            }
            refreshForegroundTypeIfNeeded(getString(R.string.notif_mic_active))
            val streamer = AudioStreamer(
                sourceKey = settings.audioSource,
                channels = settings.audioChannels,
                onAudioPacket = { flags, tsUs, data, len ->
                    if (authenticated) {
                        streamServer?.sendAudio(flags, tsUs, data, len)
                    }
                }
            )
            if (streamer.start()) {
                audioStreamer = streamer
            } else {
                Log.w(TAG, "AudioStreamer could not start")
                sendError("AUDIO_START_FAILED", getString(R.string.err_audio_start))
            }
        }
    }

    private fun stopStreamingInternal() {
        synchronized(streamLock) {
            clearStandaloneTorch()
            audioStreamer?.stop()
            audioStreamer = null

            stopVideoLocked()

            releaseWakeLock()
            _uiState.update { it.copy(streaming = false, actualFps = 0f, bitrateMbps = 0f) }
        }
    }

    /**
     * Clamp incoming settings against the connected camera's true hardware capabilities.
     * Preserves requested FPS (e.g. 4K 60fps) by automatically promoting codec (e.g. h264 -> hevc) when needed!
     */
    private fun sanitizeSettings(raw: CameraSettings): CameraSettings {
        val caps = _uiState.value.capabilities ?: return raw
        val cam = caps.cameras.firstOrNull { it.id == raw.cameraId }
            ?: caps.cameras.firstOrNull()
            ?: return raw

        val profile = cam.videoProfiles.firstOrNull { it.width == raw.width && it.height == raw.height }
            ?: cam.videoProfiles.firstOrNull()
        val width = profile?.width ?: raw.width
        val height = profile?.height ?: raw.height

        // 1) Resolve FPS against ALL codecs supported by this resolution first so 4K60 is never downgraded to 4K30!
        val allProfileFps = profile?.fpsList?.takeIf { it.isNotEmpty() } ?: listOf(30)
        val fps = if (allProfileFps.contains(raw.fps)) {
            raw.fps
        } else {
            allProfileFps.minByOrNull { abs(it - raw.fps) } ?: 30
        }

        // 2) Keep requested codec if it supports `fps`; otherwise auto-promote to a codec (e.g. HEVC) that supports `fps`!
        val codec = when {
            profile == null -> raw.codec
            profile.codecs.contains(raw.codec) && profile.fpsForCodec(raw.codec).contains(fps) -> raw.codec
            else -> profile.codecs.firstOrNull { profile.fpsForCodec(it).contains(fps) }
                ?: profile.codecs.firstOrNull()
                ?: "h264"
        }

        val focusMode = if (raw.focusMode == "manual" && cam.focus.manualSupported) "manual" else "auto"
        val exposureMode = if (raw.exposureMode == "manual" && cam.exposure.manualSupported) "manual" else "auto"
        val awbMode = when {
            raw.awbMode == "manual" && cam.whiteBalance.manualKelvinSupported -> "manual"
            cam.whiteBalance.modes.contains(raw.awbMode) -> raw.awbMode
            else -> cam.whiteBalance.modes.firstOrNull() ?: "auto"
        }
        val aperture = if (cam.apertures.isNotEmpty()) {
            if (raw.aperture > 0f) {
                cam.apertures.minByOrNull { abs(it - raw.aperture) } ?: cam.apertures.first()
            } else {
                cam.apertures.first()
            }
        } else 0f

        return raw.copy(
            cameraId = cam.id,
            width = width,
            height = height,
            fps = fps,
            codec = codec,
            bitrateMbps = raw.bitrateMbps.coerceIn(1f, 160f),
            zoom = raw.zoom.coerceIn(cam.zoom.min, cam.zoom.max),
            focusMode = focusMode,
            afLock = raw.afLock && cam.focus.autoSupported,
            exposureMode = exposureMode,
            evCompensation = if (cam.exposure.compensationSupported) {
                raw.evCompensation.coerceIn(cam.exposure.evMin, cam.exposure.evMax)
            } else 0,
            aeLock = raw.aeLock && cam.exposure.aeLockSupported,
            iso = raw.iso.coerceIn(cam.exposure.isoMin, cam.exposure.isoMax),
            exposureTimeNs = raw.exposureTimeNs.coerceIn(
                cam.exposure.exposureTimeNsMin,
                cam.exposure.exposureTimeNsMax
            ),
            awbMode = awbMode,
            awbLock = raw.awbLock && cam.whiteBalance.awbLockSupported && awbMode != "manual",
            aperture = aperture,
            stabilizationEnabled = raw.stabilizationEnabled && cam.stabilization.anySupported,
            manualFocusDistance = raw.manualFocusDistance.coerceIn(0f, cam.focus.minFocusDistance.coerceAtLeast(0f)),
            torchEnabled = raw.torchEnabled && cam.flash.supported,
            torchStrength = raw.torchStrength.coerceIn(1, cam.flash.maxStrength.coerceAtLeast(1))
        )
    }

    private fun startTelemetryLoop() {
        telemetryJob?.cancel()
        telemetryJob = scope.launch {
            var tickCount = 0
            while (isActive) {
                delay(1000)
                tickCount++
                if (tickCount % 5 == 0) {
                    val latestIp = detectLocalIpv4()
                    val prevIp = _uiState.value.wifiIp
                    if (latestIp != prevIp) {
                        _uiState.update { it.copy(wifiIp = latestIp) }
                        val caps = _uiState.value.capabilities
                        if (_uiState.value.serverRunning && caps != null && latestIp != "0.0.0.0") {
                            nsdAdvertiser.start(
                                port = StreamServer.DEFAULT_PORT,
                                displayName = caps.device.displayName,
                                pinRequired = _uiState.value.pinEnabled,
                                tlsFingerprint = serverTlsFingerprint.ifEmpty { null }
                            )
                        }
                    }
                }
                val (batteryPct, charging, tempC) = readBatteryInfo()
                val (frames, bytes, dropped) = videoEncoder?.consumeTelemetry() ?: Triple(0, 0L, 0)
                val fps = frames.toFloat()
                val mbps = (bytes * 8.0 / 1_000_000.0).toFloat()

                _uiState.update {
                    it.copy(
                        actualFps = fps,
                        bitrateMbps = mbps,
                        batteryPercent = batteryPct,
                        batteryTempC = tempC
                    )
                }

                if (_uiState.value.clientConnected && authenticated) {
                    val telemetry = TelemetryData(
                        actualFps = fps,
                        bitrateMbps = mbps,
                        batteryPercent = batteryPct,
                        batteryCharging = charging,
                        batteryTempC = tempC,
                        activeIso = cameraController.lastActiveIso,
                        activeExposureTimeNs = cameraController.lastActiveExposureTimeNs,
                        afState = cameraController.lastAfState,
                        droppedFrames = dropped
                    )
                    streamServer?.sendControl(telemetry.toJson())
                }
            }
        }
    }

    private fun readBatteryInfo(): Triple<Int, Boolean, Float> {
        val intent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else 100
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
        val tempTenths = intent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, 300) ?: 300
        return Triple(pct, charging, tempTenths / 10.0f)
    }

    private fun sendStateSync() {
        if (!authenticated) return
        val state = _uiState.value
        streamServer?.sendControl(JSONObject().apply {
            put("op", "STATE_SYNC")
            put("streaming", state.streaming)
            put("settings", state.settings.toJson())
        })
    }

    private fun sendError(code: String, message: String) {
        if (!authenticated) return
        streamServer?.sendControl(JSONObject().apply {
            put("op", "ERROR")
            put("code", code)
            put("message", message)
        })
    }

    private fun isPrivateLanIpv4(addr: Inet4Address): Boolean {
        val b = addr.address
        if (b.size != 4) return false
        val b0 = b[0].toInt() and 0xFF
        val b1 = b[1].toInt() and 0xFF
        return b0 == 10 ||
            (b0 == 172 && b1 in 16..31) ||
            (b0 == 192 && b1 == 168)
    }

    private fun detectLocalIpv4(): String {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return "0.0.0.0"
            var privateFallback: String? = null
            for (ni in interfaces) {
                if (!ni.isUp || ni.isLoopback || ni.isVirtual) continue
                val name = ni.name.lowercase(Locale.US)
                // Skip cellular data, VPN tunnels, and dummy interfaces
                if (name.startsWith("rmnet") || name.startsWith("ccmni") || name.startsWith("pdp") ||
                    name.startsWith("wwan") || name.startsWith("tun") || name.startsWith("tap") ||
                    name.startsWith("ppp") || name.startsWith("dummy")
                ) continue

                for (addr in ni.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress && !addr.isLinkLocalAddress) {
                        val host = addr.hostAddress ?: continue
                        if (name.startsWith("wlan") || name.startsWith("ap") || name.startsWith("eth")) {
                            return host
                        }
                        if (privateFallback == null && isPrivateLanIpv4(addr)) {
                            privateFallback = host
                        }
                    }
                }
            }
            return privateFallback ?: "0.0.0.0"
        } catch (_: Exception) {
            return "0.0.0.0"
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PhoneCam::StreamingLock").apply {
            acquire(6 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                getString(R.string.notif_channel_name),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = getString(R.string.notif_channel_desc)
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java)
        val pendingOpen = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = Intent(this, PhoneCamService::class.java).apply { action = ACTION_STOP }
        val pendingStop = PendingIntent.getService(
            this, 1, stopIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .setContentIntent(pendingOpen)
            .addAction(android.R.drawable.ic_media_pause, getString(R.string.notif_stop_action), pendingStop)
            .build()
    }

    private fun updateNotification(text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.notify(NOTIFICATION_ID, buildNotification(text))
    }

    private fun stopEverything() {
        telemetryJob?.cancel()
        stopStreamingInternal()
        nsdAdvertiser.stop()
        streamServer?.stop()
        streamServer = null
        _uiState.update { it.copy(serverRunning = false, clientConnected = false, streaming = false) }
    }

    override fun onDestroy() {
        stopEverything()
        controlExecutor.shutdownNow()
        cameraController.release()
        scope.cancel()
        super.onDestroy()
    }
}
