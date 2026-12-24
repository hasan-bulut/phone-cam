package com.phonecam.network

import android.content.Context
import android.util.Log
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

/**
 * Dependency-free EC P-256 self-signed X.509 v3 certificate & TLS 1.2/1.3 helper.
 * Works identically across Android API 26-35 and JVM unit tests without BouncyCastle.
 */
class TlsHelper(private val storageDir: File) {
    constructor(context: Context) : this(context.filesDir)

    companion object {
        private const val TAG = "TlsHelper"
        private const val KEYSTORE_FILE = "phonecam_tls.p12"
        private const val KEY_ALIAS = "phonecam-tls"
        private val KEYSTORE_PASS = "phonecam-local-ks".toCharArray()

        fun sha256FingerprintHex(cert: X509Certificate): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
                sb.append(String.format(Locale.US, "%02X", b.toInt() and 0xFF))
            }
            return sb.toString()
        }

        fun generateSelfSignedEcCert(
            commonName: String = "PhoneCam Android",
            validDays: Long = 365L
        ): Pair<KeyPair, X509Certificate> {
            val kpg = KeyPairGenerator.getInstance("EC")
            kpg.initialize(ECGenParameterSpec("secp256r1"), SecureRandom())
            val keyPair = kpg.generateKeyPair()
            val cert = buildSelfSignedX509(keyPair.private, keyPair.public.encoded, commonName, validDays)
            return keyPair to cert
        }

        fun createPinnedClientSslContext(expectedFpPrefix: String?): SSLContext {
            val normalizedExpected = expectedFpPrefix?.replace(":", "")?.trim()?.uppercase(Locale.US)
            val trustManager = object : X509TrustManager {
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = Unit

                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    if (chain.isEmpty()) {
                        throw CertificateException("Empty TLS certificate chain")
                    }
                    if (!normalizedExpected.isNullOrEmpty()) {
                        val actualFp = sha256FingerprintHex(chain[0])
                        if (!actualFp.startsWith(normalizedExpected) && actualFp != normalizedExpected) {
                            throw CertificateException(
                                "TLS fingerprint mismatch (expected prefix=$normalizedExpected, actual=${actualFp.take(16)})"
                            )
                        }
                    }
                }

                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }

            return SSLContext.getInstance("TLS").apply {
                init(null, arrayOf<TrustManager>(trustManager), SecureRandom())
            }
        }

        // --- Minimal ASN.1 DER X.509 v3 Builder (ECDSA with SHA-256, RFC 5758) ---

        private fun derLen(len: Int): ByteArray {
            if (len < 0x80) return byteArrayOf(len.toByte())
            val tmp = ArrayList<Byte>(4)
            var rem = len
            while (rem > 0) {
                tmp.add(0, (rem and 0xFF).toByte())
                rem = rem ushr 8
            }
            val out = ByteArray(1 + tmp.size)
            out[0] = (0x80 or tmp.size).toByte()
            for (i in tmp.indices) out[i + 1] = tmp[i]
            return out
        }

        private fun derTag(tag: Int, content: ByteArray): ByteArray {
            val lenBytes = derLen(content.size)
            val out = ByteArray(1 + lenBytes.size + content.size)
            out[0] = tag.toByte()
            System.arraycopy(lenBytes, 0, out, 1, lenBytes.size)
            System.arraycopy(content, 0, out, 1 + lenBytes.size, content.size)
            return out
        }

        private fun concat(vararg chunks: ByteArray): ByteArray {
            val baos = ByteArrayOutputStream()
            for (c in chunks) baos.write(c)
            return baos.toByteArray()
        }

        private fun derSequence(vararg items: ByteArray): ByteArray = derTag(0x30, concat(*items))
        private fun derSet(vararg items: ByteArray): ByteArray = derTag(0x31, concat(*items))
        private fun derExplicit(tagNum: Int, inner: ByteArray): ByteArray = derTag(0xA0 or tagNum, inner)
        private fun derBoolean(v: Boolean): ByteArray = derTag(0x01, byteArrayOf(if (v) 0xFF.toByte() else 0x00))
        private fun derOctetString(b: ByteArray): ByteArray = derTag(0x04, b)
        private fun derUtf8String(s: String): ByteArray = derTag(0x0C, s.toByteArray(StandardCharsets.UTF_8))
        private fun derBitString(b: ByteArray): ByteArray = derTag(0x03, concat(byteArrayOf(0x00), b))

        private fun derInteger(raw: ByteArray): ByteArray {
            var start = 0
            while (start < raw.size - 1 && raw[start] == 0.toByte() && (raw[start + 1].toInt() and 0x80) == 0) {
                start++
            }
            val trimmed = raw.copyOfRange(start, raw.size)
            val content = if ((trimmed[0].toInt() and 0x80) != 0) concat(byteArrayOf(0x00), trimmed) else trimmed
            return derTag(0x02, content)
        }

        private fun derOid(oid: String): ByteArray {
            val parts = oid.split('.').map { it.toInt() }
            val out = ByteArrayOutputStream()
            out.write(parts[0] * 40 + parts[1])
            for (i in 2 until parts.size) {
                var v = parts[i]
                val enc = ArrayList<Int>(4)
                enc.add(v and 0x7F)
                v = v ushr 7
                while (v > 0) {
                    enc.add(0, (v and 0x7F) or 0x80)
                    v = v ushr 7
                }
                for (b in enc) out.write(b)
            }
            return derTag(0x06, out.toByteArray())
        }

        private fun derUtcTime(date: Date): ByteArray {
            val sdf = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
            return derTag(0x17, sdf.format(date).toByteArray(StandardCharsets.US_ASCII))
        }

        private fun buildName(cn: String): ByteArray {
            return derSequence(derSet(derSequence(derOid("2.5.4.3"), derUtf8String(cn))))
        }

        private fun buildSelfSignedX509(
            privateKey: PrivateKey,
            spkiDer: ByteArray,
            commonName: String,
            validDays: Long
        ): X509Certificate {
            val sigAlg = derSequence(derOid("1.2.840.10045.4.3.2")) // ecdsa-with-SHA256
            val serial = ByteArray(16).also { SecureRandom().nextBytes(it) }
            serial[0] = (serial[0].toInt() and 0x7F).toByte()
            if (serial[0] == 0.toByte()) serial[0] = 1

            val now = System.currentTimeMillis()
            val notBefore = Date(now - 24L * 60L * 60L * 1000L)
            val notAfter = Date(now + validDays * 24L * 60L * 60L * 1000L)
            val name = buildName(commonName)

            val extBasicConstraints = derSequence(
                derOid("2.5.29.19"),
                derBoolean(true),
                derOctetString(derSequence())
            )
            val extEku = derSequence(
                derOid("2.5.29.37"),
                derOctetString(derSequence(derOid("1.3.6.1.5.5.7.3.1"), derOid("1.3.6.1.5.5.7.3.2")))
            )
            val extensions = derExplicit(3, derSequence(extBasicConstraints, extEku))

            val tbsCert = derSequence(
                derExplicit(0, derInteger(byteArrayOf(0x02))), // v3
                derInteger(serial),
                sigAlg,
                name,
                derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
                name,
                spkiDer,
                extensions
            )

            val sig = Signature.getInstance("SHA256withECDSA").apply {
                initSign(privateKey)
                update(tbsCert)
            }.sign()

            val certDer = derSequence(tbsCert, sigAlg, derBitString(sig))
            val cf = CertificateFactory.getInstance("X.509")
            return cf.generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate
        }
    }

    private var cachedSslContext: SSLContext? = null
    private var cachedFingerprint: String = ""

    @Synchronized
    fun getOrCreateServerTls(): Pair<SSLContext, String>? {
        cachedSslContext?.let { ctx ->
            if (cachedFingerprint.isNotEmpty()) return ctx to cachedFingerprint
        }

        return try {
            val ksFile = File(storageDir, KEYSTORE_FILE)
            val ks = loadOrCreateKeyStore(ksFile)
            val cert = ks.getCertificate(KEY_ALIAS) as X509Certificate
            val fp = sha256FingerprintHex(cert)

            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
            kmf.init(ks, KEYSTORE_PASS)
            val ctx = SSLContext.getInstance("TLS")
            ctx.init(kmf.keyManagers, null, SecureRandom())

            cachedSslContext = ctx
            cachedFingerprint = fp
            ctx to fp
        } catch (e: Exception) {
            Log.e(TAG, "Failed to initialize TLS server context: ${e.message}", e)
            null
        }
    }

    private fun loadOrCreateKeyStore(file: File): KeyStore {
        if (file.exists()) {
            try {
                val ks = KeyStore.getInstance("PKCS12")
                FileInputStream(file).use { fis -> ks.load(fis, KEYSTORE_PASS) }
                val cert = ks.getCertificate(KEY_ALIAS) as? X509Certificate
                val key = ks.getKey(KEY_ALIAS, KEYSTORE_PASS)
                val now = System.currentTimeMillis()
                val renewThreshold = 14L * 24L * 60L * 60L * 1000L
                if (cert != null && key != null && cert.notAfter.time - now > renewThreshold) {
                    return ks
                }
            } catch (e: Exception) {
                Log.w(TAG, "Recreating TLS keystore after load failure: ${e.message}")
            }
        }

        val (keyPair, cert) = generateSelfSignedEcCert("PhoneCam Android", 365L)
        val ks = KeyStore.getInstance("PKCS12")
        ks.load(null, KEYSTORE_PASS)
        ks.setKeyEntry(KEY_ALIAS, keyPair.private, KEYSTORE_PASS, arrayOf(cert))
        try {
            storageDir.mkdirs()
            FileOutputStream(file).use { fos -> ks.store(fos, KEYSTORE_PASS) }
        } catch (e: Exception) {
            Log.w(TAG, "Could not persist TLS keystore (using in-memory): ${e.message}")
        }
        return ks
    }
}
