package com.phonecam

import android.Manifest
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.phonecam.service.PhoneCamService
import com.phonecam.service.ServiceUiState
import com.phonecam.ui.QrScannerOverlay
import kotlinx.coroutines.flow.MutableStateFlow
import java.util.Locale

class MainActivity : ComponentActivity() {

    private var boundService: PhoneCamService? = null
    private var isBound = false
    private val fallbackState = MutableStateFlow(ServiceUiState())
    private val serviceFlow = mutableStateOf<PhoneCamService?>(null)
    private val permissionsGranted = mutableStateOf(false)

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val camOk = results[Manifest.permission.CAMERA] == true ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        permissionsGranted.value = camOk
        if (camOk) {
            startAndBindService()
        }
    }

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val svc = (binder as PhoneCamService.LocalBinder).getService()
            boundService = svc
            serviceFlow.value = svc
            isBound = true
            svc.ensureServerStarted()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            boundService = null
            serviceFlow.value = null
            isBound = false
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        checkAndRequestPermissions()

        setContent {
            val svc = serviceFlow.value
            val uiState by (svc?.uiState ?: fallbackState).collectAsState()
            val hasPerm by permissionsGranted
            var scanningQr by remember { mutableStateOf(false) }

            // Dynamically adjust window brightness for AMOLED Screen Dim mode
            LaunchedEffect(uiState.screenDim) {
                val lp = window.attributes
                lp.screenBrightness = if (uiState.screenDim) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                window.attributes = lp
            }

            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = Color(0xFF38BDF8),
                    background = Color(0xFF090D16),
                    surface = Color(0xFF111827),
                    surfaceVariant = Color(0xFF182133),
                    onBackground = Color(0xFFF1F5F9),
                    onSurface = Color(0xFFF1F5F9)
                )
            ) {
                when {
                    scanningQr && hasPerm -> {
                        QrScannerOverlay(
                            onScanned = { scanned ->
                                scanningQr = false
                                svc?.connectViaPcQr(scanned.hosts, scanned.port, scanned.token)
                            },
                            onCancel = { scanningQr = false }
                        )
                    }
                    uiState.screenDim -> {
                        BlackoutOverlay(
                            uiState = uiState,
                            onWake = { svc?.setScreenDim(false) }
                        )
                    }
                    else -> {
                        PhoneCamScreen(
                            hasPermission = hasPerm,
                            uiState = uiState,
                            onRequestPermission = { checkAndRequestPermissions() },
                            onOpenQrScanner = {
                                svc?.prepareForQrScan()
                                scanningQr = true
                            },
                            onDisconnectClient = { svc?.disconnectClient() },
                            onRefreshIp = { svc?.refreshNetworkInfo() },
                            onTogglePin = { svc?.setPinEnabled(it) },
                            onRegeneratePin = { svc?.regeneratePin() },
                            onDimScreen = { svc?.setScreenDim(true) },
                            onStopService = {
                                if (isBound) {
                                    unbindService(connection)
                                    isBound = false
                                }
                                val stop = Intent(this, PhoneCamService::class.java).apply {
                                    action = PhoneCamService.ACTION_STOP
                                }
                                startService(stop)
                                finish()
                            }
                        )
                    }
                }
            }
        }
    }

    private fun requiredPermissions(): Array<String> {
        val list = mutableListOf(
            Manifest.permission.CAMERA,
            Manifest.permission.RECORD_AUDIO
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list.toTypedArray()
    }

    private fun checkAndRequestPermissions() {
        val missing = requiredPermissions().filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            permissionsGranted.value = true
            startAndBindService()
        } else {
            permissionLauncher.launch(missing.toTypedArray())
        }
    }

    private fun startAndBindService() {
        val intent = Intent(this, PhoneCamService::class.java).apply {
            action = PhoneCamService.ACTION_START
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
        bindService(intent, connection, Context.BIND_AUTO_CREATE)
    }

    override fun onDestroy() {
        if (isBound) {
            unbindService(connection)
            isBound = false
        }
        super.onDestroy()
    }
}

@Composable
private fun BlackoutOverlay(
    uiState: ServiceUiState,
    onWake: () -> Unit
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .clickable { onWake() },
        contentAlignment = Alignment.Center
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = when {
                    uiState.streaming && uiState.settings.videoEnabled ->
                        "● ${uiState.settings.width}×${uiState.settings.height} · ${uiState.actualFps.toInt()} FPS"
                    uiState.streaming && uiState.settings.audioEnabled ->
                        "● Yalnızca Mikrofon Aktif (48 kHz)"
                    else -> "PhoneCam Aktif"
                },
                color = Color(0xFF334155),
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = "Ekranı açmak için dokunun",
                color = Color(0xFF1E293B),
                fontSize = 12.sp
            )
        }
    }
}

@Composable
private fun PhoneCamScreen(
    hasPermission: Boolean,
    uiState: ServiceUiState,
    onRequestPermission: () -> Unit,
    onOpenQrScanner: () -> Unit,
    onDisconnectClient: () -> Unit,
    onRefreshIp: () -> Unit,
    onTogglePin: (Boolean) -> Unit,
    onRegeneratePin: () -> Unit,
    onDimScreen: () -> Unit,
    onStopService: () -> Unit
) {
    val scroll = rememberScrollState()

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = MaterialTheme.colorScheme.background
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .verticalScroll(scroll)
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // Header
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "PhoneCam",
                        fontSize = 26.sp,
                        fontWeight = FontWeight.Bold,
                        color = Color.White
                    )
                    Text(
                        text = uiState.capabilities?.device?.displayName ?: "Universal Camera Server",
                        fontSize = 13.sp,
                        color = Color(0xFF94A3B8)
                    )
                }
                StatusBadge(uiState)
            }

            if (!hasPermission) {
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF1E293B)),
                    shape = RoundedCornerShape(16.dp)
                ) {
                    Column(
                        modifier = Modifier.padding(20.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp)
                    ) {
                        Text("Kamera ve Mikrofon İzni Gerekli", fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
                        Text(
                            "Telefonunuzun tüm kamera özelliklerini (4K60, zoom, manuel odak vb.) PC'ye aktarmak için izin vermelisiniz.",
                            color = Color(0xFF94A3B8),
                            fontSize = 13.sp
                        )
                        Button(onClick = onRequestPermission, modifier = Modifier.fillMaxWidth()) {
                            Text("İzinleri Ver")
                        }
                    }
                }
                return@Column
            }

            // Live Stream Telemetry Card
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                shape = RoundedCornerShape(16.dp)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        MetricTile(
                            "Video",
                            if (!uiState.settings.videoEnabled) "Kapalı (Ses)"
                            else "${uiState.settings.width}×${uiState.settings.height}"
                        )
                        MetricTile(
                            "FPS",
                            if (uiState.streaming && uiState.settings.videoEnabled) "${uiState.actualFps.toInt()} fps"
                            else if (!uiState.settings.videoEnabled) "—"
                            else "${uiState.settings.fps} hedef"
                        )
                        MetricTile(
                            "Bitrate",
                            if (uiState.streaming && uiState.settings.videoEnabled)
                                String.format(Locale.US, "%.1f Mbps", uiState.bitrateMbps)
                            else "—"
                        )
                        MetricTile("Pil / Isı", "${uiState.batteryPercent}% · ${uiState.batteryTempC.toInt()}°C")
                    }

                    val camCount = uiState.capabilities?.cameras?.size ?: 0
                    val maxProfile = uiState.capabilities?.cameras?.flatMap { it.videoProfiles }
                        ?.maxByOrNull { it.width * it.height }
                    val maxFpsOverall = uiState.capabilities?.cameras?.flatMap { it.videoProfiles }
                        ?.flatMap { it.fpsList }?.maxOrNull() ?: 30
                    Text(
                        text = if (maxProfile != null) {
                            "Algılanan: $camCount lens · Maks: ${maxProfile.width}×${maxProfile.height} · ${maxFpsOverall}fps"
                        } else {
                            "Kamera özellikleri taranıyor..."
                        },
                        fontSize = 12.sp,
                        color = Color(0xFF94A3B8)
                    )

                    if (uiState.clientConnected) {
                        OutlinedButton(
                            onClick = onDisconnectClient,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Icon(Icons.Default.LinkOff, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("PC Bağlantısını Kes (${uiState.clientAddress})")
                        }
                    }
                }
            }

            // Primary Wi-Fi Action: Scan QR Code on PC
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                shape = RoundedCornerShape(16.dp)
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Icon(Icons.Default.QrCodeScanner, contentDescription = null, tint = Color(0xFF38BDF8))
                            Text("Wi-Fi ile Hızlı Bağlan", fontWeight = FontWeight.SemiBold)
                        }
                        IconButton(onClick = onRefreshIp) {
                            Icon(Icons.Default.Refresh, contentDescription = "IP Yenile", tint = Color(0xFF94A3B8))
                        }
                    }

                    Text(
                        text = "Bilgisayarınızdaki PhoneCam uygulamasında görünen QR kodu okutarak tek seferde bağlanabilirsiniz.",
                        fontSize = 12.sp,
                        color = Color(0xFF94A3B8)
                    )

                    Button(
                        onClick = onOpenQrScanner,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(12.dp)
                    ) {
                        Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(8.dp))
                        Text("PC'deki QR Kodu Okut", fontWeight = FontWeight.Bold, fontSize = 15.sp)
                    }

                    HorizontalDivider(color = Color(0xFF243047))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column {
                            Text("Manuel IP (Alternatif)", fontSize = 11.sp, color = Color(0xFF94A3B8))
                            Text(
                                text = "${uiState.wifiIp}:${uiState.port}",
                                fontSize = 16.sp,
                                fontWeight = FontWeight.Bold,
                                fontFamily = FontFamily.Monospace,
                                color = Color(0xFF38BDF8)
                            )
                        }
                        Text(
                            text = "mDNS Aktif",
                            fontSize = 11.sp,
                            color = Color(0xFF34D399)
                        )
                    }

                    // Optional PIN security toggle
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Column {
                            Text("Manuel Wi-Fi PIN Koruması", fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text(
                                if (uiState.pinEnabled) "PIN: ${uiState.pinCode}" else "Aynı ağda doğrudan bağlantı",
                                fontSize = 12.sp,
                                color = if (uiState.pinEnabled) Color(0xFFFBBF24) else Color(0xFF94A3B8),
                                fontFamily = if (uiState.pinEnabled) FontFamily.Monospace else FontFamily.Default
                            )
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (uiState.pinEnabled) {
                                IconButton(onClick = onRegeneratePin) {
                                    Icon(Icons.Default.Refresh, contentDescription = "Yeni PIN")
                                }
                            }
                            Switch(checked = uiState.pinEnabled, onCheckedChange = onTogglePin)
                        }
                    }
                }
            }

            // USB Cable Card
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface),
                shape = RoundedCornerShape(16.dp)
            ) {
                Row(
                    modifier = Modifier.padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Icon(Icons.Default.Usb, contentDescription = null, tint = Color(0xFF34D399), modifier = Modifier.size(28.dp))
                    Column {
                        Text("USB Kablo Modu (En Düşük Gecikme)", fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                        Text(
                            "Telefonu USB ile PC'ye bağlayın (USB Hata Ayıklama açık). PhoneCam PC uygulaması cihazı otomatik algılar ve 4K60 için en yüksek hızı sağlar.",
                            fontSize = 12.sp,
                            color = Color(0xFF94A3B8)
                        )
                    }
                }
            }

            uiState.connectingQrTarget?.let { target ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF0C4A6E)),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp,
                            color = Color(0xFF38BDF8)
                        )
                        Text(
                            text = "PC'ye bağlanılıyor ($target)...",
                            color = Color(0xFFE0F2FE),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            }

            uiState.lastError?.let { err ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color(0xFF3B1219)),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Text(
                        text = err,
                        color = Color(0xFFFCA5A5),
                        fontSize = 12.sp,
                        modifier = Modifier.padding(12.dp)
                    )
                }
            }

            // Bottom Actions
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                OutlinedButton(
                    onClick = onDimScreen,
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Icon(Icons.Default.DarkMode, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Ekranı Karart")
                }
                Button(
                    onClick = onStopService,
                    colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                    modifier = Modifier.weight(1f),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Icon(Icons.Default.PowerSettingsNew, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Servisi Kapat")
                }
            }
        }
    }
}

@Composable
private fun StatusBadge(uiState: ServiceUiState) {
    val (bg, dot, label) = when {
        uiState.streaming && uiState.settings.videoEnabled -> Triple(Color(0xFF064E3B), Color(0xFF34D399), "CANLI")
        uiState.streaming -> Triple(Color(0xFF422006), Color(0xFFFBBF24), "SADECE SES")
        uiState.clientConnected -> Triple(Color(0xFF0C4A6E), Color(0xFF38BDF8), "BAĞLI")
        else -> Triple(Color(0xFF1E293B), Color(0xFF94A3B8), "BEKLİYOR")
    }
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(bg)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dot)
        )
        Text(label, fontSize = 12.sp, fontWeight = FontWeight.Bold, color = Color.White)
    }
}

@Composable
private fun MetricTile(title: String, value: String) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Text(title, fontSize = 11.sp, color = Color(0xFF94A3B8), textAlign = TextAlign.Center)
        Text(value, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, color = Color.White, textAlign = TextAlign.Center)
    }
}
