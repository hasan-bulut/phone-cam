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
    val kelvinMax: Int
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("modes", JSONArray(modes))
        put("manualKelvinSupported", manualKelvinSupported)
        put("kelvinMin", kelvinMin)
        put("kelvinMax", kelvinMax)
    }
}

data class StabilizationCapability(
    val oisSupported: Boolean,
    val eisSupported: Boolean,
    val previewEisSupported: Boolean
) {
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
    val defaultStrength: Int = 1
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("supported", supported)
        put("strengthControlSupported", strengthControlSupported)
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
    val antiBandingModes: List<String>,
    val noiseReductionModes: List<String>,
    val edgeModes: List<String>
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("facing", facing)
        put("label", label)
        put("isLogicalMultiCamera", isLogicalMultiCamera)
        put("hardwareLevel", hardwareLevel)
        put("sensorOrientation", sensorOrientation)
        put("focalLengths", JSONArray().apply { focalLengths.forEach { put(it.toDouble()) } })
        put("videoProfiles", JSONArray().apply { videoProfiles.forEach { put(it.toJson()) } })
        put("zoom", zoom.toJson())
        put("focus", focus.toJson())
        put("exposure", exposure.toJson())
        put("whiteBalance", whiteBalance.toJson())
        put("stabilization", stabilization.toJson())
        put("flash", flash.toJson())
        put("antiBandingModes", JSONArray(antiBandingModes))
        put("noiseReductionModes", JSONArray(noiseReductionModes))
        put("edgeModes", JSONArray(edgeModes))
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
    val keyframeIntervalSec: Int = 1,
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
    val awbMode: String = "auto", // auto | incandescent | fluorescent | daylight | cloudy | twilight | shade | manual
    val kelvin: Int = 5500,
    val oisEnabled: Boolean = true,
    val eisEnabled: Boolean = true,
    val torchEnabled: Boolean = false,
    val torchStrength: Int = 1,
    val antiBanding: String = "auto", // auto | 50hz | 60hz | off
    val noiseReduction: String = "fast", // off | fast | high_quality
    val edgeMode: String = "fast", // off | fast | high_quality
    val rotation: Int = 0, // 0 | 90 | 180 | 270
    val mirrorH: Boolean = false,
    val mirrorV: Boolean = false,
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
        put("keyframeIntervalSec", keyframeIntervalSec)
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
        put("kelvin", kelvin)
        put("oisEnabled", oisEnabled)
        put("eisEnabled", eisEnabled)
        put("torchEnabled", torchEnabled)
        put("torchStrength", torchStrength)
        put("antiBanding", antiBanding)
        put("noiseReduction", noiseReduction)
        put("edgeMode", edgeMode)
        put("rotation", rotation)
        put("mirrorH", mirrorH)
        put("mirrorV", mirrorV)
        put("screenDim", screenDim)
    }

    fun requiresVideoReconfigure(next: CameraSettings): Boolean {
        return cameraId != next.cameraId ||
            width != next.width ||
            height != next.height ||
            fps != next.fps ||
            codec != next.codec ||
            keyframeIntervalSec != next.keyframeIntervalSec
    }

    fun requiresAudioReconfigure(next: CameraSettings): Boolean {
        return audioEnabled != next.audioEnabled ||
            audioSource != next.audioSource ||
            audioChannels != next.audioChannels
    }

    fun merge(json: JSONObject): CameraSettings {
        return copy(
            cameraId = if (json.has("cameraId")) json.getString("cameraId") else cameraId,
            videoEnabled = if (json.has("videoEnabled")) json.getBoolean("videoEnabled") else videoEnabled,
            width = if (json.has("width")) json.getInt("width") else width,
            height = if (json.has("height")) json.getInt("height") else height,
            fps = if (json.has("fps")) json.getInt("fps") else fps,
            codec = if (json.has("codec")) json.getString("codec").lowercase() else codec,
            bitrateMbps = if (json.has("bitrateMbps")) json.getDouble("bitrateMbps").toFloat().coerceIn(1f, 120f) else bitrateMbps,
            keyframeIntervalSec = if (json.has("keyframeIntervalSec")) json.getInt("keyframeIntervalSec").coerceIn(1, 10) else keyframeIntervalSec,
            audioEnabled = if (json.has("audioEnabled")) json.getBoolean("audioEnabled") else audioEnabled,
            audioSource = if (json.has("audioSource")) json.getString("audioSource") else audioSource,
            audioChannels = if (json.has("audioChannels")) json.getInt("audioChannels").coerceIn(1, 2) else audioChannels,
            zoom = if (json.has("zoom")) json.getDouble("zoom").toFloat() else zoom,
            focusMode = if (json.has("focusMode")) json.getString("focusMode") else focusMode,
            manualFocusDistance = if (json.has("manualFocusDistance")) json.getDouble("manualFocusDistance").toFloat() else manualFocusDistance,
            afLock = if (json.has("afLock")) json.getBoolean("afLock") else afLock,
            exposureMode = if (json.has("exposureMode")) json.getString("exposureMode") else exposureMode,
            evCompensation = if (json.has("evCompensation")) json.getInt("evCompensation") else evCompensation,
            aeLock = if (json.has("aeLock")) json.getBoolean("aeLock") else aeLock,
            iso = if (json.has("iso")) json.getInt("iso") else iso,
            exposureTimeNs = if (json.has("exposureTimeNs")) json.getLong("exposureTimeNs") else exposureTimeNs,
            awbMode = if (json.has("awbMode")) json.getString("awbMode") else awbMode,
            kelvin = if (json.has("kelvin")) json.getInt("kelvin").coerceIn(2000, 10000) else kelvin,
            oisEnabled = if (json.has("oisEnabled")) json.getBoolean("oisEnabled") else oisEnabled,
            eisEnabled = if (json.has("eisEnabled")) json.getBoolean("eisEnabled") else eisEnabled,
            torchEnabled = if (json.has("torchEnabled")) json.getBoolean("torchEnabled") else torchEnabled,
            torchStrength = if (json.has("torchStrength")) json.getInt("torchStrength").coerceAtLeast(1) else torchStrength,
            antiBanding = if (json.has("antiBanding")) json.getString("antiBanding") else antiBanding,
            noiseReduction = if (json.has("noiseReduction")) json.getString("noiseReduction") else noiseReduction,
            edgeMode = if (json.has("edgeMode")) json.getString("edgeMode") else edgeMode,
            rotation = if (json.has("rotation")) json.getInt("rotation") else rotation,
            mirrorH = if (json.has("mirrorH")) json.getBoolean("mirrorH") else mirrorH,
            mirrorV = if (json.has("mirrorV")) json.getBoolean("mirrorV") else mirrorV,
            screenDim = if (json.has("screenDim")) json.getBoolean("screenDim") else screenDim
        )
    }

    companion object {
        fun defaultFor(capabilities: DeviceCapabilities): CameraSettings {
            val cam = capabilities.cameras.firstOrNull { it.facing == "back" }
                ?: capabilities.cameras.firstOrNull()
                ?: return CameraSettings()

            // Pick a clean default (prefer 1080p @ 30/60, otherwise highest available)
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
                bitrateMbps = if (width >= 3840) 40f else if (width >= 1920) 16f else 8f,
                zoom = 1.0f.coerceIn(cam.zoom.min, cam.zoom.max),
                iso = 200.coerceIn(cam.exposure.isoMin, cam.exposure.isoMax),
                exposureTimeNs = 16_666_666L.coerceIn(
                    cam.exposure.exposureTimeNsMin,
                    cam.exposure.exposureTimeNsMax
                ),
                oisEnabled = cam.stabilization.oisSupported,
                eisEnabled = cam.stabilization.eisSupported,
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
