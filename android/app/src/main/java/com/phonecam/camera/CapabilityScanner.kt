package com.phonecam.camera

import android.content.Context
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.params.StreamConfigurationMap
import android.media.CamcorderProfile
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.MediaRecorder
import android.os.Build
import android.util.Log
import android.util.Size
import com.phonecam.protocol.*
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Universal Android Camera2 + MediaCodec hardware capability scanner.
 * Discovers full device capabilities including 8K (7680x4320 / 8192x4320) via both regular
 * and MAXIMUM_RESOLUTION stream maps, all FPS tiers (15..240), hidden physical sub-lenses,
 * apertures, AWB lock, color effects, and in-session vs standalone torch strength support.
 */
class CapabilityScanner(private val context: Context) {

    companion object {
        private const val TAG = "CapabilityScanner"
        private const val QUALITY_8KUHD_API31 = 13
        private const val QUALITY_8KUHD_SAMSUNG = 3001

        // Prioritized cinema & broadcast video resolutions (landscape WxH)
        private val KNOWN_VIDEO_RESOLUTIONS = listOf(
            Size(8192, 4320), // 8K DCI
            Size(7680, 4320), // 8K UHD
            Size(5760, 3240), // 6K UHD
            Size(5120, 2880), // 5K UHD
            Size(4096, 2160), // 4K DCI
            Size(3840, 2160), // 4K UHD
            Size(3840, 1644), // 4K 21:9 Cinema
            Size(3264, 1836), // 3.2K 16:9
            Size(2880, 1620), // 2.8K 16:9
            Size(2560, 1440), // 2K QHD
            Size(2560, 1080), // UWHD 21:9
            Size(1920, 1440), // 1440p 4:3
            Size(1920, 1080), // 1080p FHD
            Size(1600, 900),  // 900p 16:9
            Size(1440, 1080), // 1080p 4:3
            Size(1280, 960),  // 960p 4:3
            Size(1280, 720),  // 720p HD
            Size(960, 540),   // 540p qHD
            Size(854, 480),   // 480p FWVGA
            Size(640, 480),   // 480p VGA
            Size(640, 360)    // 360p nHD
        )

        private val TARGET_FPS_CANDIDATES = listOf(240, 120, 90, 60, 50, 48, 30, 25, 24, 15)
    }

    private data class EncoderGroup(
        val mime: String,
        val key: String,
        val encoders: List<SingleEncoder>
    )

    private data class SingleEncoder(
        val name: String,
        val isHardware: Boolean,
        val videoCaps: MediaCodecInfo.VideoCapabilities
    )

    private val probeCache = java.util.concurrent.ConcurrentHashMap<String, Boolean>()

    fun scan(): DeviceCapabilities {
        val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val encoderGroups = discoverEncoders()
        val supportedCodecKeys = encoderGroups.map { it.key }.distinct().ifEmpty { listOf("h264") }

        val cameras = mutableListOf<CameraCapability>()
        val cameraIds = try {
            cameraManager.cameraIdList.toList()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to enumerate cameraIdList", e)
            emptyList()
        }
        val topLevelIds = cameraIds.toSet()

        var backIndex = 0
        var frontIndex = 0
        var externalIndex = 0

        for (id in cameraIds) {
            try {
                val chars = cameraManager.getCameraCharacteristics(id)
                val facingInt = chars.get(CameraCharacteristics.LENS_FACING) ?: continue
                val facing = when (facingInt) {
                    CameraCharacteristics.LENS_FACING_BACK -> "back"
                    CameraCharacteristics.LENS_FACING_FRONT -> "front"
                    else -> "external"
                }

                val capsArr = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
                val hasBackwardCompat = capsArr.contains(
                    CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE
                )
                if (!hasBackwardCompat) continue

                val streamMap = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue

                val isLogical = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    capsArr.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA)
                } else false

                val physicalChars = collectPhysicalCharacteristics(cameraManager, chars, isLogical)
                val facingIndex = when (facing) {
                    "back" -> backIndex++
                    "front" -> frontIndex++
                    else -> externalIndex++
                }

                val mainCap = buildSingleCameraCapability(
                    id = id,
                    rawCameraId = id,
                    chars = chars,
                    streamMap = streamMap,
                    facing = facing,
                    isLogical = isLogical,
                    isPhysicalSubCamera = false,
                    parentLogicalId = null,
                    physicalChars = physicalChars,
                    encoderGroups = encoderGroups,
                    facingIndex = facingIndex
                )
                if (mainCap != null) {
                    cameras.add(mainCap)
                }

                // Expose hidden physical lenses (Ultra-Wide, Wide, Telephoto, Periscope) behind logical multi-cameras
                if (isLogical && physicalChars.size > 1) {
                    val seenFocalSignatures = mutableSetOf<String>()
                    var subIdx = 0
                    for ((pid, pChars) in physicalChars) {
                        if (topLevelIds.contains(pid)) continue
                        val pStreamMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP) ?: continue
                        val pFocal = pChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull() ?: 0f
                        val pEquiv = computeEquivFocalMm(pChars, pFocal)
                        val sig = "${pEquiv ?: (pFocal * 10).roundToInt()}"
                        if (!seenFocalSignatures.add(sig)) continue

                        val physCap = buildSingleCameraCapability(
                            id = "$id:phys:$pid",
                            rawCameraId = pid,
                            chars = pChars,
                            streamMap = pStreamMap,
                            facing = facing,
                            isLogical = false,
                            isPhysicalSubCamera = true,
                            parentLogicalId = id,
                            physicalChars = emptyList(),
                            encoderGroups = encoderGroups,
                            facingIndex = subIdx++,
                            inheritFlashFromLogical = mainCap?.flash
                        )
                        if (physCap != null) {
                            cameras.add(physCap)
                        }
                    }
                }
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

    private fun buildSingleCameraCapability(
        id: String,
        rawCameraId: String,
        chars: CameraCharacteristics,
        streamMap: StreamConfigurationMap,
        facing: String,
        isLogical: Boolean,
        isPhysicalSubCamera: Boolean,
        parentLogicalId: String?,
        physicalChars: List<Pair<String, CameraCharacteristics>>,
        encoderGroups: List<EncoderGroup>,
        facingIndex: Int,
        inheritFlashFromLogical: FlashCapability? = null
    ): CameraCapability? {
        val capsArr = chars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
        val videoProfiles = buildVideoProfiles(
            cameraId = rawCameraId,
            parentLogicalId = parentLogicalId,
            chars = chars,
            streamMap = streamMap,
            physicalChars = physicalChars,
            encoderGroups = encoderGroups
        )
        if (videoProfiles.isEmpty()) return null

        val focalLengths = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.toList() ?: emptyList()
        val apertures = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_APERTURES)?.toList() ?: emptyList()
        val equivFocalMm = computeEquivFocalMm(chars, focalLengths.firstOrNull())
        val sensorMp = computeSensorMegapixels(chars, physicalChars)
        val label = buildCameraLabel(
            facing = facing,
            isLogical = isLogical,
            isPhysicalSubCamera = isPhysicalSubCamera,
            equivFocalMm = equivFocalMm,
            apertures = apertures,
            index = facingIndex
        )

        val zoomCap = buildZoomCapability(chars, isLogical = isLogical, isPhysicalSubCamera = isPhysicalSubCamera)
        val focusCap = buildFocusCapability(chars)
        val exposureCap = buildExposureCapability(chars, capsArr)
        val wbCap = buildWhiteBalanceCapability(chars, capsArr)
        val stabCap = buildStabilizationCapability(chars)
        val scannedFlash = buildFlashCapability(rawCameraId, chars, physicalChars)
        val flashCap = if (!scannedFlash.supported && inheritFlashFromLogical?.supported == true) {
            inheritFlashFromLogical
        } else {
            scannedFlash
        }

        val hwLevel = when (chars.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL)) {
            CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_3 -> "LEVEL_3"
            CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_FULL -> "FULL"
            CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LIMITED -> "LIMITED"
            CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_LEGACY -> "LEGACY"
            CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL_EXTERNAL -> "EXTERNAL"
            else -> "UNKNOWN"
        }

        return CameraCapability(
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
            isPhysicalSubCamera = isPhysicalSubCamera,
            parentLogicalId = parentLogicalId,
            equivFocalMm = equivFocalMm,
            apertures = apertures,
            sensorMp = sensorMp
        )
    }

    private fun computeEquivFocalMm(chars: CameraCharacteristics, focal: Float?): Int? {
        if (focal == null || focal <= 0f) return null
        val sensorSize = chars.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE) ?: return null
        if (sensorSize.width <= 0.1f) return null
        return (focal * 36.0f / sensorSize.width).roundToInt().takeIf { it in 8..400 }
    }

    private fun computeSensorMegapixels(
        chars: CameraCharacteristics,
        physicalChars: List<Pair<String, CameraCharacteristics>>
    ): Float? {
        val all = listOf(chars) + physicalChars.map { it.second }
        var maxPixels = 0L
        for (c in all) {
            val regular = c.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE)
            if (regular != null) {
                maxPixels = maxOf(maxPixels, regular.width.toLong() * regular.height.toLong())
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val maxRes = try {
                    c.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE_MAXIMUM_RESOLUTION)
                } catch (_: Exception) {
                    null
                }
                if (maxRes != null) {
                    maxPixels = maxOf(maxPixels, maxRes.width.toLong() * maxRes.height.toLong())
                }
            }
        }
        if (maxPixels <= 0L) return null
        return ((maxPixels / 100_000.0).roundToInt() / 10.0f)
    }

    private fun getMaxSensorDimensions(
        chars: CameraCharacteristics,
        physicalChars: List<Pair<String, CameraCharacteristics>>
    ): Pair<Int, Int> {
        val all = listOf(chars) + physicalChars.map { it.second }
        var maxW = 0
        var maxH = 0
        for (c in all) {
            val regular = c.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE)
            if (regular != null) {
                maxW = maxOf(maxW, regular.width)
                maxH = maxOf(maxH, regular.height)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val maxRes = try {
                    c.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE_MAXIMUM_RESOLUTION)
                } catch (_: Exception) {
                    null
                }
                if (maxRes != null) {
                    maxW = maxOf(maxW, maxRes.width)
                    maxH = maxOf(maxH, maxRes.height)
                }
            }
        }
        return if (maxW > 0 && maxH > 0) (maxW to maxH) else (16384 to 16384)
    }

    private fun collectPhysicalCharacteristics(
        cameraManager: CameraManager,
        logicalChars: CameraCharacteristics,
        isLogical: Boolean
    ): List<Pair<String, CameraCharacteristics>> {
        if (!isLogical || Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return emptyList()
        val physIds = try {
            logicalChars.physicalCameraIds
        } catch (_: Exception) {
            emptySet()
        }
        val list = mutableListOf<Pair<String, CameraCharacteristics>>()
        for (pid in physIds) {
            try {
                val pChars = cameraManager.getCameraCharacteristics(pid)
                val caps = pChars.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
                if (caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE)) {
                    list.add(pid to pChars)
                }
            } catch (_: Exception) {
            }
        }
        return list.sortedBy { (_, pChars) ->
            pChars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull() ?: 99f
        }
    }

    private fun discoverEncoders(): List<EncoderGroup> {
        val result = mutableListOf<EncoderGroup>()
        val codecList = MediaCodecList(MediaCodecList.REGULAR_CODECS)
        val targets = listOf(
            MediaFormat.MIMETYPE_VIDEO_AVC to "h264",
            MediaFormat.MIMETYPE_VIDEO_HEVC to "hevc"
        )

        for ((mime, key) in targets) {
            val hwList = mutableListOf<Pair<Double, SingleEncoder>>()
            val swList = mutableListOf<Pair<Double, SingleEncoder>>()

            for (info in codecList.codecInfos) {
                if (!info.isEncoder) continue
                if (!info.supportedTypes.any { it.equals(mime, ignoreCase = true) }) continue

                val caps = try {
                    info.getCapabilitiesForType(mime)?.videoCapabilities
                } catch (_: Exception) {
                    null
                } ?: continue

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

                val enc = SingleEncoder(info.name, isHw, caps)
                if (isHw) hwList.add(score to enc) else swList.add(score to enc)
            }

            val chosen = if (hwList.isNotEmpty()) {
                hwList.sortedByDescending { it.first }.map { it.second }
            } else {
                swList.sortedByDescending { it.first }.map { it.second }
            }

            if (chosen.isNotEmpty()) {
                result.add(EncoderGroup(mime, key, chosen))
            }
        }
        return result
    }

    /**
     * Checks whether any hardware encoder in the group supports (width x height @ fps).
     * Runs a fast cached MediaCodec.configure probe for high-res (8K / >4K) and high-fps (48..120fps)
     * profiles where OEM media_codecs.xml frequently under-reports true hardware capability.
     */
    private fun isEncoderSizeAndFpsSupported(
        group: EncoderGroup,
        width: Int,
        height: Int,
        fps: Int,
        cameraConfirmsFps: Boolean
    ): Boolean {
        var anySizeSupported = false
        for (enc in group.encoders) {
            val sizeOk = try {
                enc.videoCaps.isSizeSupported(width, height)
            } catch (_: Exception) {
                false
            }
            if (!sizeOk) continue
            anySizeSupported = true

            val xmlRateOk = try {
                if (enc.videoCaps.areSizeAndRateSupported(width, height, fps.toDouble())) {
                    true
                } else {
                    val maxRate = enc.videoCaps.getSupportedFrameRatesFor(width, height).upper
                    maxRate >= fps - 0.6
                }
            } catch (_: Exception) {
                fps <= 30
            }
            if (xmlRateOk) return true
        }

        val hwEncoders = group.encoders.filter { it.isHardware }
        if (hwEncoders.isEmpty() || !cameraConfirmsFps) return false

        // 1) 8K / >4K hardware probe (e.g. 7680x4320 @ 15/24/25/30fps)
        if (width > 3840 && fps <= 30) {
            return hwEncoders.any { hw ->
                probeHardwareEncoderConfigure(hw.name, group.mime, hw.videoCaps, width, height, fps)
            }
        }

        // 2) 48..240fps hardware probe when XML capabilities conservatively under-report high frame rates
        if (anySizeSupported && fps in 48..240 && width <= 4096) {
            return hwEncoders.any { hw ->
                probeHardwareEncoderConfigure(hw.name, group.mime, hw.videoCaps, width, height, fps)
            }
        }
        return false
    }

    private fun probeHardwareEncoderConfigure(
        encoderName: String,
        mime: String,
        videoCaps: MediaCodecInfo.VideoCapabilities,
        width: Int,
        height: Int,
        fps: Int
    ): Boolean {
        val cacheKey = "$encoderName:$width:$height:$fps"
        probeCache[cacheKey]?.let { return it }

        val targetBitrate = when {
            width >= 7680 -> 80_000_000
            width >= 3840 -> 35_000_000
            fps >= 120 -> 24_000_000
            else -> 18_000_000
        }
        val minBr = videoCaps.bitrateRange.lower.coerceAtLeast(500_000)
        val maxBr = videoCaps.bitrateRange.upper.coerceAtLeast(minBr)
        val bitrate = targetBitrate.coerceIn(minBr, maxBr)

        val formats = buildList {
            add(
                MediaFormat.createVideoFormat(mime, width, height).apply {
                    setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                    setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                    setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                    setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                    setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
                }
            )
            add(
                MediaFormat.createVideoFormat(mime, width, height).apply {
                    setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                    setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
                    setInteger(MediaFormat.KEY_FRAME_RATE, fps)
                    setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                }
            )
        }
        var supported = false
        for (format in formats) {
            var codec: MediaCodec? = null
            val ok = try {
                codec = MediaCodec.createByCodecName(encoderName)
                codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                Log.i(TAG, "Hardware probe confirmed $encoderName supports ${width}x${height}@${fps}fps")
                true
            } catch (e: Exception) {
                Log.d(TAG, "Hardware probe rejected $encoderName for ${width}x${height}@${fps}fps: ${e.message}")
                false
            } finally {
                try {
                    codec?.release()
                } catch (_: Exception) {
                }
            }
            if (ok) {
                supported = true
                break
            }
        }
        probeCache[cacheKey] = supported
        return supported
    }

    private fun discoverCamcorderMaxFpsBySize(
        cameraId: String,
        parentLogicalId: String?,
        physicalIds: List<String>
    ): Map<Pair<Int, Int>, Int> {
        val result = mutableMapOf<Pair<Int, Int>, Int>()
        val qualities = listOf(
            QUALITY_8KUHD_API31,
            QUALITY_8KUHD_SAMSUNG,
            CamcorderProfile.QUALITY_4KDCI,
            CamcorderProfile.QUALITY_2160P,
            CamcorderProfile.QUALITY_QHD,
            CamcorderProfile.QUALITY_2K,
            CamcorderProfile.QUALITY_1080P,
            CamcorderProfile.QUALITY_720P,
            CamcorderProfile.QUALITY_480P,
            CamcorderProfile.QUALITY_VGA,
            CamcorderProfile.QUALITY_HIGH_SPEED_2160P,
            CamcorderProfile.QUALITY_HIGH_SPEED_1080P,
            CamcorderProfile.QUALITY_HIGH_SPEED_720P,
            CamcorderProfile.QUALITY_HIGH_SPEED_480P
        )

        val allIds = buildList {
            add(cameraId)
            if (parentLogicalId != null) add(parentLogicalId)
            addAll(physicalIds)
        }.distinct()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            for (cid in allIds) {
                for (q in qualities) {
                    try {
                        val ep = CamcorderProfile.getAll(cid, q) ?: continue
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
        }

        for (cid in allIds) {
            val intId = cid.toIntOrNull() ?: continue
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

    private fun collectSizesFromStreamMap(map: StreamConfigurationMap?): List<Size> {
        if (map == null) return emptyList()
        val codecSizes = try { map.getOutputSizes(MediaCodec::class.java)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val recorderSizes = try { map.getOutputSizes(MediaRecorder::class.java)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val textureSizes = try { map.getOutputSizes(SurfaceTexture::class.java)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val privateSizes = try { map.getOutputSizes(ImageFormat.PRIVATE)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val highResPrivate = try { map.getHighResolutionOutputSizes(ImageFormat.PRIVATE)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val highResYuv = try { map.getHighResolutionOutputSizes(ImageFormat.YUV_420_888)?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        val highSpeedSizes = try { map.highSpeedVideoSizes?.toList().orEmpty() } catch (_: Exception) { emptyList() }
        return codecSizes + recorderSizes + textureSizes + privateSizes + highResPrivate + highResYuv + highSpeedSizes
    }

    private fun getMaxResStreamMap(chars: CameraCharacteristics): StreamConfigurationMap? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return null
        return try {
            chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP_MAXIMUM_RESOLUTION)
        } catch (_: Exception) {
            null
        }
    }

    private fun readSensorMaxFpsFromMinDuration(map: StreamConfigurationMap?, size: Size): Int {
        if (map == null) return 0
        val durations = listOf(
            try { map.getOutputMinFrameDuration(MediaCodec::class.java, size) } catch (_: Exception) { 0L },
            try { map.getOutputMinFrameDuration(MediaRecorder::class.java, size) } catch (_: Exception) { 0L },
            try { map.getOutputMinFrameDuration(SurfaceTexture::class.java, size) } catch (_: Exception) { 0L },
            try { map.getOutputMinFrameDuration(ImageFormat.PRIVATE, size) } catch (_: Exception) { 0L },
            try { map.getOutputMinFrameDuration(ImageFormat.YUV_420_888, size) } catch (_: Exception) { 0L }
        ).filter { it > 0L }
        val fastestNs = durations.minOrNull() ?: return 0
        return (1_000_000_000.0 / fastestNs).roundToInt()
    }

    private fun readHighSpeedMaxFps(map: StreamConfigurationMap?, size: Size): Int {
        if (map == null) return 0
        return try {
            val hsSizes = map.highSpeedVideoSizes ?: return 0
            val matched = hsSizes.firstOrNull { it.width == size.width && it.height == size.height } ?: return 0
            map.getHighSpeedVideoFpsRangesFor(matched)?.maxOfOrNull { it.upper } ?: 0
        } catch (_: Exception) {
            0
        }
    }

    private fun isStandardVideoAspect(width: Int, height: Int): Boolean {
        if (height <= 0) return false
        val ratio = width.toDouble() / height.toDouble()
        val commonRatios = doubleArrayOf(
            16.0 / 9.0,      // 1.777 (FHD / 4K UHD / 8K UHD)
            256.0 / 135.0,   // 1.896 (4K DCI / 8K DCI)
            4.0 / 3.0,       // 1.333
            18.0 / 9.0,      // 2.000
            21.0 / 9.0,      // 2.333
            2.39,            // CinemaScope
            16.0 / 10.0,     // 1.600
            3.0 / 2.0        // 1.500
        )
        return commonRatios.any { abs(ratio - it) <= 0.04 }
    }

    private fun buildVideoProfiles(
        cameraId: String,
        parentLogicalId: String?,
        chars: CameraCharacteristics,
        streamMap: StreamConfigurationMap,
        physicalChars: List<Pair<String, CameraCharacteristics>>,
        encoderGroups: List<EncoderGroup>
    ): List<VideoProfile> {
        val maxResMap = getMaxResStreamMap(chars)
        val primarySizes = collectSizesFromStreamMap(streamMap) + collectSizesFromStreamMap(maxResMap)

        val physicalSizes = physicalChars.flatMap { (_, pChars) ->
            val pMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val pMaxMap = getMaxResStreamMap(pChars)
            collectSizesFromStreamMap(pMap) + collectSizesFromStreamMap(pMaxMap)
        }

        val (maxSensorW, maxSensorH) = getMaxSensorDimensions(chars, physicalChars)
        val camcorderFpsMap = discoverCamcorderMaxFpsBySize(cameraId, parentLogicalId, physicalChars.map { it.first })
        val camcorderSizes = camcorderFpsMap.keys
            .filter { (w, h) -> w <= maxSensorW && h <= maxSensorH }
            .map { (w, h) -> Size(w, h) }

        val allCameraSizes = (primarySizes + physicalSizes + camcorderSizes)
            .filter { it.width >= 640 && it.height >= 360 && it.width >= it.height && it.width % 2 == 0 && it.height % 2 == 0 }
            .distinctBy { it.width to it.height }
        if (allCameraSizes.isEmpty()) return emptyList()

        val aeRanges = chars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.toList() ?: emptyList()
        val physAeMax = physicalChars.maxOfOrNull { (_, pChars) ->
            pChars.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)?.maxOfOrNull { it.upper } ?: 0
        } ?: 0
        val aeMaxFps = maxOf(aeRanges.maxOfOrNull { it.upper } ?: 30, physAeMax)

        val knownSet = KNOWN_VIDEO_RESOLUTIONS.map { it.width to it.height }.toSet()
        val candidateSizes = allCameraSizes.filter { sz ->
            knownSet.contains(sz.width to sz.height) ||
                (sz.width % 8 == 0 && sz.height % 8 == 0 && isStandardVideoAspect(sz.width, sz.height))
        }.ifEmpty {
            allCameraSizes.sortedByDescending { it.width.toLong() * it.height.toLong() }.take(8)
        }.sortedWith(compareByDescending<Size> { it.width.toLong() * it.height.toLong() }.thenByDescending { it.width })

        val profiles = mutableListOf<VideoProfile>()

        for (size in candidateSizes) {
            var minDurationMaxFps = maxOf(
                readSensorMaxFpsFromMinDuration(streamMap, size),
                readSensorMaxFpsFromMinDuration(maxResMap, size)
            )
            var hsMaxFps = maxOf(
                readHighSpeedMaxFps(streamMap, size),
                readHighSpeedMaxFps(maxResMap, size)
            )

            for ((_, pChars) in physicalChars) {
                val pMap = pChars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                val pMaxMap = getMaxResStreamMap(pChars)
                minDurationMaxFps = maxOf(
                    minDurationMaxFps,
                    readSensorMaxFpsFromMinDuration(pMap, size),
                    readSensorMaxFpsFromMinDuration(pMaxMap, size)
                )
                hsMaxFps = maxOf(
                    hsMaxFps,
                    readHighSpeedMaxFps(pMap, size),
                    readHighSpeedMaxFps(pMaxMap, size)
                )
            }

            val camcorderMaxFps = camcorderFpsMap[size.width to size.height] ?: 0
            val sensorMaxFps = when {
                minDurationMaxFps > 0 -> minDurationMaxFps
                size.width > 4096 -> maxOf(camcorderMaxFps, 30)
                else -> aeMaxFps
            }
            val effectiveMaxFps = maxOf(sensorMaxFps, hsMaxFps, camcorderMaxFps)

            val cameraFpsList = TARGET_FPS_CANDIDATES.filter { fps ->
                when {
                    fps <= 30 -> effectiveMaxFps >= fps - 1
                    fps in 48..60 -> {
                        val viaMinDuration = minDurationMaxFps >= fps - 1
                        val viaHighSpeed = hsMaxFps >= fps
                        val viaCamcorder = camcorderMaxFps >= fps - 1
                        val viaAe = size.width <= 4096 && aeMaxFps >= fps && (minDurationMaxFps == 0 || minDurationMaxFps >= fps - 1)
                        viaMinDuration || viaHighSpeed || viaCamcorder || viaAe
                    }
                    else -> {
                        hsMaxFps >= fps || camcorderMaxFps >= fps - 1 || (minDurationMaxFps >= fps - 2 && aeMaxFps >= fps)
                    }
                }
            }.ifEmpty {
                listOf(if (effectiveMaxFps in 24..29) effectiveMaxFps else 30)
            }

            val validFpsSet = linkedSetOf<Int>()
            val validCodecsSet = linkedSetOf<String>()
            val fpsByCodec = linkedMapOf<String, List<Int>>()

            for (group in encoderGroups) {
                val encSupportedFps = cameraFpsList.filter { fps ->
                    isEncoderSizeAndFpsSupported(group, size.width, size.height, fps, cameraConfirmsFps = true)
                }.sorted()
                if (encSupportedFps.isNotEmpty()) {
                    validCodecsSet.add(group.key)
                    validFpsSet.addAll(encSupportedFps)
                    fpsByCodec[group.key] = encSupportedFps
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

        return profiles.sortedWith(
            compareByDescending<VideoProfile> { it.width.toLong() * it.height.toLong() }
                .thenByDescending { it.width }
        )
    }

    private fun buildCameraLabel(
        facing: String,
        isLogical: Boolean,
        isPhysicalSubCamera: Boolean,
        equivFocalMm: Int?,
        apertures: List<Float>,
        index: Int
    ): String {
        val prefix = when (facing) {
            "back" -> "Back"
            "front" -> "Front"
            else -> "External"
        }

        val lensType = when {
            facing == "front" && index == 0 && !isPhysicalSubCamera -> "Main"
            facing == "front" -> if (equivFocalMm != null && equivFocalMm <= 21) "Wide (${equivFocalMm}mm)" else "Cam ${index + 1}"
            isLogical && index == 0 -> "Main (Multi-Lens)"
            equivFocalMm != null && equivFocalMm <= 19 -> "Ultra Wide (${equivFocalMm}mm)"
            equivFocalMm != null && equivFocalMm in 20..36 -> "Wide (${equivFocalMm}mm)"
            equivFocalMm != null && equivFocalMm in 37..95 -> "Telephoto (${equivFocalMm}mm)"
            equivFocalMm != null && equivFocalMm > 95 -> "Periscope (${equivFocalMm}mm)"
            index == 0 -> "Main"
            else -> "Lens ${index + 1}"
        }

        val apSuffix = if (isPhysicalSubCamera && apertures.isNotEmpty()) {
            " f/${String.format(java.util.Locale.US, "%.1f", apertures.first())}"
        } else ""

        return "$prefix $lensType$apSuffix"
    }

    private fun buildZoomCapability(
        chars: CameraCharacteristics,
        isLogical: Boolean,
        isPhysicalSubCamera: Boolean
    ): ZoomCapability {
        val ratioRange = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            chars.get(CameraCharacteristics.CONTROL_ZOOM_RATIO_RANGE)
        } else null
        val maxDigital = chars.get(CameraCharacteristics.SCALER_AVAILABLE_MAX_DIGITAL_ZOOM) ?: 1.0f

        // Logical multi-camera: preserve sub-1.0x optical ultra-wide range (e.g. 0.5x/0.6x) when available;
        // Camera2Controller snaps hardware CONTROL_ZOOM_RATIO strictly to native 1:1 optical base anchors
        // and performs smooth intermediate/high magnification in GlVideoSurfaceBridge GPU shader.
        if (isLogical && !isPhysicalSubCamera && ratioRange != null && ratioRange.upper > ratioRange.lower) {
            val minZ = (kotlin.math.ceil(ratioRange.lower * 10.0) / 10.0).toFloat()
            val rawMax = maxOf(ratioRange.upper, maxDigital, 8.0f)
            val maxZ = (kotlin.math.floor(rawMax * 10.0) / 10.0).toFloat().coerceIn(4.0f, 20.0f)
            if (maxZ > minZ) {
                return ZoomCapability(
                    supported = true,
                    min = minZ,
                    max = maxZ,
                    usesZoomRatio = true,
                    presets = generateZoomPresets(minZ, maxZ)
                )
            }
        }

        // Single-sensor & physical sub-cameras (<id>:phys:<pid>):
        // Always enable smooth 1.0x..maxZ GPU shader zoom via GlVideoSurfaceBridge while keeping
        // Camera2 sensor at native 1.0x (100% immune to pink ISP scaler tints and ignored crop regions!).
        val ratioUpper = ratioRange?.upper ?: 1.0f
        val effectiveMax = maxOf(ratioUpper, maxDigital, 8.0f)
        val roundedMax = (kotlin.math.floor(effectiveMax * 10.0) / 10.0).toFloat().coerceIn(4.0f, 20.0f)
        return ZoomCapability(
            supported = true,
            min = 1.0f,
            max = roundedMax,
            usesZoomRatio = false,
            presets = generateZoomPresets(1.0f, roundedMax)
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
        return presets.sorted().take(8)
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

        val isoMin = isoRange?.lower ?: 100
        val isoMax = (isoRange?.upper ?: 3200).coerceAtLeast(isoMin)
        val expMin = expRange?.lower ?: 1_000_000L
        val expMax = (expRange?.upper ?: 250_000_000L).coerceAtMost(1_000_000_000L).coerceAtLeast(expMin)
        val evMin = evRange?.lower ?: 0
        val evMax = (evRange?.upper ?: 0).coerceAtLeast(evMin)

        return ExposureCapability(
            compensationSupported = compSupported,
            evMin = evMin,
            evMax = evMax,
            evStep = evStep,
            aeLockSupported = aeLockSupported,
            manualSupported = manualSupported,
            isoMin = isoMin,
            isoMax = isoMax,
            exposureTimeNsMin = expMin,
            exposureTimeNsMax = expMax
        )
    }

    private fun buildWhiteBalanceCapability(
        chars: CameraCharacteristics,
        capsArr: IntArray
    ): WhiteBalanceCapability {
        val awbModes = chars.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES) ?: IntArray(0)
        val modeNames = mutableListOf<String>()
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_AUTO)) modeNames.add("auto")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_DAYLIGHT)) modeNames.add("daylight")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_CLOUDY_DAYLIGHT)) modeNames.add("cloudy")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_INCANDESCENT)) modeNames.add("incandescent")
        if (awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_FLUORESCENT)) modeNames.add("fluorescent")

        val hasManualPostProc = capsArr.contains(
            CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_POST_PROCESSING
        )
        val manualKelvin = hasManualPostProc && awbModes.contains(CameraMetadata.CONTROL_AWB_MODE_OFF)
        if (manualKelvin) modeNames.add("manual")

        val awbLockSupported = chars.get(CameraCharacteristics.CONTROL_AWB_LOCK_AVAILABLE) ?: false

        return WhiteBalanceCapability(
            modes = modeNames.ifEmpty { listOf("auto") },
            manualKelvinSupported = manualKelvin,
            kelvinMin = 2000,
            kelvinMax = 10000,
            awbLockSupported = awbLockSupported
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

    private fun hasVendorTorchRequestKey(chars: CameraCharacteristics): Boolean {
        return try {
            chars.availableCaptureRequestKeys.any { key ->
                val lower = key.name.lowercase()
                !lower.startsWith("android.") &&
                    (lower.contains("flash") || lower.contains("torch")) &&
                    (lower.contains("level") || lower.contains("strength") || lower.contains("brightness"))
            }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Detects multi-level flashlight/torch brightness support and distinguishes:
     * - inSessionStrengthSupported: HAL supports changing brightness WHILE CameraDevice is open
     *   (Android 15+ FLASH_TORCH_STRENGTH_MAX_LEVEL + android.flash.strengthLevel request key, or OEM vendor key)
     * - strengthControlSupported: Device supports torch brightness levels either in-session or standalone
     *   (Android 13+ CameraManager.turnOnTorchWithStrengthLevel via FLASH_INFO_STRENGTH_MAXIMUM_LEVEL)
     */
    private fun buildFlashCapability(
        cameraId: String,
        chars: CameraCharacteristics,
        physicalChars: List<Pair<String, CameraCharacteristics>>
    ): FlashCapability {
        val allSources: List<Pair<String?, CameraCharacteristics>> =
            listOf(null to chars) + physicalChars.map { (pid, pChars) -> pid to pChars }
        val available = allSources.any { (_, c) -> c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
        if (!available) {
            return FlashCapability(
                supported = false,
                strengthControlSupported = false,
                maxStrength = 1,
                defaultStrength = 1,
                inSessionStrengthSupported = false,
                flashPhysicalId = null
            )
        }

        var bestMax = 1
        var bestDefault = 1
        var bestInSessionMax = 1
        var bestFlashPhysId: String? = null

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            for ((pid, src) in allSources) {
                if (src.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) != true) continue

                val hasStdStrengthReqKey = try {
                    src.availableCaptureRequestKeys.any { it.name == "android.flash.strengthLevel" }
                } catch (_: Exception) {
                    false
                }
                val hasVendorKey = hasVendorTorchRequestKey(src)

                val torchMax35 = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                    try { src.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_MAX_LEVEL) ?: 0 } catch (_: Exception) { 0 }
                } else 0
                val torchDef35 = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM) {
                    try { src.get(CameraCharacteristics.FLASH_TORCH_STRENGTH_DEFAULT_LEVEL) ?: 0 } catch (_: Exception) { 0 }
                } else 0

                val infoMax33 = try {
                    src.get(CameraCharacteristics.FLASH_INFO_STRENGTH_MAXIMUM_LEVEL) ?: 0
                } catch (_: Exception) { 0 }
                val infoDef33 = try {
                    src.get(CameraCharacteristics.FLASH_INFO_STRENGTH_DEFAULT_LEVEL) ?: 0
                } catch (_: Exception) { 0 }

                val inSessionMaxHere = when {
                    torchMax35 > 1 && hasStdStrengthReqKey -> torchMax35
                    hasVendorKey && maxOf(torchMax35, infoMax33) > 1 -> maxOf(torchMax35, infoMax33)
                    else -> 1
                }
                if (inSessionMaxHere > bestInSessionMax) {
                    bestInSessionMax = inSessionMaxHere
                }

                val candidateMax = maxOf(torchMax35, infoMax33)
                val candidateDef = when {
                    torchMax35 > 1 && torchDef35 >= 1 -> torchDef35
                    infoMax33 > 1 && infoDef33 >= 1 -> infoDef33
                    candidateMax > 1 -> (candidateMax + 1) / 2
                    else -> 1
                }

                if (candidateMax > bestMax) {
                    bestMax = candidateMax
                    bestDefault = candidateDef.coerceIn(1, candidateMax)
                    if (pid != null) bestFlashPhysId = pid
                } else if (bestFlashPhysId == null && pid != null) {
                    bestFlashPhysId = pid
                }
            }
        }

        Log.i(
            TAG,
            "Camera $cameraId flash: maxStrength=$bestMax inSessionMax=$bestInSessionMax flashPhysId=$bestFlashPhysId"
        )

        return FlashCapability(
            supported = true,
            strengthControlSupported = bestMax > 1,
            maxStrength = bestMax,
            defaultStrength = bestDefault,
            inSessionStrengthSupported = bestInSessionMax > 1,
            flashPhysicalId = bestFlashPhysId
        )
    }
}
