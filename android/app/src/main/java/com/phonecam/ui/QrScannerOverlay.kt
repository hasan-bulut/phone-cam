package com.phonecam.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.hardware.camera2.*
import android.hardware.camera2.params.MeteringRectangle
import android.media.ImageReader
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import android.util.Size
import android.view.Surface
import android.view.TextureView
import android.view.WindowManager
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.FlashlightOff
import androidx.compose.material.icons.filled.FlashlightOn
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.google.zxing.*
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import com.phonecam.R
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

data class ScannedPcQr(
    val hosts: List<String>,
    val port: Int,
    val token: String,
    val certFingerprint: String? = null
) {
    val primaryHost: String get() = hosts.firstOrNull().orEmpty()
}

/**
 * Parses compact `pc://<ip1>[,<ip2>]:<port>/<token>[/<fp16>]` and legacy `phonecam-pc://<ip>:<port>?token=<token>` QR codes.
 */
fun parsePcQrPayload(raw: String): ScannedPcQr? {
    val trimmed = raw.trim()
    return try {
        when {
            trimmed.startsWith("pc://", ignoreCase = true) -> {
                val body = trimmed.substring(5)
                val slashIdx = body.indexOf('/')
                if (slashIdx <= 0) return null
                val hostPort = body.substring(0, slashIdx).split(":", limit = 2)
                val hosts = hostPort.getOrNull(0)
                    ?.split(",")
                    ?.map { it.trim() }
                    ?.filter { it.isNotEmpty() }
                    .orEmpty()
                val port = hostPort.getOrNull(1)?.toIntOrNull()?.takeIf { it in 1..65535 } ?: 9877
                val restParts = body.substring(slashIdx + 1).split("/")
                val token = restParts.getOrNull(0)?.trim().orEmpty()
                val fp = restParts.getOrNull(1)?.trim()?.uppercase(Locale.US)?.takeIf { it.length >= 8 }
                if (hosts.isEmpty() || token.isEmpty()) null else ScannedPcQr(hosts, port, token, fp)
            }
            trimmed.startsWith("phonecam-pc://", ignoreCase = true) -> {
                val withoutScheme = trimmed.substring(14)
                val parts = withoutScheme.split("?", limit = 2)
                val hostPort = parts[0].split(":", limit = 2)
                val hosts = hostPort.getOrNull(0)
                    ?.split(",")
                    ?.map { it.trim() }
                    ?.filter { it.isNotEmpty() }
                    .orEmpty()
                val port = hostPort.getOrNull(1)?.toIntOrNull()?.takeIf { it in 1..65535 } ?: 9877
                var token = ""
                var fp: String? = null
                if (parts.size == 2) {
                    parts[1].split("&").forEach { kv ->
                        val pair = kv.split("=", limit = 2)
                        if (pair.size == 2) {
                            when (pair[0]) {
                                "token" -> token = pair[1].trim()
                                "fp" -> fp = pair[1].trim().uppercase(Locale.US).takeIf { it.length >= 8 }
                            }
                        }
                    }
                }
                if (hosts.isEmpty() || token.isEmpty()) null else ScannedPcQr(hosts, port, token, fp)
            }
            else -> null
        }
    } catch (_: Exception) {
        null
    }
}

@Composable
fun QrScannerOverlay(
    onScanned: (ScannedPcQr) -> Unit,
    onCancel: () -> Unit
) {
    val context = LocalContext.current
    val initialStatus = stringResource(R.string.qr_opening_camera)
    var statusText by remember { mutableStateOf(initialStatus) }
    var statusIsError by remember { mutableStateOf(false) }
    var torchOn by remember { mutableStateOf(false) }

    val scanner = remember {
        Camera2QrScanner(
            context = context,
            onScanned = onScanned,
            onStatus = { msg, isErr ->
                statusText = msg
                statusIsError = isErr
            }
        )
    }

    DisposableEffect(scanner) {
        onDispose {
            scanner.stop()
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .pointerInput(scanner) {
                detectTapGestures {
                    scanner.triggerRefocus()
                }
            }
    ) {
        AndroidView(
            factory = { ctx ->
                TextureView(ctx).apply {
                    surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                        override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                            scanner.start(this@apply, st, width, height)
                        }
                        override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {
                            scanner.updateTransform(this@apply, width, height)
                        }
                        override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                            scanner.stop()
                            return true
                        }
                        override fun onSurfaceTextureUpdated(st: SurfaceTexture) = Unit
                    }
                }
            },
            modifier = Modifier.fillMaxSize()
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.SpaceBetween
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = stringResource(R.string.qr_title),
                    color = Color.White,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    IconButton(
                        onClick = {
                            torchOn = !torchOn
                            scanner.setTorch(torchOn)
                        },
                        colors = IconButtonDefaults.iconButtonColors(
                            containerColor = if (torchOn) Color(0xFFFBBF24) else Color(0xAA0F172A)
                        )
                    ) {
                        Icon(
                            if (torchOn) Icons.Default.FlashlightOn else Icons.Default.FlashlightOff,
                            contentDescription = stringResource(R.string.qr_torch_cd),
                            tint = if (torchOn) Color(0xFF090D16) else Color.White
                        )
                    }
                    IconButton(
                        onClick = {
                            scanner.stop()
                            onCancel()
                        },
                        colors = IconButtonDefaults.iconButtonColors(containerColor = Color(0xAA0F172A))
                    ) {
                        Icon(
                            Icons.Default.Close,
                            contentDescription = stringResource(R.string.qr_close_cd),
                            tint = Color.White
                        )
                    }
                }
            }

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Box(
                    modifier = Modifier
                        .size(260.dp)
                        .border(
                            width = 3.dp,
                            color = if (statusIsError) Color(0xFFF87171) else Color(0xFF38BDF8),
                            shape = RoundedCornerShape(20.dp)
                        )
                )
                Surface(
                    color = if (statusIsError) Color(0xDD450A0A) else Color(0xCC090D16),
                    shape = RoundedCornerShape(999.dp)
                ) {
                    Text(
                        text = statusText,
                        color = if (statusIsError) Color(0xFFFCA5A5) else Color(0xFF38BDF8),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp)
                    )
                }
            }

            Surface(
                color = Color(0xCC090D16),
                shape = RoundedCornerShape(14.dp)
            ) {
                Text(
                    text = stringResource(R.string.qr_hint),
                    color = Color(0xFFE2E8F0),
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp)
                )
            }
        }
    }
}

private class Camera2QrScanner(
    private val context: Context,
    private val onScanned: (ScannedPcQr) -> Unit,
    private val onStatus: (String, Boolean) -> Unit
) {
    companion object {
        private const val TAG = "QrScanner"
    }

    private val cameraManager = context.getSystemService(Context.CAMERA_SERVICE) as CameraManager
    private val mainHandler = Handler(context.mainLooper)
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var previewSurface: Surface? = null
    private var activeChars: CameraCharacteristics? = null
    private var chosenPreviewSize: Size = Size(1280, 720)
    private var sensorOrientation: Int = 90
    private var torchEnabled: Boolean = false
    private val done = AtomicBoolean(false)
    private var lastScanMs = 0L
    private var yScratch = ByteArray(0)

    private val qrReader = QRCodeReader()
    private val decodeHints: Map<DecodeHintType, Any> = mapOf(
        DecodeHintType.TRY_HARDER to true,
        DecodeHintType.ALSO_INVERTED to true,
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.CHARACTER_SET to "UTF-8"
    )

    private fun postStatus(msg: String, isError: Boolean = false) {
        mainHandler.post { onStatus(msg, isError) }
    }

    @SuppressLint("MissingPermission")
    fun start(textureView: TextureView, surfaceTexture: SurfaceTexture, viewWidth: Int, viewHeight: Int) {
        stop()
        done.set(false)
        torchEnabled = false
        postStatus(context.getString(R.string.qr_opening_camera), false)

        bgThread = HandlerThread("PhoneCam-QrScan").apply { start() }
        bgHandler = Handler(bgThread!!.looper)

        val backId = try {
            cameraManager.cameraIdList.firstOrNull { id ->
                cameraManager.getCameraCharacteristics(id)
                    .get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: cameraManager.cameraIdList.firstOrNull()
        } catch (e: Exception) {
            postStatus(context.getString(R.string.qr_camera_not_found, e.message ?: ""), true)
            null
        } ?: return

        val chars = try {
            cameraManager.getCameraCharacteristics(backId)
        } catch (e: Exception) {
            postStatus(context.getString(R.string.qr_camera_info_error, e.message ?: ""), true)
            return
        }
        activeChars = chars
        sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90

        val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
        val yuvSizes = map?.getOutputSizes(ImageFormat.YUV_420_888)?.toList().orEmpty()
        val previewSizes = map?.getOutputSizes(SurfaceTexture::class.java)?.toList().orEmpty()

        val yuvSize = pickOptimalSize(yuvSizes, targetWidth = 1280, targetHeight = 720)
        chosenPreviewSize = pickOptimalSize(previewSizes, targetWidth = yuvSize.width, targetHeight = yuvSize.height)

        surfaceTexture.setDefaultBufferSize(chosenPreviewSize.width, chosenPreviewSize.height)
        updateTransform(textureView, viewWidth, viewHeight)
        previewSurface = Surface(surfaceTexture)

        imageReader = ImageReader.newInstance(yuvSize.width, yuvSize.height, ImageFormat.YUV_420_888, 2).apply {
            setOnImageAvailableListener({ reader ->
                val img = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
                try {
                    if (done.get()) return@setOnImageAvailableListener
                    val now = System.currentTimeMillis()
                    if (now - lastScanMs < 110) return@setOnImageAvailableListener
                    lastScanMs = now

                    val yPlane = img.planes[0]
                    val yBuf = yPlane.buffer
                    val rowStride = yPlane.rowStride
                    val pixelStride = yPlane.pixelStride
                    val w = img.width
                    val h = img.height
                    val total = w * h
                    if (yScratch.size != total) {
                        yScratch = ByteArray(total)
                    }

                    yBuf.rewind()
                    if (pixelStride == 1 && rowStride == w) {
                        val toRead = minOf(total, yBuf.remaining())
                        yBuf.get(yScratch, 0, toRead)
                    } else if (pixelStride == 1) {
                        val bufLimit = yBuf.limit()
                        for (row in 0 until h) {
                            val rowStart = row * rowStride
                            if (rowStart >= bufLimit) break
                            yBuf.position(rowStart)
                            val avail = minOf(w, bufLimit - rowStart)
                            yBuf.get(yScratch, row * w, avail)
                        }
                    } else {
                        val bufLimit = yBuf.limit()
                        for (row in 0 until h) {
                            val rowBase = row * rowStride
                            for (col in 0 until w) {
                                val idx = rowBase + col * pixelStride
                                yScratch[row * w + col] = if (idx < bufLimit) yBuf.get(idx) else 0
                            }
                        }
                    }

                    val text = decodeMultiPass(yScratch, w, h)
                    if (text != null) {
                        val parsed = parsePcQrPayload(text)
                        if (parsed != null && done.compareAndSet(false, true)) {
                            Log.i(TAG, "Scanned valid PC QR: ${parsed.hosts.joinToString(",")}:${parsed.port}")
                            postStatus(context.getString(R.string.qr_connecting, parsed.primaryHost), false)
                            mainHandler.post {
                                stop()
                                onScanned(parsed)
                            }
                        } else if (parsed == null) {
                            postStatus(context.getString(R.string.qr_invalid), true)
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "QR decode frame error: ${e.message}")
                } finally {
                    img.close()
                }
            }, bgHandler)
        }

        try {
            cameraManager.openCamera(
                backId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        if (done.get() || bgHandler == null) {
                            camera.close()
                            return
                        }
                        cameraDevice = camera
                        val surfaces = listOfNotNull(previewSurface?.takeIf { it.isValid }, imageReader?.surface)
                        if (surfaces.isEmpty()) {
                            postStatus(context.getString(R.string.qr_surface_error), true)
                            return
                        }
                        try {
                            @Suppress("DEPRECATION")
                            camera.createCaptureSession(
                                surfaces,
                                object : CameraCaptureSession.StateCallback() {
                                    override fun onConfigured(session: CameraCaptureSession) {
                                        if (done.get() || bgHandler == null) {
                                            session.close()
                                            return
                                        }
                                        captureSession = session
                                        applyRepeatingRequest()
                                        postStatus(context.getString(R.string.qr_searching), false)
                                    }

                                    override fun onConfigureFailed(session: CameraCaptureSession) {
                                        postStatus(context.getString(R.string.qr_session_failed), true)
                                    }
                                },
                                bgHandler
                            )
                        } catch (e: Exception) {
                            postStatus(context.getString(R.string.qr_session_error, e.message ?: ""), true)
                        }
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        postStatus(context.getString(R.string.qr_camera_disconnected), true)
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        postStatus(context.getString(R.string.qr_camera_open_error, error), true)
                    }
                },
                bgHandler
            )
        } catch (e: Exception) {
            Log.w(TAG, "Failed to open scanner camera: ${e.message}")
            postStatus(context.getString(R.string.qr_permission_error, e.message ?: ""), true)
        }
    }

    private fun decodeMultiPass(luma: ByteArray, width: Int, height: Int): String? {
        val cropSize = (minOf(width, height) * 0.72f).toInt().coerceAtLeast(160)
        val cropLeft = ((width - cropSize) / 2).coerceAtLeast(0)
        val cropTop = ((height - cropSize) / 2).coerceAtLeast(0)

        val centerSrc = PlanarYUVLuminanceSource(luma, width, height, cropLeft, cropTop, cropSize, cropSize, false)
        tryDecode(HybridBinarizer(centerSrc))?.let { return it }
        tryDecode(GlobalHistogramBinarizer(centerSrc))?.let { return it }

        val fullSrc = PlanarYUVLuminanceSource(luma, width, height, 0, 0, width, height, false)
        tryDecode(HybridBinarizer(fullSrc))?.let { return it }
        return tryDecode(GlobalHistogramBinarizer(fullSrc))
    }

    private fun tryDecode(binarizer: Binarizer): String? {
        return try {
            qrReader.decode(BinaryBitmap(binarizer), decodeHints)?.text
        } catch (_: ReaderException) {
            null
        } finally {
            qrReader.reset()
        }
    }

    private fun applyRepeatingRequest() {
        val camera = cameraDevice ?: return
        val session = captureSession ?: return
        val surfaces = listOfNotNull(previewSurface?.takeIf { it.isValid }, imageReader?.surface)
        if (surfaces.isEmpty()) return

        try {
            val req = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
            surfaces.forEach { req.addTarget(it) }

            val chars = activeChars
            val afModes = chars?.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: IntArray(0)
            when {
                afModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) ->
                    req.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
                afModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO) ->
                    req.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
            }

            val activeRect = chars?.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
            if (activeRect != null) {
                val mw = (activeRect.width() * 0.45f).toInt()
                val mh = (activeRect.height() * 0.45f).toInt()
                val cx = activeRect.centerX()
                val cy = activeRect.centerY()
                val centerMeter = MeteringRectangle(
                    Rect(cx - mw / 2, cy - mh / 2, cx + mw / 2, cy + mh / 2),
                    MeteringRectangle.METERING_WEIGHT_MAX - 1
                )
                if ((chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AE) ?: 0) > 0) {
                    req.set(CaptureRequest.CONTROL_AE_REGIONS, arrayOf(centerMeter))
                }
                if ((chars.get(CameraCharacteristics.CONTROL_MAX_REGIONS_AF) ?: 0) > 0) {
                    req.set(CaptureRequest.CONTROL_AF_REGIONS, arrayOf(centerMeter))
                }
            }

            if (chars?.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true) {
                req.set(
                    CaptureRequest.FLASH_MODE,
                    if (torchEnabled) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF
                )
            }

            session.setRepeatingRequest(req.build(), null, bgHandler)
        } catch (e: Exception) {
            Log.w(TAG, "applyRepeatingRequest error: ${e.message}")
        }
    }

    fun setTorch(enabled: Boolean) {
        torchEnabled = enabled
        bgHandler?.post { applyRepeatingRequest() }
    }

    fun triggerRefocus() {
        bgHandler?.post {
            val camera = cameraDevice ?: return@post
            val session = captureSession ?: return@post
            val surfaces = listOfNotNull(previewSurface?.takeIf { it.isValid }, imageReader?.surface)
            if (surfaces.isEmpty()) return@post
            try {
                val req = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW)
                surfaces.forEach { req.addTarget(it) }
                req.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_AUTO)
                req.set(CaptureRequest.CONTROL_AF_TRIGGER, CaptureRequest.CONTROL_AF_TRIGGER_START)
                session.capture(req.build(), null, bgHandler)
                bgHandler?.postDelayed({ applyRepeatingRequest() }, 1500)
            } catch (_: Exception) {
            }
        }
    }

    fun updateTransform(textureView: TextureView, viewWidth: Int, viewHeight: Int) {
        if (viewWidth <= 0 || viewHeight <= 0) return
        val displayRotation = getDisplayRotation()
        val matrix = Matrix()
        val viewRect = RectF(0f, 0f, viewWidth.toFloat(), viewHeight.toFloat())
        val centerX = viewRect.centerX()
        val centerY = viewRect.centerY()

        val bufW = chosenPreviewSize.width.toFloat()
        val bufH = chosenPreviewSize.height.toFloat()

        if (displayRotation == Surface.ROTATION_90 || displayRotation == Surface.ROTATION_270) {
            val bufRect = RectF(0f, 0f, bufH, bufW)
            bufRect.offset(centerX - bufRect.centerX(), centerY - bufRect.centerY())
            matrix.setRectToRect(viewRect, bufRect, Matrix.ScaleToFit.FILL)
            val scale = maxOf(viewHeight / bufH, viewWidth / bufW)
            matrix.postScale(scale, scale, centerX, centerY)
            matrix.postRotate((90 * (displayRotation - 2)).toFloat(), centerX, centerY)
        } else {
            val swapped = (sensorOrientation == 90 || sensorOrientation == 270)
            val dispBufW = if (swapped) bufH else bufW
            val dispBufH = if (swapped) bufW else bufH
            val viewAspect = viewWidth.toFloat() / viewHeight.toFloat()
            val bufAspect = dispBufW / dispBufH
            val scaleX: Float
            val scaleY: Float
            if (bufAspect > viewAspect) {
                scaleX = bufAspect / viewAspect
                scaleY = 1f
            } else {
                scaleX = 1f
                scaleY = viewAspect / bufAspect
            }
            matrix.setScale(scaleX, scaleY, centerX, centerY)
            if (displayRotation == Surface.ROTATION_180) {
                matrix.postRotate(180f, centerX, centerY)
            }
        }
        textureView.setTransform(matrix)
    }

    private fun getDisplayRotation(): Int {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                context.display?.rotation ?: Surface.ROTATION_0
            } else {
                @Suppress("DEPRECATION")
                (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay.rotation
            }
        } catch (_: Exception) {
            Surface.ROTATION_0
        }
    }

    private fun pickOptimalSize(sizes: List<Size>, targetWidth: Int, targetHeight: Int): Size {
        if (sizes.isEmpty()) return Size(targetWidth, targetHeight)
        val candidates = sizes.filter { it.width in 640..1920 && it.height in 480..1200 }
        val pool = candidates.ifEmpty { sizes }
        return pool.minByOrNull { s ->
            abs(s.width - targetWidth) + abs(s.height - targetHeight)
        } ?: Size(targetWidth, targetHeight)
    }

    fun stop() {
        done.set(true)
        try { captureSession?.stopRepeating() } catch (_: Exception) {}
        try { captureSession?.close() } catch (_: Exception) {}
        captureSession = null
        try { cameraDevice?.close() } catch (_: Exception) {}
        cameraDevice = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
        try { previewSurface?.release() } catch (_: Exception) {}
        previewSurface = null
        bgThread?.quitSafely()
        bgThread = null
        bgHandler = null
    }
}
