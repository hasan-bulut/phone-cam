package com.phonecam.protocol

import org.json.JSONArray
import org.json.JSONObject

data class DeviceInfo(
    val manufacturer: String,
    val model: String,
    val displayName: String,
    val androidVersion: String,
    val sdkInt: Int
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("manufacturer", manufacturer)
        put("model", model)
        put("displayName", displayName)
        put("androidVersion", androidVersion)
        put("sdkInt", sdkInt)
    }
}

data class VideoProfile(
    val width: Int,
    val height: Int,
    val fpsList: List<Int>,
    val codecs: List<String>,
    val fpsByCodec: Map<String, List<Int>> = emptyMap()
) {
    fun fpsForCodec(codec: String): List<Int> {
        return fpsByCodec[codec.lowercase()]?.takeIf { it.isNotEmpty() } ?: fpsList
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("width", width)
        put("height", height)
        put("fpsList", JSONArray(fpsList))
        put("codecs", JSONArray(codecs))
        if (fpsByCodec.isNotEmpty()) {
            val mapObj = JSONObject()
            for ((k, v) in fpsByCodec) {
                mapObj.put(k, JSONArray(v))
            }
            put("fpsByCodec", mapObj)
        }
    }
}

data class ZoomCapability(
    val supported: Boolean,
    val min: Float,
    val max: Float,
    val usesZoomRatio: Boolean,
    val presets: List<Float>
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("supported", supported)
        put("min", min.toDouble())
        put("max", max.toDouble())
        put("usesZoomRatio", usesZoomRatio)
        put("presets", JSONArray().apply { presets.forEach { put(it.toDouble()) } })
    }
}

data class FocusCapability(
    val autoSupported: Boolean,
    val tapToFocusSupported: Boolean,
    val manualSupported: Boolean,
    val minFocusDistance: Float
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("autoSupported", autoSupported)
        put("tapToFocusSupported", tapToFocusSupported)
        put("manualSupported", manualSupported)
        put("minFocusDistance", minFocusDistance.toDouble())
    }
}

data class ExposureCapability(
    val compensationSupported: Boolean,
    val evMin: Int,
    val evMax: Int,
    val evStep: Float,
    val aeLockSupported: Boolean,
    val manualSupported: Boolean,
    val isoMin: Int,
    val isoMax: Int,
    val exposureTimeNsMin: Long,
    val exposureTimeNsMax: Long
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("compensationSupported", compensationSupported)
        put("evMin", evMin)
        put("evMax", evMax)
        put("evStep", evStep.toDouble())
        put("aeLockSupported", aeLockSupported)
        put("manualSupported", manualSupported)
        put("isoMin", isoMin)
        put("isoMax", isoMax)
        put("exposureTimeNsMin", exposureTimeNsMin)
        put("exposureTimeNsMax", exposureTimeNsMax)
    }
}

data class WhiteBalanceCapability(
    val modes: List<String>,
    val manualKelvinSupported: Boolean,
    val kelvinMin: Int,
    val kelvinMax: Int,
    val awbLockSupported: Boolean = false
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("modes", JSONArray(modes))
        put("manualKelvinSupported", manualKelvinSupported)
        put("kelvinMin", kelvinMin)
        put("kelvinMax", kelvinMax)
        put("awbLockSupported", awbLockSupported)
    }
}

data class StabilizationCapability(
    val oisSupported: Boolean,
    val eisSupported: Boolean,
    val previewEisSupported: Boolean
) {
    val anySupported: Boolean
        get() = oisSupported || eisSupported

    fun toJson(): JSONObject = JSONObject().apply {
        put("oisSupported", oisSupported)
        put("eisSupported", eisSupported)
        put("previewEisSupported", previewEisSupported)
    }
}

data class FlashCapability(
    val supported: Boolean,
    val strengthControlSupported: Boolean,
    val maxStrength: Int,
    val defaultStrength: Int = 1,
    val inSessionStrengthSupported: Boolean = false,
    val flashPhysicalId: String? = null
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("supported", supported)
        put("strengthControlSupported", strengthControlSupported)
        put("inSessionStrengthSupported", inSessionStrengthSupported)
        put("maxStrength", maxStrength)
        put("defaultStrength", defaultStrength)
    }
}

data class CameraCapability(
    val id: String,
    val facing: String,
    val label: String,
    val isLogicalMultiCamera: Boolean,
    val hardwareLevel: String,
    val sensorOrientation: Int,
    val focalLengths: List<Float>,
    val videoProfiles: List<VideoProfile>,
    val zoom: ZoomCapability,
    val focus: FocusCapability,
    val exposure: ExposureCapability,
    val whiteBalance: WhiteBalanceCapability,
    val stabilization: StabilizationCapability,
    val flash: FlashCapability,
    val isPhysicalSubCamera: Boolean = false,
    val parentLogicalId: String? = null,
    val equivFocalMm: Int? = null,
    val apertures: List<Float> = emptyList(),
    val sensorMp: Float? = null
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("facing", facing)
        put("label", label)
        put("isLogicalMultiCamera", isLogicalMultiCamera)
        put("isPhysicalSubCamera", isPhysicalSubCamera)
        if (parentLogicalId != null) put("parentLogicalId", parentLogicalId)
        put("hardwareLevel", hardwareLevel)
        put("sensorOrientation", sensorOrientation)
        put("focalLengths", JSONArray().apply { focalLengths.forEach { put(it.toDouble()) } })
        if (equivFocalMm != null) put("equivFocalMm", equivFocalMm)
        put("apertures", JSONArray().apply { apertures.forEach { put(it.toDouble()) } })
        if (sensorMp != null) put("sensorMp", sensorMp.toDouble())
        put("videoProfiles", JSONArray().apply { videoProfiles.forEach { put(it.toJson()) } })
        put("zoom", zoom.toJson())
        put("focus", focus.toJson())
        put("exposure", exposure.toJson())
        put("whiteBalance", whiteBalance.toJson())
        put("stabilization", stabilization.toJson())
        put("flash", flash.toJson())
    }
}

data class DeviceCapabilities(
    val device: DeviceInfo,
    val supportedCodecs: List<String>,
    val audioSources: List<String>,
    val cameras: List<CameraCapability>
) {
    fun toCapabilitiesMessage(currentState: CameraSettings): JSONObject = JSONObject().apply {
        put("op", "CAPABILITIES")
        put("device", device.toJson())
        put("supportedCodecs", JSONArray(supportedCodecs))
        put("audioSources", JSONArray(audioSources))
        put("cameras", JSONArray().apply { cameras.forEach { put(it.toJson()) } })
        put("currentState", currentState.toJson())
    }
}

data class CameraSettings(
    val cameraId: String = "0",
    val videoEnabled: Boolean = true,
    val width: Int = 1920,
    val height: Int = 1080,
    val fps: Int = 30,
    val codec: String = "h264",
    val bitrateMbps: Float = 16f,
    val audioEnabled: Boolean = true,
    val audioSource: String = "camcorder",
    val audioChannels: Int = 1,
    val zoom: Float = 1.0f,
    val focusMode: String = "auto", // auto | manual
    val manualFocusDistance: Float = 0.0f,
    val afLock: Boolean = false,
    val exposureMode: String = "auto", // auto | manual
    val evCompensation: Int = 0,
    val aeLock: Boolean = false,
    val iso: Int = 200,
    val exposureTimeNs: Long = 16_666_666L,
    val awbMode: String = "auto", // auto | daylight | cloudy | incandescent | fluorescent | manual
    val awbLock: Boolean = false,
    val kelvin: Int = 5500,
    val aperture: Float = 0f,
    val stabilizationEnabled: Boolean = true,
    val torchEnabled: Boolean = false,
    val torchStrength: Int = 1,
    val rotation: Int = 0, // 0 | 90 | 180 | 270
    val mirrorH: Boolean = false,
    val screenDim: Boolean = false
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("cameraId", cameraId)
        put("videoEnabled", videoEnabled)
        put("width", width)
        put("height", height)
        put("fps", fps)
        put("codec", codec)
        put("bitrateMbps", bitrateMbps.toDouble())
        put("audioEnabled", audioEnabled)
        put("audioSource", audioSource)
        put("audioChannels", audioChannels)
        put("zoom", zoom.toDouble())
        put("focusMode", focusMode)
        put("manualFocusDistance", manualFocusDistance.toDouble())
        put("afLock", afLock)
        put("exposureMode", exposureMode)
        put("evCompensation", evCompensation)
        put("aeLock", aeLock)
        put("iso", iso)
        put("exposureTimeNs", exposureTimeNs)
        put("awbMode", awbMode)
        put("awbLock", awbLock)
        put("kelvin", kelvin)
        put("aperture", aperture.toDouble())
        put("stabilizationEnabled", stabilizationEnabled)
        put("torchEnabled", torchEnabled)
        put("torchStrength", torchStrength)
        put("rotation", rotation)
        put("mirrorH", mirrorH)
        put("screenDim", screenDim)
    }

    fun requiresVideoReconfigure(next: CameraSettings): Boolean {
        return videoEnabled != next.videoEnabled ||
            cameraId != next.cameraId ||
            width != next.width ||
            height != next.height ||
            fps != next.fps ||
            codec != next.codec
    }

    fun requiresAudioReconfigure(next: CameraSettings): Boolean {
        return audioEnabled != next.audioEnabled ||
            audioSource != next.audioSource ||
            audioChannels != next.audioChannels
    }

    fun merge(json: JSONObject): CameraSettings {
        fun str(key: String, def: String): String =
            if (json.has(key) && !json.isNull(key)) json.optString(key, def) else def

        fun bool(key: String, def: Boolean): Boolean =
            if (json.has(key) && !json.isNull(key)) {
                try { json.getBoolean(key) } catch (_: Exception) { def }
            } else def

        fun intVal(key: String, def: Int): Int =
            if (json.has(key) && !json.isNull(key)) {
                try { json.getInt(key) } catch (_: Exception) { def }
            } else def

        fun longVal(key: String, def: Long): Long =
            if (json.has(key) && !json.isNull(key)) {
                try { json.getLong(key) } catch (_: Exception) { def }
            } else def

        fun floatVal(key: String, def: Float): Float =
            if (json.has(key) && !json.isNull(key)) {
                try {
                    val v = json.getDouble(key).toFloat()
                    if (v.isFinite()) v else def
                } catch (_: Exception) { def }
            } else def

        val rawRot = intVal("rotation", rotation)
        val normRot = (((rawRot % 360) + 360) % 360).let { r ->
            when (r) {
                0, 90, 180, 270 -> r
                else -> ((r + 45) / 90 * 90) % 360
            }
        }

        return copy(
            cameraId = str("cameraId", cameraId),
            videoEnabled = bool("videoEnabled", videoEnabled),
            width = intVal("width", width).coerceIn(160, 8192),
            height = intVal("height", height).coerceIn(120, 4320),
            fps = intVal("fps", fps).coerceIn(1, 240),
            codec = str("codec", codec).lowercase(),
            bitrateMbps = floatVal("bitrateMbps", bitrateMbps).coerceIn(1f, 160f),
            audioEnabled = bool("audioEnabled", audioEnabled),
            audioSource = str("audioSource", audioSource),
            audioChannels = intVal("audioChannels", audioChannels).coerceIn(1, 2),
            zoom = floatVal("zoom", zoom).coerceIn(0.1f, 100f),
            focusMode = str("focusMode", focusMode),
            manualFocusDistance = floatVal("manualFocusDistance", manualFocusDistance).coerceAtLeast(0f),
            afLock = bool("afLock", afLock),
            exposureMode = str("exposureMode", exposureMode),
            evCompensation = intVal("evCompensation", evCompensation),
            aeLock = bool("aeLock", aeLock),
            iso = intVal("iso", iso).coerceAtLeast(1),
            exposureTimeNs = longVal("exposureTimeNs", exposureTimeNs).coerceAtLeast(1_000L),
            awbMode = str("awbMode", awbMode),
            awbLock = bool("awbLock", awbLock),
            kelvin = intVal("kelvin", kelvin).coerceIn(2000, 10000),
            aperture = floatVal("aperture", aperture).coerceAtLeast(0f),
            stabilizationEnabled = bool("stabilizationEnabled", stabilizationEnabled),
            torchEnabled = bool("torchEnabled", torchEnabled),
            torchStrength = intVal("torchStrength", torchStrength).coerceAtLeast(1),
            rotation = normRot,
            mirrorH = bool("mirrorH", mirrorH),
            screenDim = bool("screenDim", screenDim)
        )
    }

    companion object {
        fun defaultFor(capabilities: DeviceCapabilities): CameraSettings {
            val cam = capabilities.cameras.firstOrNull { it.facing == "back" }
                ?: capabilities.cameras.firstOrNull()
                ?: return CameraSettings()

            val preferredProfile = cam.videoProfiles.firstOrNull { it.width == 1920 && it.height == 1080 }
                ?: cam.videoProfiles.firstOrNull()
            val width = preferredProfile?.width ?: 1280
            val height = preferredProfile?.height ?: 720
            val codec = if (preferredProfile?.codecs?.contains("h264") == true) "h264"
                else preferredProfile?.codecs?.firstOrNull() ?: "h264"
            val codecFps = preferredProfile?.fpsForCodec(codec) ?: listOf(30)
            val fps = if (codecFps.contains(30)) 30 else codecFps.firstOrNull() ?: 30

            return CameraSettings(
                cameraId = cam.id,
                width = width,
                height = height,
                fps = fps,
                codec = codec,
                bitrateMbps = if (width >= 7680) 80f else if (width >= 3840) 40f else if (width >= 1920) 16f else 8f,
                zoom = 1.0f.coerceIn(cam.zoom.min, cam.zoom.max),
                iso = 200.coerceIn(cam.exposure.isoMin, cam.exposure.isoMax),
                exposureTimeNs = 16_666_666L.coerceIn(
                    cam.exposure.exposureTimeNsMin,
                    cam.exposure.exposureTimeNsMax
                ),
                aperture = cam.apertures.firstOrNull() ?: 0f,
                stabilizationEnabled = cam.stabilization.anySupported,
                torchStrength = cam.flash.defaultStrength.coerceIn(1, cam.flash.maxStrength.coerceAtLeast(1))
            )
        }
    }
}

data class TelemetryData(
    val actualFps: Float,
    val bitrateMbps: Float,
    val batteryPercent: Int,
    val batteryCharging: Boolean,
    val batteryTempC: Float,
    val activeIso: Int,
    val activeExposureTimeNs: Long,
    val afState: String,
    val droppedFrames: Int
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("op", "TELEMETRY")
        put("actualFps", actualFps.toDouble())
        put("bitrateMbps", bitrateMbps.toDouble())
        put("batteryPercent", batteryPercent)
        put("batteryCharging", batteryCharging)
        put("batteryTempC", batteryTempC.toDouble())
        put("activeIso", activeIso)
        put("activeExposureTimeNs", activeExposureTimeNs)
        put("afState", afState)
        put("droppedFrames", droppedFrames)
    }
}
