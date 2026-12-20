package com.phonecam.encoder

import android.graphics.SurfaceTexture
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLExt
import android.opengl.EGLSurface
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Hardware-accelerated OpenGL ES 2.0 OES external texture bridge between Camera2 and MediaCodec.
 *
 * Solves two widespread OEM Camera2 HAL bugs simultaneously:
 * 1. Eliminates pink/magenta chroma corruption caused by vendor ISP fractional digital zoom scalers
 *    and mid-stream UBWC/NV12 gralloc format switches on direct Camera2 -> MediaCodec surfaces.
 * 2. Provides smooth, universal GPU shader zoom (1.0x..20.0x) on every lens — including physical
 *    sub-cameras (<logicalId>:phys:<physId>) where HAL SCALER_CROP_REGION is ignored or disabled.
 */
class GlVideoSurfaceBridge(
    private val width: Int,
    private val height: Int,
    private val targetFps: Int,
    private val encoderInputSurface: Surface
) {
    companion object {
        private const val TAG = "GlVideoSurfaceBridge"
        private const val EGL_RECORDABLE_ANDROID = 0x3142

        private const val VERTEX_SHADER = """
            uniform mat4 uSTMatrix;
            uniform float uZoom;
            attribute vec4 aPosition;
            attribute vec4 aTextureCoord;
            varying vec2 vTextureCoord;
            void main() {
                gl_Position = aPosition;
                vec2 centered = (aTextureCoord.xy - vec2(0.5, 0.5)) / uZoom + vec2(0.5, 0.5);
                vTextureCoord = (uSTMatrix * vec4(centered, 0.0, 1.0)).xy;
            }
        """

        private const val FRAGMENT_SHADER = """
            #extension GL_OES_EGL_image_external : require
            precision mediump float;
            varying vec2 vTextureCoord;
            uniform samplerExternalOES sTexture;
            void main() {
                gl_FragColor = texture2D(sTexture, vTextureCoord);
            }
        """

        // Full-screen triangle strip: X, Y, U, V
        private val QUAD_COORDS = floatArrayOf(
            -1.0f, -1.0f, 0.0f, 0.0f,
             1.0f, -1.0f, 1.0f, 0.0f,
            -1.0f,  1.0f, 0.0f, 1.0f,
             1.0f,  1.0f, 1.0f, 1.0f
        )
    }

    @Volatile
    private var zoomFactor: Float = 1.0f

    private val released = AtomicBoolean(false)
    private var glThread: HandlerThread? = null
    private var glHandler: Handler? = null

    private var eglDisplay: EGLDisplay = EGL14.EGL_NO_DISPLAY
    private var eglContext: EGLContext = EGL14.EGL_NO_CONTEXT
    private var eglSurface: EGLSurface = EGL14.EGL_NO_SURFACE

    private var oesTextureId: Int = 0
    private var programId: Int = 0
    private var aPositionLoc: Int = -1
    private var aTextureCoordLoc: Int = -1
    private var uSTMatrixLoc: Int = -1
    private var uZoomLoc: Int = -1

    private var surfaceTexture: SurfaceTexture? = null
    var cameraInputSurface: Surface? = null
        private set

    private val stMatrix = FloatArray(16)
    private val rawBufferMatrix = FloatArray(16)
    private var nextFrameDeadlineNs: Long = 0L
    private val vertexBuffer: FloatBuffer = ByteBuffer
        .allocateDirect(QUAD_COORDS.size * 4)
        .order(ByteOrder.nativeOrder())
        .asFloatBuffer()
        .apply {
            put(QUAD_COORDS)
            position(0)
        }

    fun start(): Surface {
        val thread = HandlerThread("PhoneCam-GlBridge").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
        val handler = Handler(thread.looper)
        glThread = thread
        glHandler = handler

        val initLatch = CountDownLatch(1)
        var initError: Exception? = null

        handler.post {
            try {
                initEglAndGlLocked()
            } catch (e: Exception) {
                initError = e
                Log.e(TAG, "GL bridge init failed: ${e.message}", e)
                teardownGlLocked()
            } finally {
                initLatch.countDown()
            }
        }

        if (!initLatch.await(3, TimeUnit.SECONDS)) {
            release()
            throw IllegalStateException("GlVideoSurfaceBridge initialization timed out")
        }
        initError?.let { err ->
            release()
            throw err
        }
        return cameraInputSurface
            ?: throw IllegalStateException("GlVideoSurfaceBridge failed to create camera Surface")
    }

    fun setZoom(zoom: Float) {
        zoomFactor = zoom.coerceIn(1.0f, 30.0f)
    }

    private fun initEglAndGlLocked() {
        val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        if (display == EGL14.EGL_NO_DISPLAY) {
            throw IllegalStateException("eglGetDisplay failed")
        }
        val version = IntArray(2)
        if (!EGL14.eglInitialize(display, version, 0, version, 1)) {
            throw IllegalStateException("eglInitialize failed")
        }
        eglDisplay = display

        val attribList = intArrayOf(
            EGL14.EGL_RED_SIZE, 8,
            EGL14.EGL_GREEN_SIZE, 8,
            EGL14.EGL_BLUE_SIZE, 8,
            EGL14.EGL_ALPHA_SIZE, 8,
            EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
            EGL_RECORDABLE_ANDROID, 1,
            EGL14.EGL_NONE
        )
        val configs = arrayOfNulls<EGLConfig>(1)
        val numConfigs = IntArray(1)
        if (!EGL14.eglChooseConfig(display, attribList, 0, configs, 0, configs.size, numConfigs, 0) ||
            numConfigs[0] <= 0 || configs[0] == null
        ) {
            throw IllegalStateException("eglChooseConfig failed")
        }
        val config = configs[0]!!

        val ctxAttribs = intArrayOf(
            EGL14.EGL_CONTEXT_CLIENT_VERSION, 2,
            EGL14.EGL_NONE
        )
        val context = EGL14.eglCreateContext(display, config, EGL14.EGL_NO_CONTEXT, ctxAttribs, 0)
        if (context == null || context == EGL14.EGL_NO_CONTEXT) {
            throw IllegalStateException("eglCreateContext failed")
        }
        eglContext = context

        val surfaceAttribs = intArrayOf(EGL14.EGL_NONE)
        val surface = EGL14.eglCreateWindowSurface(display, config, encoderInputSurface, surfaceAttribs, 0)
        if (surface == null || surface == EGL14.EGL_NO_SURFACE) {
            throw IllegalStateException("eglCreateWindowSurface failed")
        }
        eglSurface = surface

        if (!EGL14.eglMakeCurrent(display, surface, surface, context)) {
            throw IllegalStateException("eglMakeCurrent failed")
        }
        // Prevent LTPO / dimmed-screen VSync from throttling 60fps encoder buffer swaps
        EGL14.eglSwapInterval(display, 0)

        programId = createProgram(VERTEX_SHADER, FRAGMENT_SHADER)
        aPositionLoc = GLES20.glGetAttribLocation(programId, "aPosition")
        aTextureCoordLoc = GLES20.glGetAttribLocation(programId, "aTextureCoord")
        uSTMatrixLoc = GLES20.glGetUniformLocation(programId, "uSTMatrix")
        uZoomLoc = GLES20.glGetUniformLocation(programId, "uZoom")

        val texIds = IntArray(1)
        GLES20.glGenTextures(1, texIds, 0)
        oesTextureId = texIds[0]
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTextureId)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
        GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)

        val st = SurfaceTexture(oesTextureId)
        st.setDefaultBufferSize(width, height)
        st.setOnFrameAvailableListener({ renderFrameLocked() }, glHandler)
        surfaceTexture = st
        cameraInputSurface = Surface(st)
    }

    /**
     * Strips Camera3OutputStream's preview display rotation/mirror (HAL_TRANSFORM_ROT_90 / ROT_270 / FLIP_H)
     * that Android attaches to SurfaceTexture consumers, while preserving the exact gralloc valid crop bounds
     * [uMin..uMax, vMin..vMax] and OpenGL vertical inversion (mtxFlipV).
     *
     * This ensures frames rendered into MediaCodec have the exact same raw landscape sensor orientation and
     * aspect ratio as a direct Camera2 -> MediaCodec.createInputSurface() stream (no 90° portrait stretch).
     */
    private fun buildRawBufferMatrix(st: FloatArray, out: FloatArray) {
        val u00 = st[12]
        val v00 = st[13]
        val u10 = st[0] + st[12]
        val v10 = st[1] + st[13]
        val u01 = st[4] + st[12]
        val v01 = st[5] + st[13]
        val u11 = st[0] + st[4] + st[12]
        val v11 = st[1] + st[5] + st[13]

        var uMin = minOf(u00, u10, u01, u11).coerceIn(0f, 1f)
        var uMax = maxOf(u00, u10, u01, u11).coerceIn(0f, 1f)
        var vMin = minOf(v00, v10, v01, v11).coerceIn(0f, 1f)
        var vMax = maxOf(v00, v10, v01, v11).coerceIn(0f, 1f)
        if (uMax - uMin < 0.1f || vMax - vMin < 0.1f) {
            uMin = 0f
            uMax = 1f
            vMin = 0f
            vMax = 1f
        }

        java.util.Arrays.fill(out, 0f)
        out[0] = uMax - uMin
        out[5] = -(vMax - vMin)
        out[10] = 1f
        out[12] = uMin
        out[13] = vMax
        out[15] = 1f
    }

    private fun renderFrameLocked() {
        if (released.get()) return
        val st = surfaceTexture ?: return
        val display = eglDisplay
        val surface = eglSurface
        if (display == EGL14.EGL_NO_DISPLAY || surface == EGL14.EGL_NO_SURFACE) return

        try {
            // Always latch and release the BufferQueue slot immediately so Camera2 never stalls
            st.updateTexImage()
            val tsNs = st.timestamp.takeIf { it > 0L } ?: SystemClock.elapsedRealtimeNanos()

            // Pace intermediate target frame rates (e.g. 15/24/25fps from 30fps AE, or 48/50fps from 60fps AE)
            // without ever dropping jittered frames when Camera2 already runs natively at targetFps.
            if (targetFps in 1..59) {
                val intervalNs = 1_000_000_000L / targetFps
                val toleranceNs = intervalNs / 5L
                if (nextFrameDeadlineNs != 0L && tsNs + toleranceNs < nextFrameDeadlineNs) {
                    return
                }
                nextFrameDeadlineNs = if (nextFrameDeadlineNs == 0L || tsNs > nextFrameDeadlineNs + intervalNs) {
                    tsNs + intervalNs
                } else {
                    nextFrameDeadlineNs + intervalNs
                }
            }

            st.getTransformMatrix(stMatrix)
            buildRawBufferMatrix(stMatrix, rawBufferMatrix)

            GLES20.glViewport(0, 0, width, height)
            GLES20.glUseProgram(programId)

            GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
            GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, oesTextureId)

            vertexBuffer.position(0)
            GLES20.glVertexAttribPointer(aPositionLoc, 2, GLES20.GL_FLOAT, false, 16, vertexBuffer)
            GLES20.glEnableVertexAttribArray(aPositionLoc)

            vertexBuffer.position(2)
            GLES20.glVertexAttribPointer(aTextureCoordLoc, 2, GLES20.GL_FLOAT, false, 16, vertexBuffer)
            GLES20.glEnableVertexAttribArray(aTextureCoordLoc)

            GLES20.glUniformMatrix4fv(uSTMatrixLoc, 1, false, rawBufferMatrix, 0)
            GLES20.glUniform1f(uZoomLoc, zoomFactor)

            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)

            EGLExt.eglPresentationTimeANDROID(display, surface, tsNs)
            EGL14.eglSwapBuffers(display, surface)
        } catch (e: Exception) {
            if (!released.get()) {
                Log.w(TAG, "Frame render skipped: ${e.message}")
            }
        }
    }

    private fun compileShader(type: Int, source: String): Int {
        val shader = GLES20.glCreateShader(type)
        if (shader == 0) throw IllegalStateException("glCreateShader($type) returned 0")
        GLES20.glShaderSource(shader, source)
        GLES20.glCompileShader(shader)
        val compiled = IntArray(1)
        GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, compiled, 0)
        if (compiled[0] == 0) {
            val log = GLES20.glGetShaderInfoLog(shader)
            GLES20.glDeleteShader(shader)
            throw IllegalStateException("GL shader compile failed: $log")
        }
        return shader
    }

    private fun createProgram(vertexSrc: String, fragmentSrc: String): Int {
        val vs = compileShader(GLES20.GL_VERTEX_SHADER, vertexSrc)
        val fs = compileShader(GLES20.GL_FRAGMENT_SHADER, fragmentSrc)
        val program = GLES20.glCreateProgram()
        if (program == 0) throw IllegalStateException("glCreateProgram returned 0")
        GLES20.glAttachShader(program, vs)
        GLES20.glAttachShader(program, fs)
        GLES20.glLinkProgram(program)
        GLES20.glDeleteShader(vs)
        GLES20.glDeleteShader(fs)

        val linked = IntArray(1)
        GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, linked, 0)
        if (linked[0] == 0) {
            val log = GLES20.glGetProgramInfoLog(program)
            GLES20.glDeleteProgram(program)
            throw IllegalStateException("GL program link failed: $log")
        }
        return program
    }

    private fun teardownGlLocked() {
        try {
            surfaceTexture?.setOnFrameAvailableListener(null)
        } catch (_: Exception) {
        }
        try {
            cameraInputSurface?.release()
        } catch (_: Exception) {
        }
        cameraInputSurface = null

        try {
            surfaceTexture?.release()
        } catch (_: Exception) {
        }
        surfaceTexture = null

        if (eglDisplay != EGL14.EGL_NO_DISPLAY) {
            try {
                if (programId != 0) {
                    GLES20.glDeleteProgram(programId)
                    programId = 0
                }
                if (oesTextureId != 0) {
                    GLES20.glDeleteTextures(1, intArrayOf(oesTextureId), 0)
                    oesTextureId = 0
                }
            } catch (_: Exception) {
            }

            try {
                EGL14.eglMakeCurrent(
                    eglDisplay,
                    EGL14.EGL_NO_SURFACE,
                    EGL14.EGL_NO_SURFACE,
                    EGL14.EGL_NO_CONTEXT
                )
            } catch (_: Exception) {
            }
            if (eglSurface != EGL14.EGL_NO_SURFACE) {
                try {
                    EGL14.eglDestroySurface(eglDisplay, eglSurface)
                } catch (_: Exception) {
                }
                eglSurface = EGL14.EGL_NO_SURFACE
            }
            if (eglContext != EGL14.EGL_NO_CONTEXT) {
                try {
                    EGL14.eglDestroyContext(eglDisplay, eglContext)
                } catch (_: Exception) {
                }
                eglContext = EGL14.EGL_NO_CONTEXT
            }
            try {
                EGL14.eglTerminate(eglDisplay)
            } catch (_: Exception) {
            }
            eglDisplay = EGL14.EGL_NO_DISPLAY
        }
    }

    fun release() {
        if (!released.compareAndSet(false, true)) return
        val handler = glHandler
        val thread = glThread
        if (handler != null && thread != null) {
            if (Thread.currentThread() === thread) {
                teardownGlLocked()
            } else {
                val latch = CountDownLatch(1)
                val posted = handler.post {
                    try {
                        teardownGlLocked()
                    } finally {
                        latch.countDown()
                    }
                }
                if (posted) {
                    try {
                        latch.await(800, TimeUnit.MILLISECONDS)
                    } catch (_: InterruptedException) {
                    }
                }
            }
            thread.quitSafely()
            try {
                thread.join(500)
            } catch (_: InterruptedException) {
            }
        }
        glHandler = null
        glThread = null
    }
}
