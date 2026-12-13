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
import com.phonecam.camera.Camera2Controller
import com.phonecam.camera.CapabilityScanner
import com.phonecam.encoder.AudioStreamer
import com.phonecam.encoder.VideoEncoder
import com.phonecam.network.NsdAdvertiser
import com.phonecam.network.PacketWriter
import com.phonecam.network.StreamServer
import com.phonecam.network.StreamServerListener
import com.phonecam.protocol.CameraSettings
import com.phonecam.protocol.DeviceCapabilities
import com.phonecam.protocol.TelemetryData
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.Locale
import kotlin.random.Random

data class ServiceUiState(
    val serverRunning: Boolean = false,
    val clientConnected: Boolean = false,
    val clientAddress: String = "",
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
    val connectingQrTarget: String? = null,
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
    private var streamServer: StreamServer? = null

    private var videoEncoder: VideoEncoder? = null
    private var audioStreamer: AudioStreamer? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var telemetryJob: Job? = null

    @Volatile
    private var authenticated = false

    private val streamLock = Any()

    override fun onCreate() {
        super.onCreate()
        capabilityScanner = CapabilityScanner(this)
        nsdAdvertiser = NsdAdvertiser(this)
        cameraController = Camera2Controller(this) { code, msg ->
            sendError(code, msg)
            _uiState.update { it.copy(lastError = msg) }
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
                startForegroundCompat("PhoneCam hazır — bağlantı bekleniyor")
                ensureServerStarted()
            }
        }
        return START_STICKY
    }

    private fun startForegroundCompat(text: String) {
        val notification = buildNotification(text)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            var fgsType = 0
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
            }
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                fgsType = fgsType or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            }
            if (fgsType != 0) {
                ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, fgsType)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    fun ensureServerStarted() {
        if (_uiState.value.serverRunning) return

        val caps = capabilityScanner.scan()
        val defaults = CameraSettings.defaultFor(caps)
        val ip = detectLocalIpv4()

        _uiState.update {
            it.copy(
                capabilities = caps,
                settings = defaults,
                wifiIp = ip,
                serverRunning = true,
                lastError = null
            )
        }

        val server = StreamServer(StreamServer.DEFAULT_PORT, this)
        streamServer = server
        server.start()

        nsdAdvertiser.start(
            port = StreamServer.DEFAULT_PORT,
            displayName = caps.device.displayName,
            pinRequired = _uiState.value.pinEnabled
        )

        startTelemetryLoop()
    }

    fun refreshNetworkInfo() {
        val ip = detectLocalIpv4()
        _uiState.update { it.copy(wifiIp = ip) }
    }

    fun setPinEnabled(enabled: Boolean) {
        val code = if (enabled) {
            _uiState.value.pinCode.ifEmpty { String.format(Locale.US, "%06d", Random.nextInt(0, 1_000_000)) }
        } else ""

        _uiState.update { it.copy(pinEnabled = enabled, pinCode = code) }
        val caps = _uiState.value.capabilities
        if (_uiState.value.serverRunning && caps != null) {
            nsdAdvertiser.start(StreamServer.DEFAULT_PORT, caps.device.displayName, enabled)
        }
    }

    fun regeneratePin() {
        val code = String.format(Locale.US, "%06d", Random.nextInt(0, 1_000_000))
        _uiState.update { it.copy(pinEnabled = true, pinCode = code) }
        val caps = _uiState.value.capabilities
        if (_uiState.value.serverRunning && caps != null) {
            nsdAdvertiser.start(StreamServer.DEFAULT_PORT, caps.device.displayName, true)
        }
    }

    fun setScreenDim(dim: Boolean) {
        val updated = _uiState.value.settings.copy(screenDim = dim)
        _uiState.update { it.copy(screenDim = dim, settings = updated) }
        sendStateSync()
    }

    fun prepareForQrScan() {
        streamServer?.disconnectClient()
        stopStreamingInternal()
    }

    fun connectViaPcQr(hosts: List<String>, port: Int, token: String) {
        ensureServerStarted()
        val displayName = _uiState.value.capabilities?.device?.displayName ?: Build.MODEL
        val label = hosts.firstOrNull().orEmpty()
        _uiState.update { it.copy(connectingQrTarget = "$label:$port", lastError = null) }
        streamServer?.connectToPc(hosts, port, token, displayName) { errMsg ->
            _uiState.update {
                it.copy(
                    connectingQrTarget = null,
                    lastError = "$errMsg — PC ve telefonun aynı Wi-Fi ağında olduğundan, PC'de doğru ağ IP'sinin seçili olduğundan ve Windows Güvenlik Duvarı izninin verildiğinden emin olun."
                )
            }
        }
    }

    fun disconnectClient() {
        streamServer?.disconnectClient()
    }

    override fun onServerError(message: String) {
        _uiState.update { it.copy(serverRunning = false, lastError = message) }
    }

    override fun onClientConnected(remoteAddress: String, trustedViaQr: Boolean) {
        authenticated = trustedViaQr || !_uiState.value.pinEnabled
        _uiState.update {
            it.copy(
                clientConnected = true,
                clientAddress = remoteAddress,
                connectingQrTarget = null,
                lastError = null
            )
        }
        updateNotification("PC bağlandı ($remoteAddress)")
    }

    override fun onClientDisconnected() {
        authenticated = false
        stopStreamingInternal()
        _uiState.update {
            it.copy(
                clientConnected = false,
                clientAddress = "",
                connectingQrTarget = null,
                streaming = false,
                actualFps = 0f,
                bitrateMbps = 0f
            )
        }
        updateNotification("PhoneCam hazır — bağlantı bekleniyor")
    }

    override fun onControlMessage(json: JSONObject, writer: PacketWriter) {
        val op = json.optString("op", "")
        when (op) {
            "HELLO" -> handleHello(json, writer)
            "START_STREAM" -> {
                if (!authenticated) return
                val settingsObj = json.optJSONObject("settings")
                val nextSettings = if (settingsObj != null) {
                    _uiState.value.settings.merge(settingsObj)
                } else {
                    _uiState.value.settings
                }
                startStreamingInternal(nextSettings)
            }
            "SET_PARAMS" -> {
                if (!authenticated) return
                val paramsObj = json.optJSONObject("params") ?: return
                applySettingsUpdate(paramsObj)
            }
            "TAP_FOCUS" -> {
                if (!authenticated) return
                val x = json.optDouble("x", 0.5).toFloat()
                val y = json.optDouble("y", 0.5).toFloat()
                cameraController.triggerTapFocus(x, y)
            }
            "REQUEST_KEYFRAME" -> {
                if (!authenticated) return
                videoEncoder?.requestKeyframe()
            }
            "STOP_STREAM" -> {
                if (!authenticated) return
                stopStreamingInternal()
                sendStateSync()
            }
        }
    }

    private fun handleHello(json: JSONObject, writer: PacketWriter) {
        val state = _uiState.value
        if (!authenticated && state.pinEnabled) {
            val providedPin = json.optString("pin", "")
            if (providedPin != state.pinCode) {
                authenticated = false
                writer.writeControl(JSONObject().apply {
                    put("op", "AUTH_REQUIRED")
                    put("reason", if (providedPin.isEmpty()) "PIN_REQUIRED" else "PIN_INVALID")
                })
                return
            }
        }
        authenticated = true
        val caps = state.capabilities ?: capabilityScanner.scan().also { scanned ->
            _uiState.update { it.copy(capabilities = scanned) }
        }
        writer.writeControl(caps.toCapabilitiesMessage(state.settings))
    }

    private fun applySettingsUpdate(paramsObj: JSONObject) {
        synchronized(streamLock) {
            val prev = _uiState.value.settings
            val next = sanitizeSettings(prev.merge(paramsObj))
            _uiState.update { it.copy(settings = next, screenDim = next.screenDim) }

            val wasActive = _uiState.value.streaming || videoEncoder != null || audioStreamer != null
            if (!wasActive) {
                sendStateSync()
                return
            }

            // Independent Video toggle (camera on/off without interrupting microphone!)
            if (prev.videoEnabled != next.videoEnabled) {
                if (next.videoEnabled) {
                    startVideoLocked(next)
                } else {
                    stopVideoLocked()
                }
            } else if (next.videoEnabled && prev.requiresVideoReconfigure(next)) {
                stopVideoLocked()
                startVideoLocked(next)
            } else if (next.videoEnabled) {
                if (prev.bitrateMbps != next.bitrateMbps) {
                    videoEncoder?.updateBitrate(next.bitrateMbps)
                }
                cameraController.applyLiveSettings(next)
            }

            // Independent Audio toggle / source change (without interrupting camera!)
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

    private fun startStreamingInternal(requested: CameraSettings) {
        synchronized(streamLock) {
            stopStreamingInternal()

            val settings = sanitizeSettings(requested)
            if (settings.videoEnabled) {
                startVideoLocked(settings)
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
                sendError("NO_CAMERA", "No accessible camera found on device.")
                return
            }

        try {
            val enc = VideoEncoder(
                width = settings.width,
                height = settings.height,
                fps = settings.fps,
                codecKey = settings.codec,
                bitrateMbps = settings.bitrateMbps,
                keyframeIntervalSec = settings.keyframeIntervalSec,
                onPacket = { flags, tsUs, data, len ->
                    streamServer?.sendVideo(flags, tsUs, data, len)
                },
                onError = { msg ->
                    sendError("ENCODER_ERROR", msg)
                }
            )
            val encSurface = enc.start()
            videoEncoder = enc

            val opened = cameraController.openAndStart(settings, camCap, listOf(encSurface))
            if (!opened) {
                enc.stop()
                videoEncoder = null
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to start video: ${e.message}", e)
            sendError("STREAM_START_FAILED", e.message ?: "Failed to start video stream")
            stopVideoLocked()
        }
    }

    private fun stopVideoLocked() {
        cameraController.closeCamera()
        videoEncoder?.stop()
        videoEncoder = null
    }

    private fun updateStreamNotification(settings: CameraSettings, nowStreaming: Boolean) {
        val text = when {
            videoEncoder != null -> "Canlı Yayın: ${settings.width}×${settings.height} @ ${settings.fps}fps"
            audioStreamer != null -> "Yalnızca Mikrofon Aktif (48 kHz)"
            nowStreaming -> "PhoneCam Aktif"
            _uiState.value.clientConnected -> "PC bağlı — yayın duraklatıldı"
            else -> "PhoneCam hazır — bağlantı bekleniyor"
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
                return
            }
            val streamer = AudioStreamer(
                sourceKey = settings.audioSource,
                channels = settings.audioChannels,
                onAudioPacket = { flags, tsUs, data, len ->
                    streamServer?.sendAudio(flags, tsUs, data, len)
                }
            )
            if (streamer.start()) {
                audioStreamer = streamer
            } else {
                Log.w(TAG, "AudioStreamer could not start (check RECORD_AUDIO permission)")
            }
        }
    }

    private fun stopStreamingInternal() {
        synchronized(streamLock) {
            audioStreamer?.stop()
            audioStreamer = null

            stopVideoLocked()

            releaseWakeLock()
            _uiState.update { it.copy(streaming = false, actualFps = 0f, bitrateMbps = 0f) }
        }
    }

    /**
     * Clamp incoming settings against the connected camera's true hardware capabilities.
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
        val codec = if (profile != null && profile.codecs.contains(raw.codec)) {
            raw.codec
        } else {
            profile?.codecs?.firstOrNull() ?: "h264"
        }
        val validFpsForCodec = profile?.fpsForCodec(codec) ?: listOf(30)
        val fps = if (validFpsForCodec.contains(raw.fps)) {
            raw.fps
        } else {
            validFpsForCodec.minByOrNull { kotlin.math.abs(it - raw.fps) } ?: 30
        }

        val focusMode = if (raw.focusMode == "manual" && cam.focus.manualSupported) "manual" else "auto"
        val exposureMode = if (raw.exposureMode == "manual" && cam.exposure.manualSupported) "manual" else "auto"
        val awbMode = when {
            raw.awbMode == "manual" && cam.whiteBalance.manualKelvinSupported -> "manual"
            cam.whiteBalance.modes.contains(raw.awbMode) -> raw.awbMode
            else -> cam.whiteBalance.modes.firstOrNull() ?: "auto"
        }
        val antiBanding = if (cam.antiBandingModes.contains(raw.antiBanding)) raw.antiBanding
            else cam.antiBandingModes.firstOrNull() ?: "auto"
        val noiseReduction = if (cam.noiseReductionModes.contains(raw.noiseReduction)) raw.noiseReduction
            else cam.noiseReductionModes.firstOrNull() ?: "fast"
        val edgeMode = if (cam.edgeModes.contains(raw.edgeMode)) raw.edgeMode
            else cam.edgeModes.firstOrNull() ?: "fast"

        return raw.copy(
            cameraId = cam.id,
            width = width,
            height = height,
            fps = fps,
            codec = codec,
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
            oisEnabled = raw.oisEnabled && cam.stabilization.oisSupported,
            eisEnabled = raw.eisEnabled && cam.stabilization.eisSupported,
            manualFocusDistance = raw.manualFocusDistance.coerceIn(0f, cam.focus.minFocusDistance.coerceAtLeast(0f)),
            torchEnabled = raw.torchEnabled && cam.flash.supported,
            torchStrength = raw.torchStrength.coerceIn(1, cam.flash.maxStrength.coerceAtLeast(1)),
            antiBanding = antiBanding,
            noiseReduction = noiseReduction,
            edgeMode = edgeMode
        )
    }

    private fun startTelemetryLoop() {
        telemetryJob?.cancel()
        telemetryJob = scope.launch {
            while (isActive) {
                delay(1000)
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
        val state = _uiState.value
        streamServer?.sendControl(JSONObject().apply {
            put("op", "STATE_SYNC")
            put("streaming", state.streaming)
            put("settings", state.settings.toJson())
        })
    }

    private fun sendError(code: String, message: String) {
        streamServer?.sendControl(JSONObject().apply {
            put("op", "ERROR")
            put("code", code)
            put("message", message)
        })
    }

    private fun detectLocalIpv4(): String {
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return "0.0.0.0"
            var fallback: String? = null
            for (ni in interfaces) {
                if (!ni.isUp || ni.isLoopback) continue
                for (addr in ni.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val host = addr.hostAddress ?: continue
                        if (ni.name.startsWith("wlan", ignoreCase = true) ||
                            ni.name.startsWith("eth", ignoreCase = true)
                        ) {
                            return host
                        }
                        if (fallback == null) fallback = host
                    }
                }
            }
            return fallback ?: "0.0.0.0"
        } catch (_: Exception) {
            return "0.0.0.0"
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PhoneCam::StreamingLock").apply {
            acquire(6 * 60 * 60 * 1000L) // max 6h safety timeout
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
                "PhoneCam Yayın Servisi",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Telefon kamerasının bilgisayara aktarılması için aktif arka plan servisi"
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
            .setContentTitle("PhoneCam")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.presence_video_online)
            .setOngoing(true)
            .setContentIntent(pendingOpen)
            .addAction(android.R.drawable.ic_media_pause, "Durdur", pendingStop)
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
        cameraController.release()
        scope.cancel()
        super.onDestroy()
    }
}
