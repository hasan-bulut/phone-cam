package com.phonecam.camera

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Rect
import android.hardware.camera2.*
import android.hardware.camera2.params.MeteringRectangle
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.RggbChannelVector
import android.hardware.camera2.params.SessionConfiguration
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Range
import android.view.Surface
import com.phonecam.protocol.CameraCapability
import com.phonecam.protocol.CameraSettings
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Universal Camera2 controller supporting hot-reloadable controls across
 * LEGACY / LIMITED / FULL / LEVEL_3 Android devices (API 26+).
 */
class Camera2Controller(
    private val context: Context,
    private val onError: (code: String, message: String) -> Unit
) {
    companion object {
        private const val TAG = "Camera2Controller"
    }

    private val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    private val sessionExecutor = Executors.newSingleThreadExecutor()

    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var activeCharacteristics: CameraCharacteristics? = null
    private var activeCapability: CameraCapability? = null
    private var activeSettings: CameraSettings = CameraSettings()
    private var activeSurfaces: List<Surface> = emptyList()

    // Live sensor telemetry read from TotalCaptureResult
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

    @SuppressLint("MissingPermission")
    fun openAndStart(
        settings: CameraSettings,
        capability: CameraCapability,
        surfaces: List<Surface>
    ): Boolean {
        startBackgroundThread()
        closeCamera()

        activeSettings = settings
        activeCapability = capability
        activeSurfaces = surfaces
        activeCharacteristics = try {
            cameraManager.getCameraCharacteristics(settings.cameraId)
        } catch (e: Exception) {
            onError("CAMERA_CHAR_ERROR", "Cannot read camera ${settings.cameraId}: ${e.message}")
            return false
        }

        val openLatch = CountDownLatch(1)
        var openError: String? = null

        try {
            cameraManager.openCamera(
                settings.cameraId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        cameraDevice = camera
                        openLatch.countDown()
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        if (cameraDevice == camera) cameraDevice = null
                        openError = "Camera disconnected"
                        openLatch.countDown()
                        onError("CAMERA_DISCONNECTED", "Camera was disconnected.")
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        if (cameraDevice == camera) cameraDevice = null
                        openError = "Camera open error code $error"
                        openLatch.countDown()
                        onError("CAMERA_OPEN_ERROR", "Camera error code: $error")
                    }
                },
                bgHandler
            )
        } catch (e: Exception) {
            onError("CAMERA_OPEN_EXCEPTION", e.message ?: "Failed to open camera")
            return false
        }

        if (!openLatch.await(4, TimeUnit.SECONDS) || cameraDevice == null) {
            onError("CAMERA_OPEN_TIMEOUT", openError ?: "Timed out opening camera")
            return false
        }

        return createSessionAndStartRepeating()
    }

    private fun createSessionAndStartRepeating(): Boolean {
        val device = cameraDevice ?: return false
        val surfaces = activeSurfaces.filter { it.isValid }
        if (surfaces.isEmpty()) return false

        val sessionLatch = CountDownLatch(1)
        var configured = false

        val stateCallback = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(session: CameraCaptureSession) {
                captureSession = session
                configured = true
                applySettingsLocked(activeSettings)
                sessionLatch.countDown()
            }

            override fun onConfigureFailed(session: CameraCaptureSession) {
                configured = false
                sessionLatch.countDown()
                onError("SESSION_CONFIG_FAILED", "Failed to configure Camera2 capture session for selected resolution/FPS.")
            }
        }

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                val outputConfigs = surfaces.map { OutputConfiguration(it) }
                val sessionConfig = SessionConfiguration(
                    SessionConfiguration.SESSION_REGULAR,
                    outputConfigs,
                    sessionExecutor,
                    stateCallback
                )
                device.createCaptureSession(sessionConfig)
            } else {
                @Suppress("DEPRECATION")
                device.createCaptureSession(surfaces, stateCallback, bgHandler)
            }
        } catch (e: Exception) {
            onError("SESSION_EXCEPTION", e.message ?: "Error creating capture session")
            return false
        }

        sessionLatch.await(4, TimeUnit.SECONDS)
        return configured
    }

    /**
     * Hot-reload live camera controls without restarting the stream or capture session.
     */
    fun applyLiveSettings(newSettings: CameraSettings) {
        activeSettings = newSettings
        bgHandler?.post {
            applySettingsLocked(newSettings)
        }
    }

    /**
     * Trigger tap-to-focus & metering at normalized (x, y) coordinates (0..1).
     */
    fun triggerTapFocus(normX: Float, normY: Float) {
        bgHandler?.post {
            val session = captureSession ?: return@post
            val chars = activeCharacteristics ?: return@post
            val cap = activeCapability ?: return@post
            if (!cap.focus.tapToFocusSupported) return@post

            val sensorRect = chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE) ?: return@post
            val clampedX = normX.coerceIn(0.05f, 0.95f)
            val clampedY = normY.coerceIn(0.05f, 0.95f)

            val cx = (clampedX * sensorRect.width()).roundToInt()
            val cy = (clampedY * sensorRect.height()).roundToInt()
            val halfW = (sensorRect.width() * 0.08f).roundToInt().coerceAtLeast(64)
            val halfH = (sensorRect.height() * 0.08f).roundToInt().coerceAtLeast(64)

            val region = Rect(
                (cx - halfW).coerceIn(0, sensorRect.width() - 1),
                (cy - halfH).coerceIn(0, sensorRect.height() - 1),
                (cx + halfW).coerceIn(1, sensorRect.width()),
                (cy + halfH).coerceIn(1, sensorRect.height())
            )
            val meteringRect = MeteringRectangle(region, MeteringRectangle.METERING_WEIGHT_MAX - 1)

            try {
                // Step 1: Send single trigger capture for AF/AE convergence
                val triggerBuilder = buildCaptureRequest(activeSettings) ?: return@post
                triggerBuilder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                triggerBuilder.set(CaptureRequest.CONTROL_AF_REGIONS, arrayOf(meteringRect))
                if ((chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE) ?: 0) > 0) {
                    triggerBuilder.set(CaptureRequest.CONTROL_AE_REGIONS, arrayOf(meteringRect))
                }
                triggerBuilder.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START)
                session.capture(triggerBuilder.build(), captureCallback, bgHandler)

                // Step 2: Update repeating request with the metering regions (unless locked)
                val repBuilder = buildCaptureRequest(activeSettings) ?: return@post
                repBuilder.set(CaptureRequest.CONTROL_AF_REGIONS, arrayOf(meteringRect))
                if ((chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE) ?: 0) > 0) {
                    repBuilder.set(CaptureRequest.CONTROL_AE_REGIONS, arrayOf(meteringRect))
                }
                repBuilder.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_IDLE)
                session.setRepeatingRequest(repBuilder.build(), captureCallback, bgHandler)
            } catch (e: Exception) {
                Log.w(TAG, "Tap-to-focus failed: ${e.message}")
            }
        }
    }

    private fun applySettingsLocked(settings: CameraSettings) {
        val session = captureSession ?: return
        try {
            val builder = buildCaptureRequest(settings) ?: return
            session.setRepeatingRequest(builder.build(), captureCallback, bgHandler)
        } catch (e: Exception) {
            Log.w(TAG, "setRepeatingRequest failed: ${e.message}")
        }
    }

    private fun buildCaptureRequest(settings: CameraSettings): CaptureRequest.Builder? {
        val device = cameraDevice ?: return null
        val chars = activeCharacteristics ?: return null
        val cap = activeCapability ?: return null

        val builder = device.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
        for (surface in activeSurfaces) {
            if (surface.isValid) {
                builder.addTarget(surface)
            }
        }

        // 1. Target FPS range
        val fpsRange = selectBestFpsRange(chars, settings.fps)
        builder.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, fpsRange)

        // 2. Zoom (API 30+ CONTROL_ZOOM_RATIO vs universal SCALER_CROP_REGION fallback)
        if (cap.zoom.supported) {
            val clampedZoom = settings.zoom.coerceIn(cap.zoom.min, cap.zoom.max)
            if (cap.zoom.usesZoomRatio && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.set(CaptureRequest.CONTROL_ZOOM_RATIO, clampedZoom)
            } else {
                val activeArray = chars.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
                if (activeArray != null) {
                    val cropW = (activeArray.width() / clampedZoom).roundToInt().coerceAtLeast(1)
                    val cropH = (activeArray.height() / clampedZoom).roundToInt().coerceAtLeast(1)
                    val left = (activeArray.width() - cropW) / 2
                    val top = (activeArray.height() - cropH) / 2
                    builder.set(CaptureRequest.SCALER_CROP_REGION, Rect(left, top, left + cropW, top + cropH))
                }
            }
        }

        // 3. Focus (Auto / AF Lock / Manual Diopters)
        if (settings.focusMode == "manual" && cap.focus.manualSupported) {
            builder.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_OFF)
            val dist = settings.manualFocusDistance.coerceIn(0f, cap.focus.minFocusDistance)
            builder.set(CaptureRequest.LENS_FOCUS_DISTANCE, dist)
        } else if (cap.focus.autoSupported) {
            val afModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
            val mode = when {
                settings.afLock && afModes.contains(CameraMetadata.CONTROL_AF_MODE_AUTO) ->
                    CaptureRequest.CONTROL_AF_MODE_AUTO
                afModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO) ->
                    CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO
                else -> CaptureRequest.CONTROL_AF_MODE_AUTO
            }
            builder.set(CaptureRequest.CONTROL_AF_MODE, mode)
        }

        // 4. Exposure (Auto + EV + AE Lock OR Manual ISO + Shutter)
        if (settings.exposureMode == "manual" && cap.exposure.manualSupported) {
            builder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_OFF)
            val iso = settings.iso.coerceIn(cap.exposure.isoMin, cap.exposure.isoMax)
            val expNs = settings.exposureTimeNs.coerceIn(
                cap.exposure.exposureTimeNsMin,
                cap.exposure.exposureTimeNsMax
            )
            builder.set(CaptureRequest.SENSOR_SENSITIVITY, iso)
            builder.set(CaptureRequest.SENSOR_EXPOSURE_TIME, expNs)
        } else {
            builder.set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
            if (cap.exposure.compensationSupported) {
                val ev = settings.evCompensation.coerceIn(cap.exposure.evMin, cap.exposure.evMax)
                builder.set(CaptureRequest.CONTROL_AE_EXPOSURE_COMPENSATION, ev)
            }
            if (cap.exposure.aeLockSupported) {
                builder.set(CaptureRequest.CONTROL_AE_LOCK, settings.aeLock)
            }
        }

        // 5. White Balance (Auto / Presets / Manual Kelvin via RggbChannelVector)
        if (settings.awbMode == "manual" && cap.whiteBalance.manualKelvinSupported) {
            builder.set(CaptureRequest.CONTROL_AWB_MODE, CaptureRequest.CONTROL_AWB_MODE_OFF)
            builder.set(CaptureRequest.COLOR_CORRECTION_MODE, CaptureRequest.COLOR_CORRECTION_MODE_TRANSFORM_MATRIX)
            builder.set(CaptureRequest.COLOR_CORRECTION_GAINS, kelvinToRggbGains(settings.kelvin))
        } else {
            val awbInt = when (settings.awbMode) {
                "incandescent" -> CaptureRequest.CONTROL_AWB_MODE_INCANDESCENT
                "fluorescent" -> CaptureRequest.CONTROL_AWB_MODE_FLUORESCENT
                "daylight" -> CaptureRequest.CONTROL_AWB_MODE_DAYLIGHT
                "cloudy" -> CaptureRequest.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT
                "twilight" -> CaptureRequest.CONTROL_AWB_MODE_TWILIGHT
                "shade" -> CaptureRequest.CONTROL_AWB_MODE_SHADE
                else -> CaptureRequest.CONTROL_AWB_MODE_AUTO
            }
            if (cap.whiteBalance.modes.contains(settings.awbMode) || awbInt == CaptureRequest.CONTROL_AWB_MODE_AUTO) {
                builder.set(CaptureRequest.CONTROL_AWB_MODE, awbInt)
            }
        }

        // 6. Stabilization (OIS & EIS)
        if (cap.stabilization.oisSupported) {
            builder.set(
                CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE,
                if (settings.oisEnabled) CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_ON
                else CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_OFF
            )
        }
        if (cap.stabilization.eisSupported) {
            val eisMode = when {
                !settings.eisEnabled -> CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF
                cap.stabilization.previewEisSupported && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU ->
                    CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_PREVIEW_STABILIZATION
                else -> CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_ON
            }
            builder.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, eisMode)
        }

        // 7. Flash / Torch (+ API 35 strength level when supported)
        if (cap.flash.supported) {
            builder.set(
                CaptureRequest.FLASH_MODE,
                if (settings.torchEnabled) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
            )
            if (settings.torchEnabled && cap.flash.strengthControlSupported && Build.VERSION.SDK_INT >= 35) {
                try {
                    val strength = settings.torchStrength.coerceIn(1, cap.flash.maxStrength)
                    builder.set(CaptureRequest.FLASH_STRENGTH_LEVEL, strength)
                } catch (_: Exception) {
                }
            }
        }

        // 8. Anti-banding (prevent 50Hz/60Hz indoor flicker)
        val abInt = when (settings.antiBanding) {
            "50hz" -> CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_50HZ
            "60hz" -> CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_60HZ
            "off" -> CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_OFF
            else -> CaptureRequest.CONTROL_AE_ANTIBANDING_MODE_AUTO
        }
        if (cap.antiBandingModes.contains(settings.antiBanding)) {
            builder.set(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE, abInt)
        }

        // 9. Noise Reduction & Edge Enhancement
        val nrInt = when (settings.noiseReduction) {
            "off" -> CaptureRequest.NOISE_REDUCTION_MODE_OFF
            "high_quality" -> CaptureRequest.NOISE_REDUCTION_MODE_HIGH_QUALITY
            else -> CaptureRequest.NOISE_REDUCTION_MODE_FAST
        }
        if (cap.noiseReductionModes.contains(settings.noiseReduction)) {
            builder.set(CaptureRequest.NOISE_REDUCTION_MODE, nrInt)
        }

        val edgeInt = when (settings.edgeMode) {
            "off" -> CaptureRequest.EDGE_MODE_OFF
            "high_quality" -> CaptureRequest.EDGE_MODE_HIGH_QUALITY
            else -> CaptureRequest.EDGE_MODE_FAST
        }
        if (cap.edgeModes.contains(settings.edgeMode)) {
            builder.set(CaptureRequest.EDGE_MODE, edgeInt)
        }

        return builder
    }

    private fun selectBestFpsRange(chars: CameraCharacteristics, targetFps: Int): Range<Int> {
        val ranges = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
            ?: return Range(targetFps, targetFps)

        // Prefer fixed [target, target] for rock-steady video frame pacing
        ranges.firstOrNull { it.lower == targetFps && it.upper == targetFps }?.let { return it }
        // Next prefer variable range ending at targetFps with highest lower bound
        ranges.filter { it.upper == targetFps }.maxByOrNull { it.lower }?.let { return it }
        // Fallback to closest upper bound
        return ranges.minByOrNull { kotlin.math.abs(it.upper - targetFps) } ?: Range(30, 30)
    }

    /**
     * Converts color temperature in Kelvin (2000K..10000K) into Camera2 RGGB channel gains.
     */
    private fun kelvinToRggbGains(kelvin: Int): RggbChannelVector {
        val temp = kelvin.coerceIn(2000, 10000) / 100.0
        val r: Double
        val g: Double
        val b: Double

        if (temp <= 66.0) {
            r = 255.0
            g = (99.4708025861 * ln(temp) - 161.1195681661).coerceIn(0.0, 255.0)
            b = if (temp <= 19.0) 0.0
            else (138.5177312231 * ln(temp - 10.0) - 305.0447927307).coerceIn(0.0, 255.0)
        } else {
            r = (329.698727446 * (temp - 60.0).pow(-0.1332047592)).coerceIn(0.0, 255.0)
            g = (288.1221695283 * (temp - 60.0).pow(-0.0755148492)).coerceIn(0.0, 255.0)
            b = 255.0
        }

        // Normalize around green = 1.0 and invert color cast to produce WB compensation gains
        val normG = (g / 255.0).coerceAtLeast(0.25)
        val gainR = ((r / 255.0) / normG * 1.6).toFloat().coerceIn(0.5f, 4.0f)
        val gainB = ((b / 255.0) / normG * 1.6).toFloat().coerceIn(0.5f, 4.0f)
        return RggbChannelVector(gainR, 1.0f, 1.0f, gainB)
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
        try {
            captureSession?.stopRepeating()
        } catch (_: Exception) {
        }
        try {
            captureSession?.close()
        } catch (_: Exception) {
        }
        captureSession = null

        try {
            cameraDevice?.close()
        } catch (_: Exception) {
        }
        cameraDevice = null
    }

    fun release() {
        closeCamera()
        stopBackgroundThread()
        sessionExecutor.shutdownNow()
    }
}
