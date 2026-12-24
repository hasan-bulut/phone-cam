package com.phonecam.camera

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.hardware.camera2.params.ColorSpaceTransform
import android.hardware.camera2.params.MeteringRectangle
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.RggbChannelVector
import android.hardware.camera2.params.SessionConfiguration
import android.hardware.camera2.params.StreamConfigurationMap
import android.media.MediaCodec
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Range
import android.util.Rational
import android.util.Size
import android.view.Surface
import com.phonecam.R
import com.phonecam.protocol.CameraCapability
import com.phonecam.protocol.CameraSettings
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Universal Camera2 controller supporting:
 * - 8K (7680x4320 / 8192x4320) via regular, physical sub-sensor, and API 31+ MAXIMUM_RESOLUTION pixel mode
 * - 4K60 / 1080p120 / 240fps via physical sub-sensor routing, sessionParameters, and high-speed sessions
 * - Direct physical sub-lens selection ("<logicalId>:phys:<physId>")
 * - Full Camera2 controls (ISO, shutter, EV, AE/AF/AWB locks, Kelvin, variable aperture, NR, sharpness, color effects)
 * - Multi-level torch brightness (API 35+ logical + physical camera keys + vendor keys + immediate capture latch)
 */
class Camera2Controller(
    private val context: Context,
    private val onError: (code: String, message: String) -> Unit
) {
    companion object {
        private const val TAG = "Camera2Controller"
    }

    private data class StreamAttempt(
        val physicalCameraId: String?,
        val maxResPixelMode: Boolean,
        val highSpeed: Boolean = false,
        val hsRange: Range<Int>? = null
    )

    private val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private var bgThread: HandlerThread? = null
    @Volatile private var bgHandler: Handler? = null
    private val fallbackExecutor = Executors.newSingleThreadExecutor()
    private val cameraExecutor = Executor { command ->
        val h = bgHandler
        if (h != null) {
            h.post(command)
        } else {
            fallbackExecutor.execute(command)
        }
    }

    @Volatile private var cameraDevice: CameraDevice? = null
    @Volatile private var captureSession: CameraCaptureSession? = null
    @Volatile private var isHighSpeedSession = false
    @Volatile private var activeHighSpeedRange: Range<Int>? = null
    @Volatile private var activePhysicalCameraId: String? = null
    @Volatile private var useMaxResolutionPixelMode = false
    @Volatile private var allowUnlisted60FpsRange = true

    private var explicitPhysicalCameraId: String? = null
    private var activeLogicalCharacteristics: CameraCharacteristics? = null
    private var activeCharacteristics: CameraCharacteristics? = null
    private var activeCapability: CameraCapability? = null
    @Volatile private var activeSettings: CameraSettings = CameraSettings()
    private var activeSurfaces: List<Surface> = emptyList()
    private var pendingAfResetRunnable: Runnable? = null
    private var vendorTorchKeys: List<CaptureRequest.Key<Int>> = emptyList()
    @Volatile private var gpuZoomCallback: ((Float) -> Unit)? = null
    @Volatile private var currentGpuZoom: Float = 1.0f

    private val identityColorTransform = ColorSpaceTransform(
        arrayOf(
            Rational(1, 1), Rational(0, 1), Rational(0, 1),
            Rational(0, 1), Rational(1, 1), Rational(0, 1),
            Rational(0, 1), Rational(0, 1), Rational(1, 1)
        )
    )

    @Volatile var lastActiveIso: Int = 0
        private set
    @Volatile var lastActiveExposureTimeNs: Long = 0L
        private set
    @Volatile var lastAfState: String = "INACTIVE"
        private set

    fun startBackgroundThread() {
        if (bgThread != null) return
        bgThread = HandlerThread("PhoneCam-Camera2").apply { start() }
        bgHandler = Handler(bgThread!!.looper)
    }

    fun stopBackgroundThread() {
        bgThread?.quitSafely()
        try {
            bgThread?.join(500)
        } catch (_: InterruptedException) {
        }
        bgThread = null
        bgHandler = null
    }

    /**
     * Returns true when the requested mode requires Camera2 Constrained High-Speed recording
     * (e.g. 120fps / 240fps, or 60fps on devices that only expose 60fps via SESSION_HIGH_SPEED),
     * where AOSP requires a direct MediaCodec input surface (USAGE_HW_VIDEO_ENCODER).
     */
    fun prefersDirectEncoderSurface(settings: CameraSettings): Boolean {
        if (settings.cameraId.contains(":phys:")) return false
        if (settings.fps < 60) return false

        val openDeviceId = settings.cameraId.substringBefore(":phys:")
        val logicalChars = try {
            cameraManager.getCameraCharacteristics(openDeviceId)
        } catch (_: Exception) {
            return false
        }
        val hsRange = findHighSpeedFpsRangeIfNeeded(logicalChars, settings)
        if (settings.fps > 60) {
            // Only bypass GlVideoSurfaceBridge when a real SESSION_HIGH_SPEED range exists for this size/fps;
            // otherwise keep GlVideoSurfaceBridge active (with direct-surface fallback if needed).
            return hsRange != null
        }
        val regularAe = logicalChars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
        if (regularAe?.any { it.upper >= 60 } == true) return false
        if (findPhysicalCameraIdForHighFps(logicalChars, settings) != null) return false
        return hsRange != null
    }

    @SuppressLint("MissingPermission")
    fun openAndStart(
        settings: CameraSettings,
        capability: CameraCapability,
        surfaces: List<Surface>,
        onGpuZoom: ((Float) -> Unit)? = null,
        acquireDirectFallbackSurfaces: (() -> List<Surface>)? = null
    ): Boolean {
        startBackgroundThread()
        closeCamera()

        activeSettings = settings
        activeCapability = capability
        activeSurfaces = surfaces
        gpuZoomCallback = onGpuZoom
        currentGpuZoom = 1.0f
        allowUnlisted60FpsRange = true
        activePhysicalCameraId = null
        useMaxResolutionPixelMode = false

        val openDeviceId = settings.cameraId.substringBefore(":phys:")
        val forcedPhysId = if (settings.cameraId.contains(":phys:")) {
            settings.cameraId.substringAfter(":phys:").takeIf { it.isNotEmpty() }
        } else null
        explicitPhysicalCameraId = forcedPhysId

        val logicalChars = try {
            cameraManager.getCameraCharacteristics(openDeviceId)
        } catch (e: Exception) {
            onError("CAMERA_CHAR_ERROR", context.getString(R.string.err_cam_read, openDeviceId, e.message ?: ""))
            return false
        }
        val targetChars = if (forcedPhysId != null) {
            try {
                cameraManager.getCameraCharacteristics(forcedPhysId)
            } catch (_: Exception) {
                logicalChars
            }
        } else logicalChars

        activeLogicalCharacteristics = logicalChars
        activeCharacteristics = targetChars
        vendorTorchKeys = discoverVendorTorchKeys(logicalChars, targetChars, capability.flash.flashPhysicalId)

        val openLatch = CountDownLatch(1)
        val openAborted = AtomicBoolean(false)
        val openErrorReported = AtomicBoolean(false)
        val openError = AtomicReference<String?>(null)

        try {
            cameraManager.openCamera(
                openDeviceId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        if (openAborted.get()) {
                            camera.close()
                            return
                        }
                        cameraDevice = camera
                        openLatch.countDown()
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        val wasActive = (cameraDevice == camera)
                        if (wasActive) {
                            cameraDevice = null
                            captureSession = null
                        }
                        openError.set(context.getString(R.string.err_cam_disconnected))
                        openLatch.countDown()
                        if (!openAborted.get() && openErrorReported.compareAndSet(false, true)) {
                            onError("CAMERA_DISCONNECTED", context.getString(R.string.err_cam_disconnected))
                        }
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        val wasActive = (cameraDevice == camera)
                        if (wasActive) {
                            cameraDevice = null
                            captureSession = null
                        }
                        val errMsg = context.getString(R.string.err_cam_open_code, error)
                        openError.set(errMsg)
                        openLatch.countDown()
                        if (!openAborted.get() && openErrorReported.compareAndSet(false, true)) {
                            onError("CAMERA_OPEN_ERROR", errMsg)
                        }
                    }
                },
                bgHandler
            )
        } catch (e: Exception) {
            onError("CAMERA_OPEN_EXCEPTION", e.message ?: context.getString(R.string.err_cam_open_generic))
            return false
        }

        if (!openLatch.await(4, TimeUnit.SECONDS) || cameraDevice == null) {
            openAborted.set(true)
            if (openErrorReported.compareAndSet(false, true)) {
                onError("CAMERA_OPEN_TIMEOUT", openError.get() ?: context.getString(R.string.err_cam_open_timeout))
            }
            return false
        }

        val hasFallback = acquireDirectFallbackSurfaces != null
        if (createSessionAndStartRepeating(reportFinalError = !hasFallback)) {
            return true
        }

        if (hasFallback && cameraDevice != null) {
            val directSurfaces = try {
                acquireDirectFallbackSurfaces!!.invoke().filter { it.isValid }
            } catch (_: Exception) {
                emptyList()
            }
            if (directSurfaces.isNotEmpty()) {
                Log.w(
                    TAG,
                    "GL bridge surface rejected for ${settings.width}x${settings.height}@${settings.fps}; retrying direct encoder surface"
                )
                gpuZoomCallback = null
                currentGpuZoom = 1.0f
                activeSurfaces = directSurfaces
                allowUnlisted60FpsRange = true
                return createSessionAndStartRepeating(reportFinalError = true)
            }
        }
        return false
    }

    @Suppress("UNCHECKED_CAST")
    private fun discoverVendorTorchKeys(
        logicalChars: CameraCharacteristics,
        targetChars: CameraCharacteristics,
        flashPhysicalId: String?
    ): List<CaptureRequest.Key<Int>> {
        val sources = mutableListOf(logicalChars, targetChars)
        if (flashPhysicalId != null) {
            try {
                sources.add(cameraManager.getCameraCharacteristics(flashPhysicalId))
            } catch (_: Exception) {
            }
        }
        val found = linkedMapOf<String, CaptureRequest.Key<Int>>()
        for (src in sources) {
            try {
                for (key in src.availableCaptureRequestKeys) {
                    val lower = key.name.lowercase()
                    val isVendorFlashLevel =
                        !lower.startsWith("android.") &&
                            (lower.contains("flash") || lower.contains("torch")) &&
                            (lower.contains("level") || lower.contains("strength") || lower.contains("brightness"))
                    if (isVendorFlashLevel) {
                        (key as? CaptureRequest.Key<Int>)?.let { found[key.name] = it }
                    }
                }
            } catch (_: Exception) {
            }
        }
        return found.values.toList()
    }

    private fun streamMapContainsSize(map: StreamConfigurationMap?, size: Size): Boolean {
        if (map == null) return false
        val lists = listOf(
            try { map.getOutputSizes(MediaCodec::class.java) } catch (_: Exception) { null },
            try { map.getOutputSizes(MediaRecorder::class.java) } catch (_: Exception) { null },
            try { map.getOutputSizes(SurfaceTexture::class.java) } catch (_: Exception) { null },
            try { map.getOutputSizes(ImageFormat.PRIVATE) } catch (_: Exception) { null },
            try { map.getHighResolutionOutputSizes(ImageFormat.PRIVATE)?.filter { it.width >= 5120 }?.toTypedArray() } catch (_: Exception) { null },
            try { map.highSpeedVideoSizes } catch (_: Exception) { null }
        )
        return lists.any { arr -> arr?.any { it.width == size.width && it.height == size.height } == true }
    }

    private fun getMaxResStreamMap(chars: CameraCharacteristics): StreamConfigurationMap? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
        return try {
            chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP_MAXIMUM_RESOLUTION)
        } catch (_: Exception) {
            null
        }
    }

    private fun createSessionAndStartRepeating(reportFinalError: Boolean = true): Boolean {
        val device = cameraDevice ?: return false
        val logicalChars = activeLogicalCharacteristics ?: activeCharacteristics ?: return false
        val surfaces = activeSurfaces.filter { it.isValid }
        if (surfaces.isEmpty()) return false

        val settings = activeSettings
        val targetSize = Size(settings.width, settings.height)
        val forcedPhysId = explicitPhysicalCameraId
        val isDirectEncoderSurface = (gpuZoomCallback == null)
        val attempts = mutableListOf<StreamAttempt>()

        if (forcedPhysId != null) {
            // Android Camera2 forbids combining setPhysicalCameraId with SESSION_HIGH_SPEED
            val pChars = try { cameraManager.getCameraCharacteristics(forcedPhysId) } catch (_: Exception) { logicalChars }
            val pRegMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val pMaxMap = getMaxResStreamMap(pChars)
            val inRegular = streamMapContainsSize(pRegMap, targetSize)
            val inMaxRes = streamMapContainsSize(pMaxMap, targetSize)

            if (!inRegular && inMaxRes) {
                attempts.add(StreamAttempt(physicalCameraId = forcedPhysId, maxResPixelMode = true))
            }
            attempts.add(StreamAttempt(physicalCameraId = forcedPhysId, maxResPixelMode = false))
        } else {
            val logRegMap = logicalChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val logMaxMap = getMaxResStreamMap(logicalChars)
            val inLogRegular = streamMapContainsSize(logRegMap, targetSize)
            val inLogMaxRes = streamMapContainsSize(logMaxMap, targetSize)
            val hsRange = findHighSpeedFpsRangeIfNeeded(logicalChars, settings)

            // 1) Ultra-high-resolution (e.g. 8K 7680x4320) not in regular binned logical stream map
            if (!inLogRegular) {
                if (inLogMaxRes) {
                    attempts.add(StreamAttempt(physicalCameraId = null, maxResPixelMode = true))
                }
                val (physForSize, physNeedsMaxRes) = findPhysicalCameraForSize(logicalChars, targetSize)
                if (physForSize != null) {
                    attempts.add(StreamAttempt(physicalCameraId = physForSize, maxResPixelMode = physNeedsMaxRes))
                    if (physNeedsMaxRes) {
                        attempts.add(StreamAttempt(physicalCameraId = physForSize, maxResPixelMode = false))
                    }
                }
            }

            // 2) >60fps (120fps / 240fps): try Constrained High-Speed session FIRST when on direct encoder surface
            if (settings.fps > 60 && hsRange != null && isDirectEncoderSurface) {
                attempts.add(StreamAttempt(physicalCameraId = null, maxResPixelMode = false, highSpeed = true, hsRange = hsRange))
            }

            // 3) 60fps (e.g. 4K60) physical sub-sensor routing when logical minFrameDuration caps at 30fps
            val physHighFps = findPhysicalCameraIdForHighFps(logicalChars, settings)
            if (physHighFps != null) {
                attempts.add(StreamAttempt(physicalCameraId = physHighFps, maxResPixelMode = false))
            }

            // 4) 60fps Constrained High-Speed session (on direct encoder surface, e.g. Samsung HS 4K60)
            if (settings.fps <= 60 && hsRange != null && isDirectEncoderSurface) {
                attempts.add(StreamAttempt(physicalCameraId = null, maxResPixelMode = false, highSpeed = true, hsRange = hsRange))
            }

            // 5) Standard logical session
            attempts.add(StreamAttempt(physicalCameraId = null, maxResPixelMode = false))
        }

        val distinctAttempts = attempts.distinct()
        for (attempt in distinctAttempts) {
            if (createSessionInternal(
                    device = device,
                    logicalChars = logicalChars,
                    surfaces = surfaces,
                    highSpeed = attempt.highSpeed,
                    hsRange = attempt.hsRange,
                    physicalCameraId = attempt.physicalCameraId,
                    maxResPixelMode = attempt.maxResPixelMode,
                    reportErrors = false
                )
            ) {
                Log.i(
                    TAG,
                    "Configured session ${settings.width}x${settings.height}@${settings.fps} " +
                        "(phys=${attempt.physicalCameraId ?: "logical"}, maxRes=${attempt.maxResPixelMode}, hs=${attempt.highSpeed}, gl=${!isDirectEncoderSurface})"
                )
                return true
            }
        }

        // Final safe fallback: disable unlisted high-fps AE range override & maxRes override
        allowUnlisted60FpsRange = false
        return createSessionInternal(
            device = device,
            logicalChars = logicalChars,
            surfaces = surfaces,
            highSpeed = false,
            hsRange = null,
            physicalCameraId = forcedPhysId,
            maxResPixelMode = false,
            reportErrors = reportFinalError
        )
    }

    /**
     * Finds the physical sub-camera capable of outputting an ultra-high resolution (e.g. 8K 7680x4320)
     * when the logical multi-camera omits it from its binned stream configuration map.
     */
    private fun findPhysicalCameraForSize(
        logicalChars: CameraCharacteristics,
        targetSize: Size
    ): Pair<String?, Boolean> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return null to false
        val physIds = try { logicalChars.physicalCameraIds } catch (_: Exception) { emptySet() }
        if (physIds.isEmpty()) return null to false

        val primaryFocal = logicalChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
        var bestId: String? = null
        var bestNeedsMaxRes = false
        var bestFocalDiff = Float.MAX_VALUE

        for (pid in physIds) {
            try {
                val pChars = cameraManager.getCameraCharacteristics(pid)
                val pRegMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                val pMaxMap = getMaxResStreamMap(pChars)
                val inReg = streamMapContainsSize(pRegMap, targetSize)
                val inMax = streamMapContainsSize(pMaxMap, targetSize)
                if (inReg || inMax) {
                    val pFocal = pChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
                    val diff = if (primaryFocal != null && pFocal != null) abs(primaryFocal - pFocal) else 0f
                    if (diff < bestFocalDiff || (inReg && bestNeedsMaxRes)) {
                        bestFocalDiff = diff
                        bestId = pid
                        bestNeedsMaxRes = !inReg && inMax
                    }
                }
            } catch (_: Exception) {
            }
        }
        return bestId to bestNeedsMaxRes
    }

    private fun findPhysicalCameraIdForHighFps(
        logicalChars: CameraCharacteristics,
        settings: CameraSettings
    ): String? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P || settings.fps !in 48..60) return null

        val logicalMap = logicalChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return null
        val targetSize = Size(settings.width, settings.height)
        val logicalMinNs = listOf(
            try { logicalMap.getOutputMinFrameDuration(MediaCodec::class.java, targetSize) } catch (_: Exception) { 0L },
            try { logicalMap.getOutputMinFrameDuration(MediaRecorder::class.java, targetSize) } catch (_: Exception) { 0L },
            try { logicalMap.getOutputMinFrameDuration(SurfaceTexture::class.java, targetSize) } catch (_: Exception) { 0L },
            try { logicalMap.getOutputMinFrameDuration(ImageFormat.PRIVATE, targetSize) } catch (_: Exception) { 0L }
        ).filter { it > 0L }.minOrNull() ?: 0L

        val targetMaxDurationNs = (1_000_000_000L / 58L)
        val logicalAeOk = logicalChars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
            ?.any { it.upper >= 60 } == true
        if (logicalMinNs in 1..targetMaxDurationNs && logicalAeOk) return null

        val physIds = try { logicalChars.physicalCameraIds } catch (_: Exception) { emptySet() }
        if (physIds.isEmpty()) return null

        val hasHighSpeedAlternative = findHighSpeedFpsRangeIfNeeded(logicalChars, settings) != null
        val primaryFocal = logicalChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
        var bestId: String? = null
        var bestFocalDiff = Float.MAX_VALUE

        for (pid in physIds) {
            try {
                val pChars = cameraManager.getCameraCharacteristics(pid)
                val pMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue
                if (!streamMapContainsSize(pMap, targetSize)) continue
                val pMinNs = listOf(
                    try { pMap.getOutputMinFrameDuration(MediaCodec::class.java, targetSize) } catch (_: Exception) { 0L },
                    try { pMap.getOutputMinFrameDuration(MediaRecorder::class.java, targetSize) } catch (_: Exception) { 0L },
                    try { pMap.getOutputMinFrameDuration(SurfaceTexture::class.java, targetSize) } catch (_: Exception) { 0L },
                    try { pMap.getOutputMinFrameDuration(ImageFormat.PRIVATE, targetSize) } catch (_: Exception) { 0L }
                ).filter { it > 0L }.minOrNull() ?: 0L
                val pAeOk = pChars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
                    ?.any { it.upper >= settings.fps } == true
                val eligible = if (hasHighSpeedAlternative) {
                    pAeOk && (pMinNs in 1..targetMaxDurationNs || pMinNs == 0L)
                } else {
                    pMinNs in 1..targetMaxDurationNs || (pMinNs == 0L && pAeOk)
                }
                if (eligible) {
                    val pFocal = pChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull()
                    val diff = if (primaryFocal != null && pFocal != null) abs(primaryFocal - pFocal) else 0f
                    if (diff < bestFocalDiff) {
                        bestFocalDiff = diff
                        bestId = pid
                    }
                }
            } catch (_: Exception) {
            }
        }
        return bestId
    }

    private fun findHighSpeedFpsRangeIfNeeded(
        chars: CameraCharacteristics,
        settings: CameraSettings
    ): Range<Int>? {
        if (settings.fps < 60) return null
        val caps = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
        if (!caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_CONSTRAINED_HIGH_SPEED_VIDEO)) {
            return null
        }
        val regularAe = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
        val hasRegularFps = regularAe?.any { it.upper >= settings.fps } == true
        if (hasRegularFps && settings.fps <= 60) return null

        val streamMap = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: return null
        val targetSize = Size(settings.width, settings.height)
        val hsSizes = try {
            streamMap.highSpeedVideoSizes
        } catch (_: Exception) {
            null
        } ?: return null
        val matchedSize = hsSizes.firstOrNull { it.width == targetSize.width && it.height == targetSize.height }
            ?: return null

        val hsRanges = try {
            streamMap.getHighSpeedVideoFpsRangesFor(matchedSize)
        } catch (_: Exception) {
            null
        } ?: return null

        return hsRanges.firstOrNull { it.lower == settings.fps && it.upper == settings.fps }
            ?: hsRanges.filter { it.upper == settings.fps }.maxByOrNull { it.lower }
    }

    private fun createSessionInternal(
        device: CameraDevice,
        logicalChars: CameraCharacteristics,
        surfaces: List<Surface>,
        highSpeed: Boolean,
        hsRange: Range<Int>?,
        physicalCameraId: String?,
        maxResPixelMode: Boolean,
        reportErrors: Boolean
    ): Boolean {
        val sessionLatch = CountDownLatch(1)
        val sessionAborted = AtomicBoolean(false)
        val configured = AtomicBoolean(false)
        isHighSpeedSession = highSpeed
        activeHighSpeedRange = hsRange
        activePhysicalCameraId = physicalCameraId
        useMaxResolutionPixelMode = maxResPixelMode
        activeCharacteristics = if (physicalCameraId != null) {
            try { cameraManager.getCameraCharacteristics(physicalCameraId) } catch (_: Exception) { logicalChars }
        } else {
            logicalChars
        }

        val stateCallback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                if (sessionAborted.get()) {
                    try {
                        session.close()
                    } catch (_: Exception) {
                    }
                    return
                }
                captureSession = session
                configured.set(applySettingsLocked(activeSettings, forceSingleCapture = false))
                sessionLatch.countDown()
            }

            override fun onConfigureFailed(session: CameraCaptureSession) {
                if (sessionAborted.get()) return
                configured.set(false)
                sessionLatch.countDown()
                if (reportErrors) {
                    onError("SESSION_CONFIG_FAILED", context.getString(R.string.err_cam_session_config))
                }
            }
        }

        try {
            if (highSpeed) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    val outputConfigs = surfaces.map { surface -> OutputConfiguration(surface) }
                    val sessionConfig = SessionConfiguration(
                        SessionConfiguration.SESSION_HIGH_SPEED,
                        outputConfigs,
                        cameraExecutor,
                        stateCallback
                    )
                    device.createCaptureSession(sessionConfig)
                } else {
                    @Suppress("DEPRECATION")
                    device.createConstrainedHighSpeedCaptureSession(surfaces, stateCallback, bgHandler)
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val outputConfigs = surfaces.map { surface ->
                    OutputConfiguration(surface).apply {
                        if (physicalCameraId != null) {
                            setPhysicalCameraId(physicalCameraId)
                        }
                    }
                }
                val sessionConfig = SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR,
                    outputConfigs,
                    cameraExecutor,
                    stateCallback
                )
                // Critical for 8K (SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION) & 4K60:
                // pass initial pixel mode, listed FPS range, and stabilization in sessionParameters!
                buildCaptureRequest(activeSettings, forSessionParameters = true)?.let { initReq ->
                    try {
                        sessionConfig.sessionParameters = initReq.build()
                    } catch (_: Exception) {
                    }
                }
                device.createCaptureSession(sessionConfig)
            } else {
                @Suppress("DEPRECATION")
                device.createCaptureSession(surfaces, stateCallback, bgHandler)
            }
        } catch (e: Exception) {
            if (reportErrors) {
                onError("SESSION_EXCEPTION", e.message ?: context.getString(R.string.err_cam_session_generic))
            }
            return false
        }

        sessionLatch.await(4, TimeUnit.SECONDS)
        if (!configured.get()) {
            sessionAborted.set(true)
            try {
                captureSession?.close()
            } catch (_: Exception) {
            }
            captureSession = null
            isHighSpeedSession = false
            activeHighSpeedRange = null
            activePhysicalCameraId = null
            useMaxResolutionPixelMode = false
        }
        return configured.get()
    }

    fun applyLiveSettings(newSettings: CameraSettings) {
        val prev = activeSettings
        val torchStrengthChanged =
            prev.torchEnabled && newSettings.torchEnabled && prev.torchStrength != newSettings.torchStrength
        activeSettings = newSettings
        bgHandler?.post {
            cancelPendingAfReset()
            applySettingsLocked(newSettings, forceSingleCapture = torchStrengthChanged)
        }
    }

    private fun cancelPendingAfReset() {
        pendingAfResetRunnable?.let { bgHandler?.removeCallbacks(it) }
        pendingAfResetRunnable = null
    }

    private fun getActiveSensorArray(chars: CameraCharacteristics): Rect? {
        if (useMaxResolutionPixelMode && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE_MAXIMUM_RESOLUTION)?.let { return it }
            } catch (_: Exception) {
            }
        }
        return chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
    }

    fun triggerTapFocus(normX: Float, normY: Float) {
        bgHandler?.post {
            val session = captureSession ?: return@post
            val chars = activeCharacteristics ?: return@post
            val cap = activeCapability ?: return@post
            val settings = activeSettings
            if (!cap.focus.tapToFocusSupported || settings.focusMode == "manual") return@post

            val activeArray = getActiveSensorArray(chars) ?: return@post
            val visibleRect = computeVisibleSensorRect(activeArray, cap, settings)

            var sx = normX.coerceIn(0.05f, 0.95f)
            val sy = normY.coerceIn(0.05f, 0.95f)
            if (settings.mirrorH) sx = 1f - sx
            val (rx, ry) = when (((settings.rotation % 360) + 360) % 360) {
                90 -> sy to (1f - sx)
                180 -> (1f - sx) to (1f - sy)
                270 -> (1f - sy) to sx
                else -> sx to sy
            }

            val g = if (gpuZoomCallback != null) currentGpuZoom.coerceAtLeast(1.0f) else 1.0f
            val zx = ((rx - 0.5f) / g + 0.5f).coerceIn(0.03f, 0.97f)
            val zy = ((ry - 0.5f) / g + 0.5f).coerceIn(0.03f, 0.97f)

            val cx = visibleRect.left + (zx * visibleRect.width()).roundToInt()
            val cy = visibleRect.top + (zy * visibleRect.height()).roundToInt()
            val halfW = ((visibleRect.width() / g) * 0.08f).roundToInt().coerceAtLeast(64)
            val halfH = ((visibleRect.height() / g) * 0.08f).roundToInt().coerceAtLeast(64)

            val region = Rect(
                (cx - halfW).coerceIn(activeArray.left, activeArray.right - 1),
                (cy - halfH).coerceIn(activeArray.top, activeArray.bottom - 1),
                (cx + halfW).coerceIn(activeArray.left + 1, activeArray.right),
                (cy + halfH).coerceIn(activeArray.top + 1, activeArray.bottom)
            )
            val meteringRect = MeteringRectangle(region, MeteringRectangle.METERING_WEIGHT_MAX - 1)
            val hasAeRegions = (chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE) ?: 0) > 0

            try {
                cancelPendingAfReset()
                val hsSession = if (isHighSpeedSession) {
                    session as? CameraConstrainedHighSpeedCaptureSession
                } else null

                val cancelBuilder = buildCaptureRequest(settings) ?: return@post
                cancelBuilder.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_CANCEL)
                if (hsSession != null) {
                    hsSession.captureBurst(hsSession.createHighSpeedRequestList(cancelBuilder.build()), captureCallback, bgHandler)
                } else {
                    session.capture(cancelBuilder.build(), captureCallback, bgHandler)
                }

                val holdBuilder = buildCaptureRequest(settings) ?: return@post
                holdBuilder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                holdBuilder.set(CaptureRequest.CONTROL_AF_REGIONS, arrayOf(meteringRect))
                if (hasAeRegions) {
                    holdBuilder.set(CaptureRequest.CONTROL_AE_REGIONS, arrayOf(meteringRect))
                }
                holdBuilder.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_IDLE)
                if (hsSession != null) {
                    hsSession.setRepeatingBurst(hsSession.createHighSpeedRequestList(holdBuilder.build()), captureCallback, bgHandler)
                } else {
                    session.setRepeatingRequest(holdBuilder.build(), captureCallback, bgHandler)
                }

                val triggerBuilder = buildCaptureRequest(settings) ?: return@post
                triggerBuilder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                triggerBuilder.set(CaptureRequest.CONTROL_AF_REGIONS, arrayOf(meteringRect))
                if (hasAeRegions) {
                    triggerBuilder.set(CaptureRequest.CONTROL_AE_REGIONS, arrayOf(meteringRect))
                }
                triggerBuilder.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START)
                if (hsSession != null) {
                    hsSession.captureBurst(hsSession.createHighSpeedRequestList(triggerBuilder.build()), captureCallback, bgHandler)
                } else {
                    session.capture(triggerBuilder.build(), captureCallback, bgHandler)
                }

                if (!settings.afLock) {
                    val resetTask = Runnable {
                        pendingAfResetRunnable = null
                        if (!activeSettings.afLock && activeSettings.focusMode == "auto") {
                            applySettingsLocked(activeSettings, forceSingleCapture = false)
                        }
                    }
                    pendingAfResetRunnable = resetTask
                    bgHandler?.postDelayed(resetTask, 4000L)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Tap-to-focus failed: ${e.message}")
            }
        }
    }

    private fun computeVisibleSensorRect(
        activeArray: Rect,
        cap: CameraCapability,
        settings: CameraSettings
    ): Rect {
        if (gpuZoomCallback != null) return activeArray
        val usingPhysicalStream = activePhysicalCameraId != null
        if (!cap.zoom.supported || (cap.zoom.usesZoomRatio && !usingPhysicalStream)) return activeArray
        val z = settings.zoom.coerceIn(cap.zoom.min, cap.zoom.max).coerceAtLeast(1f)
        if (z <= 1.005f) return activeArray

        val arrW = activeArray.width()
        val arrH = activeArray.height()
        // Align crop dimensions and offsets to 16-pixel macroblock/Tetra²pixel boundaries
        val rawCropW = (arrW / z).roundToInt().coerceIn(64, arrW)
        val rawCropH = (arrH / z).roundToInt().coerceIn(64, arrH)
        val cropW = (rawCropW and 15.inv()).coerceAtLeast(64)
        val cropH = (rawCropH and 15.inv()).coerceAtLeast(64)
        val offX = ((arrW - cropW) / 2) and 15.inv()
        val offY = ((arrH - cropH) / 2) and 15.inv()
        val left = (activeArray.left + offX).coerceIn(activeArray.left, activeArray.right - cropW)
        val top = (activeArray.top + offY).coerceIn(activeArray.top, activeArray.bottom - cropH)
        return Rect(left, top, left + cropW, top + cropH)
    }

    private fun applySettingsLocked(settings: CameraSettings, forceSingleCapture: Boolean): Boolean {
        val session = captureSession ?: return false
        return try {
            val builder = buildCaptureRequest(settings) ?: return false
            val request = builder.build()
            if (isHighSpeedSession && session is CameraConstrainedHighSpeedCaptureSession) {
                val burst = session.createHighSpeedRequestList(request)
                session.setRepeatingBurst(burst, captureCallback, bgHandler)
            } else {
                if (forceSingleCapture) {
                    try {
                        session.capture(request, captureCallback, bgHandler)
                    } catch (_: Exception) {
                    }
                }
                session.setRepeatingRequest(request, captureCallback, bgHandler)
            }
            true
        } catch (e: Exception) {
            if (allowUnlisted60FpsRange && settings.fps >= 48) {
                Log.w(TAG, "Unlisted high-fps AE range rejected (${e.message}), retrying with listed range")
                allowUnlisted60FpsRange = false
                return applySettingsLocked(settings, forceSingleCapture = false)
            }
            Log.w(TAG, "setRepeatingRequest failed: ${e.message}")
            false
        }
    }

    private fun <T> setKeyOnLogicalAndPhysical(builder: CaptureRequest.Builder, key: CaptureRequest.Key<T>, value: T) {
        try {
            builder.set(key, value)
        } catch (_: Exception) {
        }
        val physId = activePhysicalCameraId
        if (physId != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                builder.setPhysicalCameraKey(key, value, physId)
            } catch (_: Exception) {
            }
        }
    }

    private fun buildCaptureRequest(
        settings: CameraSettings,
        forSessionParameters: Boolean = false
    ): CaptureRequest.Builder? {
        val device = cameraDevice ?: return null
        val chars = activeCharacteristics ?: return null
        val cap = activeCapability ?: return null

        val builder = device.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
        for (surface in activeSurfaces) {
            if (surface.isValid) {
                builder.addTarget(surface)
            }
        }

        // 0. Android 12+ MAXIMUM_RESOLUTION sensor pixel mode when streaming 8K / unbinned profiles
        if (!isHighSpeedSession && useMaxResolutionPixelMode && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            setKeyOnLogicalAndPhysical(
                builder,
                CaptureRequest.SENSOR_PIXEL_MODE,
                CameraMetadata.SENSOR_PIXEL_MODE_MAXIMUM_RESOLUTION
            )
        }

        // 1. Target FPS range
        val fpsRange = if (isHighSpeedSession && activeHighSpeedRange != null) {
            activeHighSpeedRange!!
        } else {
            selectBestFpsRange(chars, settings.fps, forSessionParameters = forSessionParameters)
        }
        setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, fpsRange)

        // 2. Zoom:
        // - Normal GL bridge path (gpuZoomCallback != null):
        //   Keep Camera2 hardware zoom strictly at native 1:1 uncropped optical anchors (0.5x/0.6x ultra-wide
        //   when <1.0x on logical multi-camera, and 1.0x everywhere else) so the vendor Camera2 HAL NEVER
        //   engages fractional ISP digital zoom scalers (eliminating pink/magenta chroma corruption on ALL
        //   lenses), while GlVideoSurfaceBridge performs smooth GPU shader zoom across ALL lenses (including
        //   physical sub-lenses where HAL SCALER_CROP_REGION / CONTROL_ZOOM_RATIO is ignored).
        // - Direct encoder surface path (gpuZoomCallback == null, e.g. 120/240fps SESSION_HIGH_SPEED):
        //   Clamp >= 1.0x in high-speed sessions and use macroblock-aligned crop / bounded zoom ratio.
        val clampedZoom = if (cap.zoom.supported) settings.zoom.coerceIn(cap.zoom.min, cap.zoom.max) else 1.0f
        val glZoomCb = gpuZoomCallback
        if (glZoomCb != null) {
            val gpuZoom: Float
            if (cap.isLogicalMultiCamera && activePhysicalCameraId == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val activeRange = chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
                val hwZoom = if (clampedZoom < 0.995f && activeRange != null && activeRange.lower < 0.995f) {
                    activeRange.lower
                } else {
                    1.0f
                }
                gpuZoom = (clampedZoom / hwZoom).coerceAtLeast(1.0f)
                try {
                    builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, hwZoom)
                } catch (_: Exception) {
                }
            } else {
                if (activePhysicalCameraId == null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val activeRange = chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
                    if (activeRange == null || (1.0f >= activeRange.lower && 1.0f <= activeRange.upper)) {
                        try {
                            builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, 1.0f)
                        } catch (_: Exception) {
                        }
                    }
                }
                gpuZoom = clampedZoom.coerceAtLeast(1.0f)
            }
            currentGpuZoom = gpuZoom
            glZoomCb.invoke(gpuZoom)
        } else if (cap.zoom.supported) {
            currentGpuZoom = 1.0f
            val effectiveZoom = if (isHighSpeedSession) clampedZoom.coerceAtLeast(1.0f) else clampedZoom
            val physId = activePhysicalCameraId
            if (physId != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val physArray = getActiveSensorArray(chars)
                if (physArray != null) {
                    val safeCrop = computeVisibleSensorRect(physArray, cap, settings.copy(zoom = effectiveZoom.coerceAtLeast(1f)))
                    try {
                        builder.setPhysicalCameraKey(CaptureRequest.SCALER_CROP_REGION, safeCrop, physId)
                    } catch (_: Exception) {
                    }
                    val logicalArray = activeLogicalCharacteristics?.let { getActiveSensorArray(it) }
                    if (logicalArray == physArray) {
                        try {
                            builder.set(CaptureRequest.SCALER_CROP_REGION, safeCrop)
                        } catch (_: Exception) {
                        }
                    }
                }
            } else if (cap.zoom.usesZoomRatio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val activeRange = chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
                val bounded = if (activeRange != null) {
                    effectiveZoom.coerceIn(activeRange.lower, activeRange.upper)
                } else {
                    effectiveZoom
                }
                val roundedRatio = ((bounded * 100f).roundToInt() / 100f).let { r ->
                    if (activeRange != null) r.coerceIn(activeRange.lower, activeRange.upper) else r
                }
                try {
                    builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, roundedRatio)
                } catch (_: Exception) {
                }
            } else {
                val activeArray = getActiveSensorArray(chars)
                if (activeArray != null) {
                    val cropRect = computeVisibleSensorRect(activeArray, cap, settings.copy(zoom = effectiveZoom))
                    try {
                        builder.set(CaptureRequest.SCALER_CROP_REGION, cropRect)
                    } catch (_: Exception) {
                    }
                }
            }
        }

        // 3. Focus & Physical Aperture
        if (!isHighSpeedSession && settings.focusMode == "manual" && cap.focus.manualSupported) {
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF)
            val dist = settings.manualFocusDistance.coerceIn(0f, cap.focus.minFocusDistance)
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.LENS_FOCUS_DISTANCE, dist)
        } else if (cap.focus.autoSupported) {
            val afModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
            val mode = when {
                settings.afLock && afModes.contains(CameraMetadata.CONTROL_AF_MODE_AUTO) ->
                    CaptureRequest.CONTROL_AF_MODE_AUTO
                afModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO) ->
                    CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO
                else -> CaptureRequest.CONTROL_AF_MODE_AUTO
            }
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AF_MODE, mode)
        }

        if (!isHighSpeedSession && cap.apertures.size > 1) {
            val chosenAp = if (settings.aperture > 0f) {
                cap.apertures.minByOrNull { abs(it - settings.aperture) } ?: cap.apertures.first()
            } else {
                cap.apertures.first()
            }
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.LENS_APERTURE, chosenAp)
        }

        // 4. Exposure (Constrained high-speed sessions strictly require CONTROL_AE_MODE_ON)
        val maxFrameDurationNs = (1_000_000_000L / settings.fps.coerceAtLeast(15))
        if (!isHighSpeedSession && settings.exposureMode == "manual" && cap.exposure.manualSupported) {
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_OFF)
            val iso = settings.iso.coerceIn(cap.exposure.isoMin, cap.exposure.isoMax)
            val expNs = settings.exposureTimeNs.coerceIn(
                cap.exposure.exposureTimeNsMin,
                cap.exposure.exposureTimeNsMax
            )
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.SENSOR_SENSITIVITY, iso)
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.SENSOR_EXPOSURE_TIME, expNs)
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.SENSOR_FRAME_DURATION, maxOf(expNs, maxFrameDurationNs))
        } else {
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            if (cap.exposure.compensationSupported) {
                val ev = settings.evCompensation.coerceIn(cap.exposure.evMin, cap.exposure.evMax)
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, ev)
            }
            if (!isHighSpeedSession && cap.exposure.aeLockSupported) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AE_LOCK, settings.aeLock)
            }
        }

        // 5. White Balance & AWB Lock
        if (!isHighSpeedSession && settings.awbMode == "manual" && cap.whiteBalance.manualKelvinSupported) {
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_OFF)
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.COLOR_CORRECTION_MODE, CaptureRequest.COLOR_CORRECTION_MODE_TRANSFORM_MATRIX)
            if (builder.get(CaptureRequest.COLOR_CORRECTION_TRANSFORM) == null) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.COLOR_CORRECTION_TRANSFORM, identityColorTransform)
            }
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.COLOR_CORRECTION_GAINS, kelvinToRggbGains(settings.kelvin))
        } else {
            val awbInt = when (settings.awbMode) {
                "daylight" -> CaptureRequest.CONTROL_AWB_MODE_DAYLIGHT
                "cloudy" -> CaptureRequest.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT
                "incandescent" -> CaptureRequest.CONTROL_AWB_MODE_INCANDESCENT
                "fluorescent" -> CaptureRequest.CONTROL_AWB_MODE_FLUORESCENT
                else -> CaptureRequest.CONTROL_AWB_MODE_AUTO
            }
            if (cap.whiteBalance.modes.contains(settings.awbMode) || awbInt == CaptureRequest.CONTROL_AWB_MODE_AUTO) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AWB_MODE, awbInt)
            }
            if (!isHighSpeedSession && cap.whiteBalance.awbLockSupported) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_AWB_LOCK, settings.awbLock)
            }
        }

        // 6. Stabilization (mutually exclusive OIS vs EIS per Camera2 spec; EIS disabled in high-speed/8K/4K60)
        if (isHighSpeedSession) {
            if (cap.stabilization.eisSupported) {
                setKeyOnLogicalAndPhysical(
                    builder,
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE,
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF
                )
            }
        } else if (cap.stabilization.oisSupported) {
            setKeyOnLogicalAndPhysical(
                builder,
                CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE,
                if (settings.stabilizationEnabled) CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON
                else CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_OFF
            )
            if (cap.stabilization.eisSupported) {
                setKeyOnLogicalAndPhysical(
                    builder,
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE,
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF
                )
            }
        } else if (cap.stabilization.eisSupported) {
            val disableEis = (settings.width >= 3840 && settings.fps >= 60) ||
                settings.width > 4096 ||
                useMaxResolutionPixelMode
            val eisModes = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES) ?: IntArray(0)
            val hasStandardEis = eisModes.contains(CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_ON)
            val eisMode = when {
                !settings.stabilizationEnabled || disableEis -> CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF
                hasStandardEis -> CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON
                cap.stabilization.previewEisSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_PREVIEW_STABILIZATION
                else -> CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF
            }
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, eisMode)
        }

        // 7. Flash / Torch + Multi-level Brightness (Logical + Physical Sub-Camera Keys + OEM Vendor Keys)
        if (cap.flash.supported) {
            val flashMode = if (settings.torchEnabled) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
            setKeyOnLogicalAndPhysical(builder, CaptureRequest.FLASH_MODE, flashMode)

            if (settings.torchEnabled && cap.flash.strengthControlSupported) {
                val strength = settings.torchStrength.coerceIn(1, cap.flash.maxStrength)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                    setKeyOnLogicalAndPhysical(builder, CaptureRequest.FLASH_STRENGTH_LEVEL, strength)
                }
                for (vKey in vendorTorchKeys) {
                    setKeyOnLogicalAndPhysical(builder, vKey, strength)
                }
            }
        }

        // 8. Automatic Hardware Anti-Banding & Fast ISP Pipeline (regular sessions only)
        if (!isHighSpeedSession) {
            val abModes = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES) ?: IntArray(0)
            if (abModes.contains(CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_AUTO)) {
                setKeyOnLogicalAndPhysical(
                    builder,
                    CaptureRequest.CONTROL_AE_ANTIBANDING_MODE,
                    CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_AUTO
                )
            }

            val nrModes = chars.get(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES) ?: IntArray(0)
            if (nrModes.contains(CameraMetadata.NOISE_REDUCTION_MODE_FAST)) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.NOISE_REDUCTION_MODE, CaptureRequest.NOISE_REDUCTION_MODE_FAST)
            }

            val edgeModes = chars.get(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES) ?: IntArray(0)
            if (edgeModes.contains(CameraMetadata.EDGE_MODE_FAST)) {
                setKeyOnLogicalAndPhysical(builder, CaptureRequest.EDGE_MODE, CaptureRequest.EDGE_MODE_FAST)
            }
        }

        return builder
    }

    private fun selectBestFpsRange(
        chars: CameraCharacteristics,
        targetFps: Int,
        forSessionParameters: Boolean = false
    ): Range<Int> {
        val ranges = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
        if (ranges.isNullOrEmpty()) return Range(30, 30)

        // 1) Exact fixed range [targetFps, targetFps]
        ranges.firstOrNull { it.lower == targetFps && it.upper == targetFps }?.let { return it }
        // 2) Exact upper bound match [min..targetFps], preferring fixed / highest lower bound
        ranges.filter { it.upper == targetFps }.maxByOrNull { it.lower }?.let { return it }

        // 3) >=48fps: select tightest listed >=targetFps range if available; otherwise try unlisted
        //    Range(targetFps, targetFps) in live repeating requests (with automatic fallback if rejected)
        if (targetFps >= 48) {
            ranges.filter { it.upper >= targetFps }
                .sortedWith(compareBy<Range<Int>> { it.upper }.thenByDescending { it.lower })
                .firstOrNull()
                ?.let { return it }

            if (allowUnlisted60FpsRange && !forSessionParameters) {
                return Range(targetFps, targetFps)
            }
        }

        // 4) <=30fps (e.g. 15, 24, 25): prefer listed enclosing range (e.g. [15,30]) with smallest upper bound
        ranges.filter { it.lower <= targetFps && it.upper >= targetFps }
            .sortedWith(compareBy<Range<Int>> { it.upper }.thenByDescending { it.lower })
            .firstOrNull()
            ?.let { return it }

        return ranges.minByOrNull { abs(it.upper - targetFps) } ?: ranges.first()
    }

    private fun kelvinToRggbGains(kelvin: Int): RggbChannelVector {
        val temp = kelvin.coerceIn(2000, 10000) / 100.0
        val r: Double
        val g: Double
        val b: Double

        if (temp <= 66.0) {
            r = 255.0
            g = (99.4708025861 * ln(temp) - 161.1195681661).coerceIn(1.0, 255.0)
            b = if (temp <= 19.0) 1.0
            else (138.5177312231 * ln(temp - 10.0) - 305.0447927307).coerceIn(1.0, 255.0)
        } else {
            r = (329.698727446 * (temp - 60.0).pow(-0.1332047592)).coerceIn(1.0, 255.0)
            g = (288.1221695283 * (temp - 60.0).pow(-0.0755148492)).coerceIn(1.0, 255.0)
            b = 255.0
        }

        val normR = (r / 255.0).coerceAtLeast(0.15)
        val normG = (g / 255.0).coerceAtLeast(0.15)
        val normB = (b / 255.0).coerceAtLeast(0.15)
        val rawGainR = ((normG / normR) * 1.55).toFloat()
        val rawGainB = ((normG / normB) * 1.55).toFloat()
        val minGain = minOf(1.0f, rawGainR, rawGainB).coerceAtLeast(0.1f)
        val gainR = (rawGainR / minGain).coerceIn(1.0f, 4.0f)
        val gainG = (1.0f / minGain).coerceIn(1.0f, 4.0f)
        val gainB = (rawGainB / minGain).coerceIn(1.0f, 4.0f)
        return RggbChannelVector(gainR, gainG, gainG, gainB)
    }

    private val captureCallback = object : CameraCaptureSession.CaptureCallback() {
        override fun onCaptureCompleted(
            session: CameraCaptureSession,
            request: CaptureRequest,
            result: TotalCaptureResult
        ) {
            result.get(CaptureResult.SENSOR_SENSITIVITY)?.let { lastActiveIso = it }
            result.get(CaptureResult.SENSOR_EXPOSURE_TIME)?.let { lastActiveExposureTimeNs = it }
            result.get(CaptureResult.CONTROL_AF_STATE)?.let { state ->
                lastAfState = when (state) {
                    CaptureResult.CONTROL_AF_STATE_FOCUSED_LOCKED -> "FOCUSED_LOCKED"
                    CaptureResult.CONTROL_AF_STATE_PASSIVE_FOCUSED -> "PASSIVE_FOCUSED"
                    CaptureResult.CONTROL_AF_STATE_PASSIVE_SCAN -> "SCANNING"
                    CaptureResult.CONTROL_AF_STATE_ACTIVE_SCAN -> "ACTIVE_SCAN"
                    CaptureResult.CONTROL_AF_STATE_NOT_FOCUSED_LOCKED -> "NOT_FOCUSED"
                    else -> "INACTIVE"
                }
            }
        }
    }

    fun closeCamera() {
        val h = bgHandler
        if (h != null && Thread.currentThread() !== bgThread) {
            val latch = CountDownLatch(1)
            val posted = h.post {
                try {
                    closeCameraInternal()
                } finally {
                    latch.countDown()
                }
            }
            if (posted) {
                try {
                    latch.await(800, TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                }
                return
            }
        }
        closeCameraInternal()
    }

    private fun closeCameraInternal() {
        cancelPendingAfReset()
        try {
            captureSession?.stopRepeating()
        } catch (_: Exception) {
        }
        try {
            captureSession?.close()
        } catch (_: Exception) {
        }
        captureSession = null

        isHighSpeedSession = false
        activeHighSpeedRange = null
        activePhysicalCameraId = null
        useMaxResolutionPixelMode = false
        gpuZoomCallback = null
        currentGpuZoom = 1.0f
        try {
            cameraDevice?.close()
        } catch (_: Exception) {
        }
        cameraDevice = null
    }

    fun release() {
        closeCamera()
        stopBackgroundThread()
        fallbackExecutor.shutdownNow()
    }
}
