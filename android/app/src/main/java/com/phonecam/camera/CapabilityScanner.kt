package com.phonecam.camera

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.media.CamcorderProfile
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.util.Log
import android.util.Size
import com.phonecam.protocol.*
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Universal Android Camera2 + MediaCodec hardware capability scanner.
 * Computes the exact intersection of what each camera sensor and the device's
 * hardware video encoders genuinely support (API 26+).
 */
class CapabilityScanner(private val context: Context) {

    companion object {
        private const val TAG = "CapabilityScanner"

        // Standard video resolutions we prioritize (landscape WxH)
        private val STANDARD_RESOLUTIONS = listOf(
            Size(3840, 2160), // 4K UHD
            Size(2560, 1440), // 2K QHD
            Size(1920, 1080), // 1080p FHD
            Size(1600, 900),  // 900p
            Size(1280, 720),  // 720p HD
            Size(960, 540),   // 540p qHD
            Size(854, 480),   // 480p
            Size(640, 480),   // VGA 4:3
            Size(640, 360)    // 360p
        )

        private val TARGET_FPS_CANDIDATES = listOf(120, 60, 30, 24)
    }

    private data class CodecSupport(
        val mime: String,
        val key: String,
        val encoderName: String,
        val videoCaps: MediaCodecInfo.VideoCapabilities
    )

    fun scan(): DeviceCapabilities {
        val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val encoders = discoverHardwareEncoders()
        val supportedCodecKeys = encoders.map { it.key }.distinct().ifEmpty { listOf("h264") }

        val cameras = mutableListOf<CameraCapability>()
        val cameraIds = try {
            cameraManager.cameraIdList.toList()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to enumerate cameraIdList", e)
            emptyList()
        }

        // Track facing counts to produce clear labels even on multi-camera phones
        var backIndex = 0
        var frontIndex = 0

        for (id in cameraIds) {
            try {
                val chars = cameraManager.getCameraCharacteristics(id)
                val facingInt = chars.get(CameraCharacteristics.LENS_FACING) ?: continue
                val facing = when (facingInt) {
                    CameraCharacteristics.LENS_FACING_BACK -> "back"
                    CameraCharacteristics.LENS_FACING_FRONT -> "front"
                    else -> "external"
                }

                // Skip depth-only or monochrome-only auxiliary sensors that don't output standard MediaCodec frames
                val capsArr = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
                val hasBackwardCompat = capsArr.contains(
                    CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE
                )
                if (!hasBackwardCompat) continue

                val streamMap = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue
                val videoProfiles = buildVideoProfiles(id, chars, streamMap, encoders)
                if (videoProfiles.isEmpty()) continue

                val isLogical = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    capsArr.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA)
                } else false

                val focalLengths = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.toList() ?: emptyList()
                val label = buildCameraLabel(chars, facing, isLogical, focalLengths,
                    if (facing == "back") backIndex++ else frontIndex++)

                val zoomCap = buildZoomCapability(chars)
                val focusCap = buildFocusCapability(chars)
                val exposureCap = buildExposureCapability(chars, capsArr)
                val wbCap = buildWhiteBalanceCapability(chars, capsArr)
                val stabCap = buildStabilizationCapability(chars)
                val flashCap = buildFlashCapability(chars)

                val hwLevel = when (chars.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL)) {
                    CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_3 -> "LEVEL_3"
                    CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_FULL -> "FULL"
                    CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LIMITED -> "LIMITED"
                    CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LEGACY -> "LEGACY"
                    CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_EXTERNAL -> "EXTERNAL"
                    else -> "UNKNOWN"
                }

                val antiBanding = buildAntiBandingModes(chars)
                val noiseReduction = buildNoiseReductionModes(chars)
                val edgeModes = buildEdgeModes(chars)

                cameras.add(
                    CameraCapability(
                        id = id,
                        facing = facing,
                        label = label,
                        isLogicalMultiCamera = isLogical,
                        hardwareLevel = hwLevel,
                        sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90,
                        focalLengths = focalLengths,
                        videoProfiles = videoProfiles,
                        zoom = zoomCap,
                        focus = focusCap,
                        exposure = exposureCap,
                        whiteBalance = wbCap,
                        stabilization = stabCap,
                        flash = flashCap,
                        antiBandingModes = antiBanding,
                        noiseReductionModes = noiseReduction,
                        edgeModes = edgeModes
                    )
                )
            } catch (e: Exception) {
                Log.w(TAG, "Skipping inaccessible camera id=$id: ${e.message}")
            }
        }

        val manufacturer = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        val model = Build.MODEL
        val displayName = if (model.startsWith(manufacturer, ignoreCase = true)) model else "$manufacturer $model"

        val audioSources = mutableListOf("camcorder", "mic", "voice_communication")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            audioSources.add("unprocessed")
        }

        return DeviceCapabilities(
            device = DeviceInfo(
                manufacturer = manufacturer,
                model = model,
                displayName = displayName,
                androidVersion = Build.VERSION.RELEASE ?: "Unknown",
                sdkInt = Build.VERSION.SDK_INT
            ),
            supportedCodecs = supportedCodecKeys,
            audioSources = audioSources,
            cameras = cameras
        )
    }

    private fun discoverHardwareEncoders(): List<CodecSupport> {
        val result = mutableListOf<CodecSupport>()
        val codecList = MediaCodecList(MediaCodecList.REGULAR_CODECS)
        val targets = listOf(
            MediaFormat.MIMETYPE_VIDEO_AVC to "h264",
            MediaFormat.MIMETYPE_VIDEO_HEVC to "hevc"
        )

        for ((mime, key) in targets) {
            var bestHw: CodecSupport? = null
            var bestHwScore = -1.0
            var bestSw: CodecSupport? = null
            var bestSwScore = -1.0

            for (info in codecList.codecInfos) {
                if (!info.isEncoder) continue
                if (!info.supportedTypes.any { it.equals(mime, ignoreCase = true) }) continue

                val caps = try {
                    info.getCapabilitiesForType(mime)?.videoCapabilities
                } catch (_: Exception) {
                    null
                } ?: continue

                // Score encoder by max supported pixel-rate (prefers 4K60 primary HW encoder over auxiliary 1080p30 encoder)
                val maxW = caps.supportedWidths.upper.toDouble()
                val maxH = caps.supportedHeights.upper.toDouble()
                val maxRateAt1080 = try {
                    caps.getSupportedFrameRatesFor(1920, 1080).upper.toDouble()
                } catch (_: Exception) {
                    30.0
                }
                val score = maxW * maxH + maxRateAt1080 * 1_000_000.0

                val isHw = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    info.isHardwareAccelerated
                } else {
                    val lower = info.name.lowercase()
                    !lower.startsWith("omx.google.") && !lower.startsWith("c2.android.") && !lower.contains("sw")
                }

                val candidate = CodecSupport(mime, key, info.name, caps)
                if (isHw) {
                    if (score > bestHwScore) {
                        bestHwScore = score
                        bestHw = candidate
                    }
                } else {
                    if (score > bestSwScore) {
                        bestSwScore = score
                        bestSw = candidate
                    }
                }
            }

            val chosen = bestHw ?: bestSw
            if (chosen != null) {
                result.add(chosen)
            }
        }
        return result
    }

    private fun discoverCamcorderMaxFpsBySize(cameraId: String): Map<Pair<Int, Int>, Int> {
        val result = mutableMapOf<Pair<Int, Int>, Int>()
        val qualities = listOf(
            CamcorderProfile.QUALITY_2160P,
            CamcorderProfile.QUALITY_1080P,
            CamcorderProfile.QUALITY_720P,
            CamcorderProfile.QUALITY_480P,
            CamcorderProfile.QUALITY_HIGH_SPEED_2160P,
            CamcorderProfile.QUALITY_HIGH_SPEED_1080P,
            CamcorderProfile.QUALITY_HIGH_SPEED_720P,
            CamcorderProfile.QUALITY_HIGH_SPEED_480P
        )

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            for (q in qualities) {
                try {
                    val ep = CamcorderProfile.getAll(cameraId, q) ?: continue
                    for (vp in ep.videoProfiles) {
                        if (vp == null) continue
                        val key = vp.width to vp.height
                        val prev = result[key] ?: 0
                        if (vp.frameRate > prev) result[key] = vp.frameRate
                    }
                } catch (_: Exception) {
                }
            }
        }

        val intId = cameraId.toIntOrNull()
        if (intId != null) {
            for (q in qualities) {
                try {
                    if (CamcorderProfile.hasProfile(intId, q)) {
                        @Suppress("DEPRECATION")
                        val cp = CamcorderProfile.get(intId, q)
                        val key = cp.videoFrameWidth to cp.videoFrameHeight
                        val prev = result[key] ?: 0
                        if (cp.videoFrameRate > prev) result[key] = cp.videoFrameRate
                    }
                } catch (_: Exception) {
                }
            }
        }
        return result
    }

    private fun buildVideoProfiles(
        cameraId: String,
        chars: CameraCharacteristics,
        streamMap: android.hardware.camera2.params.StreamConfigurationMap,
        encoders: List<CodecSupport>
    ): List<VideoProfile> {
        val outputSizes = streamMap.getOutputSizes(MediaCodec::class.java)?.toList() ?: return emptyList()
        val highSpeedSizes = try {
            streamMap.highSpeedVideoSizes?.toList() ?: emptyList()
        } catch (_: Exception) {
            emptyList()
        }
        val aeRanges = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.toList() ?: emptyList()
        val camcorderFpsMap = discoverCamcorderMaxFpsBySize(cameraId)
        val aeMaxFps = aeRanges.maxOfOrNull { it.upper } ?: 30

        // Combine standard sizes found in MediaCodec outputs OR high-speed video sizes
        val allCameraSizes = (outputSizes + highSpeedSizes).distinctBy { it.width to it.height }
        val matchedSizes = STANDARD_RESOLUTIONS.filter { std ->
            allCameraSizes.any { it.width == std.width && it.height == std.height }
        }.toMutableList()

        if (matchedSizes.isEmpty()) {
            allCameraSizes
                .filter { it.width >= 640 && it.height >= 360 && it.width <= 3840 && it.width >= it.height }
                .sortedByDescending { it.width * it.height }
                .take(5)
                .forEach { matchedSizes.add(it) }
        }

        val profiles = mutableListOf<VideoProfile>()

        for (size in matchedSizes) {
            val minFrameDurationNs = try {
                streamMap.getOutputMinFrameDuration(MediaCodec::class.java, size)
            } catch (_: Exception) {
                0L
            }
            val sensorMaxFps = if (minFrameDurationNs > 0L) {
                (1_000_000_000.0 / minFrameDurationNs).roundToInt()
            } else {
                aeMaxFps
            }

            // Collect high-speed FPS ranges specifically available for this size
            val hsMaxFps = try {
                if (highSpeedSizes.any { it.width == size.width && it.height == size.height }) {
                    streamMap.getHighSpeedVideoFpsRangesFor(size)?.maxOfOrNull { it.upper } ?: 0
                } else 0
            } catch (_: Exception) {
                0
            }

            // CamcorderProfile / EncoderProfiles OEM-verified FPS (many Samsung/Xiaomi/OnePlus phones advertise 60fps here!)
            val camcorderMaxFps = camcorderFpsMap[size.width to size.height] ?: 0

            // Effective max FPS from all hardware indicators (don't let conservative 33ms minFrameDuration hide real 60fps!)
            val effectiveMaxFps = maxOf(sensorMaxFps, hsMaxFps, camcorderMaxFps)

            val cameraFpsList = TARGET_FPS_CANDIDATES.filter { fps ->
                val explicitAe = aeRanges.any { it.upper >= fps } && (sensorMaxFps >= fps - 1 || camcorderMaxFps >= fps || fps <= 60)
                val viaHighSpeed = hsMaxFps >= fps
                val viaCamcorder = camcorderMaxFps >= fps
                val viaSensor = fps <= effectiveMaxFps + 1 && (aeMaxFps >= fps || hsMaxFps >= fps || camcorderMaxFps >= fps)
                explicitAe || viaHighSpeed || viaCamcorder || viaSensor
            }.ifEmpty { listOf(30) }

            // Intersect with real MediaCodec encoder VideoCapabilities per codec (with 59.94fps tolerance)
            val validFpsSet = linkedSetOf<Int>()
            val validCodecsSet = linkedSetOf<String>()
            val fpsByCodec = linkedMapOf<String, List<Int>>()

            for (enc in encoders) {
                val encSupportedFps = cameraFpsList.filter { fps ->
                    try {
                        if (enc.videoCaps.areSizeAndRateSupported(size.width, size.height, fps.toDouble())) {
                            true
                        } else if (enc.videoCaps.isSizeSupported(size.width, size.height)) {
                            val maxRate = enc.videoCaps.getSupportedFrameRatesFor(size.width, size.height).upper
                            maxRate >= fps - 0.5
                        } else {
                            false
                        }
                    } catch (_: Exception) {
                        enc.videoCaps.isSizeSupported(size.width, size.height) && fps <= 30
                    }
                }.sorted()
                if (encSupportedFps.isNotEmpty()) {
                    validCodecsSet.add(enc.key)
                    validFpsSet.addAll(encSupportedFps)
                    fpsByCodec[enc.key] = encSupportedFps
                }
            }

            if (validCodecsSet.isNotEmpty() && validFpsSet.isNotEmpty()) {
                profiles.add(
                    VideoProfile(
                        width = size.width,
                        height = size.height,
                        fpsList = validFpsSet.sorted(),
                        codecs = validCodecsSet.toList(),
                        fpsByCodec = fpsByCodec
                    )
                )
            }
        }

        return profiles.sortedByDescending { it.width * it.height }
    }

    private fun buildCameraLabel(
        chars: CameraCharacteristics,
        facing: String,
        isLogical: Boolean,
        focalLengths: List<Float>,
        index: Int
    ): String {
        val prefix = when (facing) {
            "back" -> "Back"
            "front" -> "Front"
            else -> "External"
        }

        // Estimate 35mm equivalent focal length if sensor physical size is available
        val sensorSize = chars.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE)
        val focal = focalLengths.firstOrNull()
        val equiv35 = if (sensorSize != null && focal != null && sensorSize.width > 0f) {
            (focal * 36.0f / sensorSize.width).roundToInt()
        } else null

        val lensType = when {
            facing == "front" && index == 0 -> "Main"
            facing == "front" -> "Cam ${index + 1}"
            isLogical && index == 0 -> "Main (Multi-Lens)"
            equiv35 != null && equiv35 <= 19 -> "Ultra Wide (${equiv35}mm)"
            equiv35 != null && equiv35 in 20..36 -> "Wide (${equiv35}mm)"
            equiv35 != null && equiv35 in 37..95 -> "Telephoto (${equiv35}mm)"
            equiv35 != null && equiv35 > 95 -> "Periscope (${equiv35}mm)"
            index == 0 -> "Main"
            else -> "Lens ${index + 1}"
        }
        return "$prefix $lensType"
    }

    private fun buildZoomCapability(chars: CameraCharacteristics): ZoomCapability {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val ratioRange = chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
            if (ratioRange != null && ratioRange.upper > ratioRange.lower) {
                val minZ = (ratioRange.lower * 10f).roundToInt() / 10f
                val maxZ = (ratioRange.upper * 10f).roundToInt() / 10f
                return ZoomCapability(
                    supported = true,
                    min = minZ,
                    max = maxZ,
                    usesZoomRatio = true,
                    presets = generateZoomPresets(minZ, maxZ)
                )
            }
        }

        val maxDigital = chars.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM) ?: 1.0f
        return ZoomCapability(
            supported = maxDigital > 1.01f,
            min = 1.0f,
            max = ((maxDigital * 10f).roundToInt() / 10f).coerceAtLeast(1.0f),
            usesZoomRatio = false,
            presets = generateZoomPresets(1.0f, maxDigital)
        )
    }

    private fun generateZoomPresets(minZ: Float, maxZ: Float): List<Float> {
        val candidates = listOf(0.5f, 0.6f, 1.0f, 2.0f, 3.0f, 5.0f, 10.0f, 20.0f, 30.0f, 50.0f, 100.0f)
        val presets = mutableListOf<Float>()
        if (minZ < 0.95f) presets.add(minZ)
        for (c in candidates) {
            if (c >= minZ - 0.01f && c <= maxZ + 0.01f) {
                if (presets.none { abs(it - c) < 0.15f }) {
                    presets.add(c)
                }
            }
        }
        if (presets.none { abs(it - maxZ) < 0.5f } && maxZ > 1.2f) {
            presets.add(maxZ)
        }
        return presets.sorted().take(7)
    }

    private fun buildFocusCapability(chars: CameraCharacteristics): FocusCapability {
        val afModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
        val autoSupported = afModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO) ||
            afModes.contains(CameraMetadata.CONTROL_AF_MODE_AUTO)
        val maxAfRegions = chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF) ?: 0
        val minFocusDist = chars.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE) ?: 0f
        val manualSupported = afModes.contains(CameraMetadata.CONTROL_AF_MODE_OFF) && minFocusDist > 0f

        return FocusCapability(
            autoSupported = autoSupported,
            tapToFocusSupported = autoSupported && maxAfRegions > 0,
            manualSupported = manualSupported,
            minFocusDistance = minFocusDist
        )
    }

    private fun buildExposureCapability(
        chars: CameraCharacteristics,
        capsArr: IntArray
    ): ExposureCapability {
        val evRange = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE)
        val evStepRational = chars.get(CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP)
        val evStep = evStepRational?.toFloat() ?: 0.1f
        val compSupported = evRange != null && evRange.lower < evRange.upper

        val aeLockSupported = chars.get(CameraCharacteristics.CONTROL_AE_LOCK_AVAILABLE) ?: false

        val hasManualSensor = capsArr.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR)
        val isoRange = chars.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE)
        val expRange = chars.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE)
        val manualSupported = hasManualSensor && isoRange != null && expRange != null

        return ExposureCapability(
            compensationSupported = compSupported,
            evMin = evRange?.lower ?: 0,
            evMax = evRange?.upper ?: 0,
            evStep = evStep,
            aeLockSupported = aeLockSupported,
            manualSupported = manualSupported,
            isoMin = isoRange?.lower ?: 100,
            isoMax = isoRange?.upper ?: 3200,
            exposureTimeNsMin = expRange?.lower ?: 1_000_000L,
            exposureTimeNsMax = (expRange?.upper ?: 250_000_000L).coerceAtMost(1_000_000_000L)
        )
    }

    private fun buildWhiteBalanceCapability(
        chars: CameraCharacteristics,
        capsArr: IntArray
    ): WhiteBalanceCapability {
        val awbModes = chars.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES) ?: IntArray(0)
        val modeNames = mutableListOf<String>()
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_AUTO)) modeNames.add("auto")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_INCANDESCENT)) modeNames.add("incandescent")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_FLUORESCENT)) modeNames.add("fluorescent")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_DAYLIGHT)) modeNames.add("daylight")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT)) modeNames.add("cloudy")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_TWILIGHT)) modeNames.add("twilight")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_SHADE)) modeNames.add("shade")

        val hasManualPostProc = capsArr.contains(
            CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_POST_PROCESSING
        )
        val manualKelvin = hasManualPostProc && awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_OFF)
        if (manualKelvin) modeNames.add("manual")

        return WhiteBalanceCapability(
            modes = modeNames.ifEmpty { listOf("auto") },
            manualKelvinSupported = manualKelvin,
            kelvinMin = 2000,
            kelvinMax = 10000
        )
    }

    private fun buildStabilizationCapability(chars: CameraCharacteristics): StabilizationCapability {
        val oisModes = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION) ?: IntArray(0)
        val eisModes = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES) ?: IntArray(0)

        val oisSupported = oisModes.contains(CameraMetadata.LENS_OPTICAL_STABILIZATION_MODE_ON)
        val eisSupported = eisModes.contains(CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_ON)
        val previewEisSupported = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            eisModes.contains(CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_PREVIEW_STABILIZATION)
        } else false

        return StabilizationCapability(
            oisSupported = oisSupported,
            eisSupported = eisSupported || previewEisSupported,
            previewEisSupported = previewEisSupported
        )
    }

    private fun buildFlashCapability(chars: CameraCharacteristics): FlashCapability {
        val available = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) ?: false
        var strengthSupported = false
        var maxStrength = 1
        var defaultStrength = 1
        // IMPORTANT: FLASH_INFO_STRENGTH_MAXIMUM_LEVEL (API 33) is ONLY for out-of-session
        // CameraManager.turnOnTorchWithStrengthLevel(). In-session Camera2 torch dimming requires
        // API 35+ FLASH_TORCH_STRENGTH_MAX_LEVEL > 1 AND CaptureRequest.FLASH_STRENGTH_LEVEL support.
        if (available && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
            val hasRequestKey = try {
                chars.availableCaptureRequestKeys.any { it.name == CaptureRequest.FLASH_STRENGTH_LEVEL.name }
            } catch (_: Exception) {
                false
            }
            val torchMax = chars.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_MAX_LEVEL) ?: 1
            val torchDefault = chars.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_DEFAULT_LEVEL) ?: 1
            if (hasRequestKey && torchMax > 1) {
                strengthSupported = true
                maxStrength = torchMax
                defaultStrength = torchDefault.coerceIn(1, torchMax)
            }
        }
        return FlashCapability(
            supported = available,
            strengthControlSupported = strengthSupported,
            maxStrength = maxStrength,
            defaultStrength = defaultStrength
        )
    }

    private fun buildAntiBandingModes(chars: CameraCharacteristics): List<String> {
        val modes = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_ANTIBANDING_MODES) ?: IntArray(0)
        val list = mutableListOf<String>()
        if (modes.contains(CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_AUTO)) list.add("auto")
        if (modes.contains(CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_50HZ)) list.add("50hz")
        if (modes.contains(CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_60HZ)) list.add("60hz")
        if (modes.contains(CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_OFF)) list.add("off")
        return list.ifEmpty { listOf("auto") }
    }

    private fun buildNoiseReductionModes(chars: CameraCharacteristics): List<String> {
        val modes = chars.get(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES) ?: IntArray(0)
        val list = mutableListOf<String>()
        if (modes.contains(CameraMetadata.NOISE_REDUCTION_MODE_OFF)) list.add("off")
        if (modes.contains(CameraMetadata.NOISE_REDUCTION_MODE_FAST)) list.add("fast")
        if (modes.contains(CameraMetadata.NOISE_REDUCTION_MODE_HIGH_QUALITY)) list.add("high_quality")
        return list.ifEmpty { listOf("fast") }
    }

    private fun buildEdgeModes(chars: CameraCharacteristics): List<String> {
        val modes = chars.get(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES) ?: IntArray(0)
        val list = mutableListOf<String>()
        if (modes.contains(CameraMetadata.EDGE_MODE_OFF)) list.add("off")
        if (modes.contains(CameraMetadata.EDGE_MODE_FAST)) list.add("fast")
        if (modes.contains(CameraMetadata.EDGE_MODE_HIGH_QUALITY)) list.add("high_quality")
        return list.ifEmpty { listOf("fast") }
    }
}
