package com.phonecam.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.util.Log

class NsdAdvertiser(context: Context) {
    companion object {
        private const val TAG = "NsdAdvertiser"
        const val SERVICE_TYPE = "_phonecam._tcp."
    }

    private data class PendingConfig(
        val port: Int,
        val displayName: String,
        val pinRequired: Boolean,
        val tlsFingerprint: String? = null
    )

    private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private val lock = Any()
    private var activeListener: NsdManager.RegistrationListener? = null
    private var state = State.IDLE
    private var pendingStart: PendingConfig? = null
    private var stopRequested = false

    private enum class State { IDLE, REGISTERING, REGISTERED, UNREGISTERING }

    fun start(port: Int, displayName: String, pinRequired: Boolean, tlsFingerprint: String? = null) {
        synchronized(lock) {
            val cfg = PendingConfig(port, displayName, pinRequired, tlsFingerprint)
            stopRequested = false
            when (state) {
                State.IDLE -> registerLocked(cfg)
                State.REGISTERING -> {
                    // Wait for onServiceRegistered before unregistering to avoid NsdManager IllegalArgumentException
                    pendingStart = cfg
                }
                State.REGISTERED -> {
                    pendingStart = cfg
                    unregisterLocked()
                }
                State.UNREGISTERING -> {
                    pendingStart = cfg
                }
            }
        }
    }

    fun stop() {
        synchronized(lock) {
            pendingStart = null
            when (state) {
                State.REGISTERED -> {
                    stopRequested = false
                    unregisterLocked()
                }
                State.REGISTERING -> {
                    stopRequested = true
                }
                else -> {
                    stopRequested = false
                }
            }
        }
    }

    private fun registerLocked(cfg: PendingConfig) {
        val info = NsdServiceInfo().apply {
            serviceName = "PhoneCam-${Build.MODEL.take(18)}"
            serviceType = SERVICE_TYPE
            port = cfg.port
            setAttribute("name", cfg.displayName.take(40))
            setAttribute("model", Build.MODEL.take(32))
            setAttribute("ver", "1")
            setAttribute("pin", if (cfg.pinRequired) "1" else "0")
            if (!cfg.tlsFingerprint.isNullOrBlank()) {
                setAttribute("tls", "1")
                setAttribute("fp", cfg.tlsFingerprint.take(16))
            }
        }

        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {
                synchronized(lock) {
                    if (activeListener !== this) return
                    state = State.REGISTERED
                    Log.i(TAG, "NSD service registered: ${serviceInfo.serviceName} on port ${cfg.port}")
                    if (pendingStart != null || stopRequested) {
                        stopRequested = false
                        unregisterLocked()
                    }
                }
            }

            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                synchronized(lock) {
                    if (activeListener !== this) return
                    activeListener = null
                    state = State.IDLE
                    stopRequested = false
                    Log.w(TAG, "NSD registration failed: $errorCode")
                    val next = pendingStart
                    pendingStart = null
                    if (next != null) {
                        registerLocked(next)
                    }
                }
            }

            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {
                synchronized(lock) {
                    if (activeListener === this) {
                        activeListener = null
                    }
                    state = State.IDLE
                    Log.i(TAG, "NSD service unregistered")
                    val next = pendingStart
                    pendingStart = null
                    if (next != null) {
                        registerLocked(next)
                    }
                }
            }

            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                synchronized(lock) {
                    if (activeListener === this) {
                        activeListener = null
                    }
                    state = State.IDLE
                    Log.w(TAG, "NSD unregistration failed: $errorCode")
                    val next = pendingStart
                    pendingStart = null
                    if (next != null) {
                        registerLocked(next)
                    }
                }
            }
        }

        activeListener = listener
        state = State.REGISTERING
        try {
            nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            activeListener = null
            state = State.IDLE
            Log.w(TAG, "registerService exception: ${e.message}")
        }
    }

    private fun unregisterLocked() {
        val listener = activeListener ?: run {
            state = State.IDLE
            return
        }
        state = State.UNREGISTERING
        try {
            nsdManager.unregisterService(listener)
        } catch (e: Exception) {
            activeListener = null
            state = State.IDLE
            Log.w(TAG, "unregisterService exception: ${e.message}")
            val next = pendingStart
            pendingStart = null
            if (next != null) {
                registerLocked(next)
            }
        }
    }
}
