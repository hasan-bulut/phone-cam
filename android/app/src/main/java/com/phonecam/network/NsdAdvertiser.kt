package com.phonecam.network

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.util.Log

class NsdAdvertiser(private val context: Context) {
    companion object {
        private const val TAG = "NsdAdvertiser"
        const val SERVICE_TYPE = "_phonecam._tcp."
    }

    private val nsdManager = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    private var registrationListener: NsdManager.RegistrationListener? = null
    private var registered = false

    fun start(port: Int, displayName: String, pinRequired: Boolean) {
        stop()
        val info = NsdServiceInfo().apply {
            serviceName = "PhoneCam-${Build.MODEL.take(18)}"
            serviceType = SERVICE_TYPE
            this.port = port
            setAttribute("name", displayName.take(40))
            setAttribute("model", Build.MODEL.take(32))
            setAttribute("ver", "1")
            setAttribute("pin", if (pinRequired) "1" else "0")
        }

        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {
                registered = true
                Log.i(TAG, "NSD service registered: ${serviceInfo.serviceName} on port $port")
            }

            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                registered = false
                Log.w(TAG, "NSD registration failed: $errorCode")
            }

            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) {
                registered = false
                Log.i(TAG, "NSD service unregistered")
            }

            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                Log.w(TAG, "NSD unregistration failed: $errorCode")
            }
        }

        registrationListener = listener
        try {
            nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (e: Exception) {
            Log.w(TAG, "registerService exception: ${e.message}")
        }
    }

    fun stop() {
        val listener = registrationListener ?: return
        registrationListener = null
        if (registered) {
            try {
                nsdManager.unregisterService(listener)
            } catch (e: Exception) {
                Log.w(TAG, "unregisterService exception: ${e.message}")
            }
        }
        registered = false
    }
}
