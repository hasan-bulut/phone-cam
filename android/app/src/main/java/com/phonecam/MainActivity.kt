package com.phonecam

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.provider.Settings
import android.view.WindowManager
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.phonecam.service.PhoneCamService
import com.phonecam.service.ServiceUiState
import com.phonecam.ui.QrScannerOverlay
import kotlinx.coroutines.flow.MutableStateFlow
import java.util.Locale

private val BgDeep = Color(0xFF090D16)
private val SurfaceCard = Color(0xFF111827)
private val SurfaceSub = Color(0xFF0B111E)
private val CardBorder = Color(0xFF1F2B40)
private val AccentBlue = Color(0xFF38BDF8)
private val AccentGreen = Color(0xFF34D399)
private val AccentAmber = Color(0xFFFBBF24)
private val AccentRed = Color(0xFFEF4444)
private val TextPrimary = Color(0xFFF8FAFC)
private val TextMuted = Color(0xFF94A3B8)

class MainActivity : ComponentActivity() {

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
            serviceFlow.value = svc
            isBound = true
            svc.ensureServerStarted()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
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
            var showQrScanner by remember { mutableStateOf(false) }

            LaunchedEffect(uiState.screenDim) {
                val lp = window.attributes
                lp.screenBrightness = if (uiState.screenDim) 0.01f else WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
                window.attributes = lp
            }

            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = AccentBlue,
                    background = BgDeep,
                    surface = SurfaceCard,
                    surfaceVariant = Color(0xFF182133),
                    onBackground = TextPrimary,
                    onSurface = TextPrimary
                )
            ) {
                when {
                    showQrScanner -> {
                        BackHandler { showQrScanner = false }
                        QrScannerOverlay(
                            onScanned = { qr ->
                                showQrScanner = false
                                svc?.connectByQr(qr)
                            },
                            onCancel = { showQrScanner = false }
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
                            onOpenAppSettings = {
                                startActivity(
                                    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                        data = Uri.fromParts("package", packageName, null)
                                    }
                                )
                            },
                            onStartServer = {
                                startAndBindService()
                                svc?.ensureServerStarted()
                            },
                            onScanQr = {
                                if (svc != null) {
                                    svc.prepareForQrScanner { showQrScanner = true }
                                } else {
                                    showQrScanner = true
                                }
                            },
                            onDisconnectClient = { svc?.disconnectClient() },
                            onRefreshIp = { svc?.refreshNetworkInfo() },
                            onTogglePin = { svc?.setPinEnabled(it) },
                            onRegeneratePin = { svc?.regeneratePin() },
                            onDimScreen = { svc?.setScreenDim(true) },
                            onStopService = {
                                if (isBound) {
                                    try {
                                        unbindService(connection)
                                    } catch (_: Exception) {
                                    }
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
        val hasCam = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (hasCam) {
            permissionsGranted.value = true
            startAndBindService()
        }
        val missing = requiredPermissions().filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isNotEmpty()) {
            permissionLauncher.launch(missing.toTypedArray())
        }
    }

    override fun onResume() {
        super.onResume()
        val hasCam = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (hasCam && !permissionsGranted.value) {
            permissionsGranted.value = true
            startAndBindService()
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
        if (!isBound) {
            bindService(intent, connection, Context.BIND_AUTO_CREATE)
        }
    }

    override fun onDestroy() {
        if (isBound) {
            try {
                unbindService(connection)
            } catch (_: Exception) {
            }
            isBound = false
        }
        super.onDestroy()
    }
}

private fun formatFriendlyResolution(width: Int, height: Int): String {
    return when {
        width >= 7680 -> "8K UHD"
        width >= 5760 -> "6K UHD"
        width >= 5120 -> "5K UHD"
        width == 4096 -> "4K DCI"
        width >= 3840 -> "4K UHD"
        width >= 2560 -> "2K QHD"
        width >= 1920 -> "1080p FHD"
        width >= 1280 -> "720p HD"
        else -> "${height}p"
    }
}

@Composable
private fun BlackoutOverlay(
    uiState: ServiceUiState,
    onWake: () -> Unit
) {
    BackHandler {
        onWake()
    }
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
                        "● ${formatFriendlyResolution(uiState.settings.width, uiState.settings.height)} · ${uiState.actualFps.toInt()} FPS"
                    uiState.streaming && uiState.settings.audioEnabled ->
                        stringResource(R.string.blackout_audio_live)
                    else -> stringResource(R.string.blackout_ready)
                },
                color = Color(0xFF334155),
                fontSize = 13.sp,
                maxLines = 1,
                softWrap = false
            )
            Spacer(Modifier.height(8.dp))
            Text(
                text = stringResource(R.string.blackout_tap_to_wake),
                color = Color(0xFF1E293B),
                fontSize = 12.sp,
                maxLines = 1,
                softWrap = false
            )
        }
    }
}

@Composable
private fun PhoneCamScreen(
    hasPermission: Boolean,
    uiState: ServiceUiState,
    onRequestPermission: () -> Unit,
    onOpenAppSettings: () -> Unit,
    onStartServer: () -> Unit,
    onScanQr: () -> Unit,
    onDisconnectClient: () -> Unit,
    onRefreshIp: () -> Unit,
    onTogglePin: (Boolean) -> Unit,
    onRegeneratePin: () -> Unit,
    onDimScreen: () -> Unit,
    onStopService: () -> Unit
) {
    val context = LocalContext.current
    val scroll = rememberScrollState()

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = BgDeep
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .verticalScroll(scroll)
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            // Header
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Surface(
                    color = AccentBlue.copy(alpha = 0.14f),
                    shape = RoundedCornerShape(12.dp),
                    border = BorderStroke(1.dp, AccentBlue.copy(alpha = 0.3f)),
                    modifier = Modifier.size(40.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            Icons.Default.Videocam,
                            contentDescription = null,
                            tint = AccentBlue,
                            modifier = Modifier.size(22.dp)
                        )
                    }
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = stringResource(R.string.app_name),
                        fontSize = 21.sp,
                        fontWeight = FontWeight.Bold,
                        color = TextPrimary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = uiState.capabilities?.device?.displayName ?: stringResource(R.string.subtitle_default),
                        fontSize = 12.sp,
                        color = TextMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                StatusBadge(uiState)
            }

            if (!hasPermission) {
                SectionCard {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = stringResource(R.string.perm_title),
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 15.sp,
                            color = TextPrimary
                        )
                        Text(
                            text = stringResource(R.string.perm_body),
                            color = TextMuted,
                            fontSize = 13.sp,
                            lineHeight = 18.sp
                        )
                        Button(
                            onClick = onRequestPermission,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                            shape = RoundedCornerShape(12.dp)
                        ) {
                            Text(
                                text = stringResource(R.string.perm_grant_btn),
                                maxLines = 1,
                                softWrap = false,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                        OutlinedButton(
                            onClick = onOpenAppSettings,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(42.dp),
                            shape = RoundedCornerShape(12.dp),
                            border = BorderStroke(1.dp, CardBorder)
                        ) {
                            Text(
                                text = stringResource(R.string.perm_settings_btn),
                                maxLines = 1,
                                softWrap = false,
                                fontSize = 12.5.sp
                            )
                        }
                    }
                }
                return@Column
            }

            // Telemetry & Active Connection Card (2x2 clean grid — never overflows!)
            SectionCard {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        MetricCard(
                            modifier = Modifier.weight(1f),
                            label = stringResource(R.string.metric_resolution),
                            value = if (!uiState.settings.videoEnabled) stringResource(R.string.metric_off)
                            else "${uiState.settings.width}×${uiState.settings.height}",
                            accent = if (uiState.settings.videoEnabled) AccentBlue else TextMuted
                        )
                        MetricCard(
                            modifier = Modifier.weight(1f),
                            label = stringResource(R.string.metric_fps),
                            value = if (!uiState.settings.videoEnabled) stringResource(R.string.metric_audio_only)
                            else if (uiState.streaming && uiState.actualFps > 0f)
                                String.format(Locale.US, "%.1f / %d FPS", uiState.actualFps, uiState.settings.fps)
                            else "${uiState.settings.fps} FPS",
                            accent = TextPrimary
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        MetricCard(
                            modifier = Modifier.weight(1f),
                            label = stringResource(R.string.metric_bitrate),
                            value = if (!uiState.settings.videoEnabled) "48 kHz PCM"
                            else if (uiState.streaming && uiState.bitrateMbps > 0f)
                                String.format(Locale.US, "%.1f Mbps", uiState.bitrateMbps)
                            else "${uiState.settings.bitrateMbps.toInt()} Mbps",
                            accent = TextPrimary
                        )
                        MetricCard(
                            modifier = Modifier.weight(1f),
                            label = stringResource(R.string.metric_battery_temp),
                            value = String.format(Locale.US, "%d%% · %.1f°C", uiState.batteryPercent, uiState.batteryTempC),
                            accent = if (uiState.batteryTempC >= 43f) AccentRed
                            else if (uiState.batteryTempC >= 39f) AccentAmber
                            else AccentGreen
                        )
                    }

                    val caps = uiState.capabilities
                    if (caps != null) {
                        val maxProf = caps.cameras.flatMap { it.videoProfiles }
                            .maxByOrNull { it.width.toLong() * it.height.toLong() }
                        val maxFpsAll = caps.cameras.flatMap { it.videoProfiles }.flatMap { it.fpsList }.maxOrNull() ?: 30
                        val maxResLabel = if (maxProf != null) formatFriendlyResolution(maxProf.width, maxProf.height) else "-"
                        Surface(
                            color = SurfaceSub,
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, CardBorder)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(
                                    text = stringResource(R.string.summary_lenses, caps.cameras.size, maxResLabel, maxFpsAll),
                                    fontSize = 11.sp,
                                    color = TextMuted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f)
                                )
                                Text(
                                    text = "${uiState.settings.codec.uppercase(Locale.US)} · A${caps.device.androidVersion}",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    fontFamily = FontFamily.Monospace,
                                    color = AccentBlue,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }

                    if (uiState.clientConnected) {
                        HorizontalDivider(color = CardBorder)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    Text(
                                        text = stringResource(R.string.connected_pc_label),
                                        fontSize = 11.sp,
                                        color = TextMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (uiState.connectionEncrypted) {
                                        TlsChip("TLS")
                                    }
                                }
                                Text(
                                    text = uiState.clientAddress,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = AccentGreen,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            OutlinedButton(
                                onClick = onDisconnectClient,
                                shape = RoundedCornerShape(10.dp),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
                                border = BorderStroke(1.dp, AccentRed.copy(alpha = 0.45f)),
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = Color(0xFFFCA5A5)),
                                modifier = Modifier.height(36.dp)
                            ) {
                                Icon(
                                    Icons.Default.LinkOff,
                                    contentDescription = null,
                                    modifier = Modifier.size(15.dp)
                                )
                                Spacer(Modifier.width(5.dp))
                                Text(
                                    text = stringResource(R.string.disconnect_btn),
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }
                }
            }

            // Wi-Fi Connection Card
            SectionCard {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        IconBadge(icon = Icons.Default.Wifi, tint = AccentBlue)
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Text(
                                    text = stringResource(R.string.wifi_title),
                                    fontWeight = FontWeight.SemiBold,
                                    fontSize = 15.sp,
                                    color = TextPrimary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                                if (uiState.tlsFingerprint.isNotEmpty()) {
                                    TlsChip("TLS · ${uiState.tlsFingerprint.take(8)}")
                                }
                            }
                            Text(
                                text = stringResource(R.string.wifi_subtitle),
                                fontSize = 11.5.sp,
                                color = TextMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        IconButton(
                            onClick = onRefreshIp,
                            modifier = Modifier.size(36.dp)
                        ) {
                            Icon(
                                Icons.Default.Refresh,
                                contentDescription = stringResource(R.string.refresh_cd),
                                tint = TextMuted,
                                modifier = Modifier.size(20.dp)
                            )
                        }
                    }

                    val endpoint = if (uiState.wifiIp == "0.0.0.0") {
                        stringResource(R.string.wifi_not_connected)
                    } else {
                        "${uiState.wifiIp}:${uiState.port}"
                    }
                    Surface(
                        color = SurfaceSub,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, CardBorder)
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = "IP : Port",
                                    fontSize = 11.sp,
                                    color = TextMuted,
                                    maxLines = 1
                                )
                                Text(
                                    text = endpoint,
                                    fontSize = 15.sp,
                                    fontWeight = FontWeight.Bold,
                                    fontFamily = FontFamily.Monospace,
                                    color = if (uiState.wifiIp == "0.0.0.0") Color(0xFF64748B) else AccentBlue,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis
                                )
                            }
                            if (uiState.wifiIp != "0.0.0.0") {
                                IconButton(
                                    onClick = {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                        cm.setPrimaryClip(ClipData.newPlainText("PhoneCam IP", endpoint))
                                        Toast.makeText(
                                            context,
                                            context.getString(R.string.wifi_ip_copied),
                                            Toast.LENGTH_SHORT
                                        ).show()
                                    },
                                    modifier = Modifier.size(34.dp)
                                ) {
                                    Icon(
                                        Icons.Default.ContentCopy,
                                        contentDescription = stringResource(R.string.copy_cd),
                                        tint = TextMuted,
                                        modifier = Modifier.size(17.dp)
                                    )
                                }
                            }
                        }
                    }

                    // Reverse QR Pairing CTA
                    Button(
                        onClick = onScanQr,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = AccentBlue.copy(alpha = 0.18f),
                            contentColor = AccentBlue
                        ),
                        border = BorderStroke(1.dp, AccentBlue.copy(alpha = 0.45f)),
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                    ) {
                        Icon(
                            Icons.Default.QrCodeScanner,
                            contentDescription = null,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = stringResource(R.string.scan_qr_btn),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            softWrap = false
                        )
                    }

                    HorizontalDivider(color = CardBorder)

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = stringResource(R.string.pin_title),
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.Medium,
                                color = TextPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                text = if (uiState.pinEnabled) uiState.pinCode else stringResource(R.string.pin_disabled),
                                fontSize = 12.sp,
                                fontWeight = if (uiState.pinEnabled) FontWeight.Bold else FontWeight.Normal,
                                color = if (uiState.pinEnabled) AccentAmber else TextMuted,
                                fontFamily = if (uiState.pinEnabled) FontFamily.Monospace else FontFamily.Default,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        if (uiState.pinEnabled) {
                            IconButton(
                                onClick = onRegeneratePin,
                                modifier = Modifier.size(36.dp)
                            ) {
                                Icon(
                                    Icons.Default.Refresh,
                                    contentDescription = stringResource(R.string.pin_new_cd),
                                    tint = AccentAmber,
                                    modifier = Modifier.size(19.dp)
                                )
                            }
                        }
                        Switch(checked = uiState.pinEnabled, onCheckedChange = onTogglePin)
                    }
                }
            }

            // USB Card
            SectionCard {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    IconBadge(icon = Icons.Default.Usb, tint = AccentGreen)
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp)
                    ) {
                        Text(
                            text = stringResource(R.string.usb_title),
                            fontWeight = FontWeight.SemiBold,
                            fontSize = 14.5.sp,
                            color = TextPrimary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                        Text(
                            text = stringResource(R.string.usb_hint),
                            fontSize = 12.sp,
                            color = TextMuted,
                            lineHeight = 16.5.sp
                        )
                    }
                }
            }

            uiState.lastError?.let { err ->
                Surface(
                    color = Color(0xFF3B1219),
                    shape = RoundedCornerShape(12.dp),
                    border = BorderStroke(1.dp, AccentRed.copy(alpha = 0.4f))
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            Icons.Default.ErrorOutline,
                            contentDescription = null,
                            tint = Color(0xFFFCA5A5),
                            modifier = Modifier.size(18.dp)
                        )
                        Text(
                            text = err,
                            color = Color(0xFFFCA5A5),
                            fontSize = 12.sp,
                            lineHeight = 16.sp,
                            modifier = Modifier.weight(1f)
                        )
                    }
                }
            }

            Spacer(Modifier.height(2.dp))

            // Bottom Actions (fixed height + single line labels — never distort or wrap!)
            if (!uiState.serverRunning) {
                Button(
                    onClick = onStartServer,
                    colors = ButtonDefaults.buttonColors(containerColor = AccentGreen, contentColor = BgDeep),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(46.dp),
                    shape = RoundedCornerShape(12.dp)
                ) {
                    Icon(
                        Icons.Default.PlayArrow,
                        contentDescription = null,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = stringResource(R.string.btn_start_service),
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        softWrap = false
                    )
                }
            } else {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    OutlinedButton(
                        onClick = onDimScreen,
                        modifier = Modifier
                            .weight(1f)
                            .height(46.dp),
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, CardBorder),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp)
                    ) {
                        Icon(
                            Icons.Default.DarkMode,
                            contentDescription = null,
                            modifier = Modifier.size(17.dp)
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = stringResource(R.string.btn_dim),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    Button(
                        onClick = onStopService,
                        colors = ButtonDefaults.buttonColors(containerColor = Color(0xFFDC2626)),
                        modifier = Modifier
                            .weight(1f)
                            .height(46.dp),
                        shape = RoundedCornerShape(12.dp),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 0.dp)
                    ) {
                        Icon(
                            Icons.Default.PowerSettingsNew,
                            contentDescription = null,
                            modifier = Modifier.size(17.dp)
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = stringResource(R.string.btn_stop),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun TlsChip(label: String) {
    Surface(
        color = AccentGreen.copy(alpha = 0.14f),
        shape = RoundedCornerShape(999.dp),
        border = BorderStroke(1.dp, AccentGreen.copy(alpha = 0.35f))
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp)
        ) {
            Icon(
                Icons.Default.Lock,
                contentDescription = null,
                tint = AccentGreen,
                modifier = Modifier.size(10.dp)
            )
            Text(
                text = label,
                fontSize = 9.5.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = FontFamily.Monospace,
                color = AccentGreen,
                maxLines = 1,
                softWrap = false
            )
        }
    }
}

@Composable
private fun SectionCard(content: @Composable () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth(),
        color = SurfaceCard,
        shape = RoundedCornerShape(16.dp),
        border = BorderStroke(1.dp, CardBorder)
    ) {
        Box(modifier = Modifier.padding(14.dp)) {
            content()
        }
    }
}

@Composable
private fun IconBadge(icon: ImageVector, tint: Color) {
    Surface(
        color = tint.copy(alpha = 0.14f),
        shape = RoundedCornerShape(10.dp),
        border = BorderStroke(1.dp, tint.copy(alpha = 0.28f)),
        modifier = Modifier.size(36.dp)
    ) {
        Box(contentAlignment = Alignment.Center) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(19.dp))
        }
    }
}

@Composable
private fun StatusBadge(uiState: ServiceUiState) {
    val (bg, dot, label) = when {
        !uiState.serverRunning -> Triple(Color(0xFF3B1219), AccentRed, stringResource(R.string.status_stopped))
        uiState.streaming && uiState.settings.videoEnabled -> Triple(Color(0xFF064E3B), AccentGreen, stringResource(R.string.status_live))
        uiState.streaming -> Triple(Color(0xFF422006), AccentAmber, stringResource(R.string.status_audio))
        uiState.clientConnected -> Triple(Color(0xFF0C4A6E), AccentBlue, stringResource(R.string.status_connected))
        else -> Triple(Color(0xFF1E293B), TextMuted, stringResource(R.string.status_ready))
    }
    Surface(
        color = bg,
        shape = RoundedCornerShape(999.dp),
        border = BorderStroke(1.dp, dot.copy(alpha = 0.35f))
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(dot)
            )
            Text(
                text = label,
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
                color = Color.White,
                maxLines = 1,
                softWrap = false
            )
        }
    }
}

@Composable
private fun MetricCard(
    modifier: Modifier = Modifier,
    label: String,
    value: String,
    accent: Color = TextPrimary
) {
    Surface(
        modifier = modifier,
        color = SurfaceSub,
        shape = RoundedCornerShape(11.dp),
        border = BorderStroke(1.dp, CardBorder)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 11.dp, vertical = 9.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            Text(
                text = label,
                fontSize = 10.5.sp,
                color = TextMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            Text(
                text = value,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                fontFamily = FontFamily.Monospace,
                color = accent,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}
