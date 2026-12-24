package com.phonecam

import com.phonecam.network.TlsHelper
import com.phonecam.protocol.CameraSettings
import com.phonecam.ui.parsePcQrPayload
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.security.cert.CertificateException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLSocket

class ProtocolAndTlsTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun cameraSettingsMergeHandlesNullsInvalidTypesAndRotationNormalization() {
        val base = CameraSettings(
            cameraId = "0",
            width = 1920,
            height = 1080,
            fps = 30,
            bitrateMbps = 16f,
            zoom = 1.5f,
            rotation = 0
        )

        val incoming = JSONObject().apply {
            put("cameraId", JSONObject.NULL)
            put("width", "not-an-int")
            put("height", 2160)
            put("fps", 999) // clamped to 240
            put("bitrateMbps", "NaN") // org.json getDouble("NaN") yields Double.NaN -> guarded by isFinite()
            put("aperture", "Infinity") // guarded by isFinite()
            put("zoom", "bad")
            put("rotation", -90) // normalized to 270
            put("codec", "HEVC") // lowercased
            put("audioChannels", 8) // clamped to 2
            put("torchEnabled", true)
        }

        val merged = base.merge(incoming)
        assertEquals("0", merged.cameraId)
        assertEquals(1920, merged.width)
        assertEquals(2160, merged.height)
        assertEquals(240, merged.fps)
        assertEquals(16f, merged.bitrateMbps, 0.001f)
        assertEquals(1.5f, merged.zoom, 0.001f)
        assertEquals(270, merged.rotation)
        assertEquals("hevc", merged.codec)
        assertEquals(2, merged.audioChannels)
        assertTrue(merged.torchEnabled)

        val oddRot = base.merge(JSONObject().put("rotation", 450))
        assertEquals(90, oddRot.rotation)
    }

    @Test
    fun parsePcQrPayloadParsesCompactPinnedMultiIpAndLegacyFormats() {
        val compact = parsePcQrPayload("pc://192.168.1.42,10.0.0.5:9877/a1b2c3d4e5f6/0123456789ABCDEF")
        assertNotNull(compact)
        assertEquals(listOf("192.168.1.42", "10.0.0.5"), compact!!.hosts)
        assertEquals("192.168.1.42", compact.primaryHost)
        assertEquals(9877, compact.port)
        assertEquals("a1b2c3d4e5f6", compact.token)
        assertEquals("0123456789ABCDEF", compact.certFingerprint)

        val legacy = parsePcQrPayload("phonecam-pc://192.168.0.10:9878?token=deadbeef&fp=abcdef1234567890")
        assertNotNull(legacy)
        assertEquals(listOf("192.168.0.10"), legacy!!.hosts)
        assertEquals(9878, legacy.port)
        assertEquals("deadbeef", legacy.token)
        assertEquals("ABCDEF1234567890", legacy.certFingerprint)

        assertNull(parsePcQrPayload("https://example.com/not-phonecam"))
        assertNull(parsePcQrPayload("pc://192.168.1.1:9877/"))
        assertNull(parsePcQrPayload(""))
    }

    @Test
    fun tlsHelperGeneratesValidEcCertPersistsKeystoreAndEnforcesFingerprintPinning() {
        val dir = tempFolder.newFolder("tls-store")
        val helper = TlsHelper(dir)

        val first = helper.getOrCreateServerTls()
        assertNotNull(first)
        val (serverCtx, fp) = first!!
        assertEquals(64, fp.length)
        assertTrue(fp.all { it in '0'..'9' || it in 'A'..'F' })

        // Second helper instance against same directory must reload persisted PKCS12 with identical fingerprint
        val reloaded = TlsHelper(dir).getOrCreateServerTls()
        assertNotNull(reloaded)
        assertEquals(fp, reloaded!!.second)

        // End-to-end TLS upgrade on a plain ServerSocket (exact pattern used by StreamServer)
        val plainServer = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress("127.0.0.1", 0))
        }
        val port = plainServer.localPort

        try {
            val serverThread = Thread {
                try {
                    val raw = plainServer.accept()
                    val host = raw.inetAddress?.hostAddress ?: "127.0.0.1"
                    (serverCtx.socketFactory.createSocket(raw, host, raw.port, true) as SSLSocket).use { s ->
                        s.useClientMode = false
                        s.startHandshake()
                        s.outputStream.write(42)
                        s.outputStream.flush()
                    }
                } catch (_: Exception) {
                }
            }.apply { start() }

            val okClientCtx = TlsHelper.createPinnedClientSslContext(fp.take(16))
            (okClientCtx.socketFactory.createSocket("127.0.0.1", port) as SSLSocket).use { c ->
                c.useClientMode = true
                c.startHandshake()
                assertTrue(c.session.protocol.startsWith("TLS"))
                assertEquals(42, c.inputStream.read())
            }
            serverThread.join(3000)

            // Mismatched fingerprint pin MUST be rejected!
            val serverThread2 = Thread {
                try {
                    val raw = plainServer.accept()
                    val host = raw.inetAddress?.hostAddress ?: "127.0.0.1"
                    (serverCtx.socketFactory.createSocket(raw, host, raw.port, true) as SSLSocket).use { s ->
                        s.useClientMode = false
                        s.startHandshake()
                    }
                } catch (_: Exception) {
                }
            }.apply { start() }

            val badClientCtx = TlsHelper.createPinnedClientSslContext("0000000000000000")
            var rejected = false
            try {
                (badClientCtx.socketFactory.createSocket("127.0.0.1", port) as SSLSocket).use { c ->
                    c.useClientMode = true
                    c.startHandshake()
                }
            } catch (e: SSLHandshakeException) {
                rejected = hasCertException(e)
            } catch (e: CertificateException) {
                rejected = true
            }
            assertTrue("Mismatched TLS fingerprint must fail handshake", rejected)
            serverThread2.join(3000)
        } finally {
            plainServer.close()
        }
    }

    private fun hasCertException(err: Throwable?): Boolean {
        var cur = err
        while (cur != null) {
            if (cur is CertificateException) return true
            if (cur.message?.contains("TLS fingerprint mismatch", ignoreCase = true) == true) return true
            cur = cur.cause
        }
        return false
    }
}
