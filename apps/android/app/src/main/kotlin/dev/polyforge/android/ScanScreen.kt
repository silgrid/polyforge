package dev.polyforge.android

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.ui.platform.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import com.journeyapps.barcodescanner.BarcodeCallback
import com.journeyapps.barcodescanner.BarcodeView
import com.journeyapps.barcodescanner.CameraPreview
import com.journeyapps.barcodescanner.DefaultDecoderFactory

private enum class CameraState { ASK, GRANTED, DENIED, DENIED_FOREVER, NO_CAMERA, FAILED }

/**
 * 「扫码添加」(plan §2.2, A10): asks for the camera only here; a denied permission leaves 「从图片识别」 and
 * 「手动填写」; a phone without a camera (or a camera that fails to open) says so. ZXing's bare BarcodeView (QR only)
 * under the shell's own viewfinder frame.
 */
@Composable
fun ScanScreen(m: UiModel, a: Actions) {
    val ctx = LocalContext.current
    val activity = ctx as Activity
    val p = LocalPf.current
    val hasCamera = ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    fun granted() = ContextCompat.checkSelfPermission(ctx, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    var state by remember { mutableStateOf(if (granted()) CameraState.GRANTED else CameraState.ASK) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        state = when {
            ok -> CameraState.GRANTED
            activity.shouldShowRequestPermissionRationale(Manifest.permission.CAMERA) -> CameraState.DENIED
            else -> CameraState.DENIED_FOREVER
        }
    }
    LaunchedEffect(Unit) { if (state == CameraState.ASK && !m.previewViewfinder && m.previewCamera == null) ask.launch(Manifest.permission.CAMERA) }
    val shown = when {
        m.previewCamera == "denied" -> CameraState.DENIED
        m.previewCamera == "denied-forever" -> CameraState.DENIED_FOREVER
        m.previewCamera == "nocamera" -> CameraState.NO_CAMERA
        m.previewCamera == "failed" -> CameraState.FAILED
        m.previewViewfinder -> CameraState.GRANTED
        state == CameraState.GRANTED && !hasCamera -> CameraState.NO_CAMERA
        else -> state
    }

    Column(Modifier.fillMaxSize().background(p.canvas)) {
        PfTopBar("扫码添加", onBack = a::hosts)
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (shown) {
                CameraState.GRANTED -> Box(Modifier.fillMaxSize().background(Color(0xFF111113))) {
                    if (!m.previewViewfinder) Scanner(onText = a::scanned, onError = { state = CameraState.FAILED })
                    Viewfinder()
                }
                CameraState.ASK -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { Busy("正在请求相机权限…") }
                CameraState.DENIED, CameraState.DENIED_FOREVER -> NoCamera("没有相机权限", "允许使用相机后就能扫码；也可以用下方的「从图片识别」或「手动填写」。") {
                    if (shown == CameraState.DENIED) PfPrimary("允许使用相机", { ask.launch(Manifest.permission.CAMERA) }, Modifier.fillMaxWidth(), Symbols.PhotoCamera)
                    else PfPrimary("去系统设置开启相机权限", {
                        ctx.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", ctx.packageName, null)))
                    }, Modifier.fillMaxWidth(), Symbols.OpenInNew)
                }
                CameraState.NO_CAMERA -> NoCamera("没有可用的相机", "这台设备没有可用的相机。请用下方的「从图片识别」或「手动填写」。")
                CameraState.FAILED -> NoCamera("相机打不开", "相机可能正被其他应用占用。请稍后再试，或用「从图片识别」「手动填写」。")
            }
        }
        Column(Modifier.fillMaxWidth().background(p.canvas).padding(PfSpace.page), verticalArrangement = Arrangement.spacedBy(PfSpace.block)) {
            m.scanHostUrl?.let { Notice("$HOST_URL_HINT。\n$it", Tone.Amber, Symbols.Info, desc = "scan-error") }
            m.scanError?.let { Notice(it, Tone.Red, Symbols.Error, desc = "scan-error") }
            if (m.scanError == null && m.scanHostUrl == null) Text("扫描主机页「设置 → 对外访问 → 手机 → 添加手机」显示的二维码。只扫你自己主机的码。",
                style = MaterialTheme.typography.bodyMedium, color = p.muted)
            Row(horizontalArrangement = Arrangement.spacedBy(PfSpace.block)) {
                PfSecondary("从图片识别", a::pickImage, Modifier.weight(1f), Symbols.Image)
                PfSecondary("手动填写", a::manual, Modifier.weight(1f), Symbols.Keyboard)
            }
        }
    }
}

@Composable
private fun NoCamera(title: String, body: String, actions: @Composable () -> Unit = {}) {
    Box(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), contentAlignment = Alignment.Center) {
        CenterState(Symbols.NoPhotography, title, body, Tone.Neutral, modifier = Modifier.padding(vertical = 24.dp)) { actions() }
    }
}

/** A square window (68 % of the shorter side) with rounded corner brackets, the rest dimmed, guidance under it. */
@Composable
private fun Viewfinder() {
    val accent = LocalPf.current.let { if (it.dark) it.blue else Color(0xFF8DB0F0) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val side = minOf(maxWidth, maxHeight) * 0.68f
        val density = LocalDensity.current
        Canvas(Modifier.fillMaxSize().semantics { contentDescription = "viewfinder" }) {
            val s = with(density) { side.toPx() }
            val left = (size.width - s) / 2
            val top = (size.height - s) / 2 - size.height * 0.06f
            val r = 18.dp.toPx()
            val hole = Path().apply { addRoundRect(androidx.compose.ui.geometry.RoundRect(left, top, left + s, top + s, CornerRadius(r))) }
            clipPath(hole, ClipOp.Difference) { drawRect(Color.Black.copy(alpha = 0.55f)) }
            val len = s * 0.16f
            val w = 4.dp.toPx()
            val st = Stroke(width = w, cap = StrokeCap.Round)
            fun corner(x: Float, y: Float, dx: Float, dy: Float) {
                val path = Path().apply {
                    moveTo(x, y + dy * len); lineTo(x, y + dy * r)
                    quadraticTo(x, y, x + dx * r, y); lineTo(x + dx * len, y)
                }
                drawPath(path, Color.White, style = st)
            }
            corner(left, top, 1f, 1f); corner(left + s, top, -1f, 1f); corner(left, top + s, 1f, -1f); corner(left + s, top + s, -1f, -1f)
            drawLine(accent.copy(alpha = 0.85f), Offset(left + s * 0.12f, top + s / 2), Offset(left + s * 0.88f, top + s / 2), strokeWidth = 2.dp.toPx(), cap = StrokeCap.Round)
            drawRoundRect(Color.White.copy(alpha = 0.18f), Offset(left, top), Size(s, s), CornerRadius(r), style = Stroke(1.dp.toPx()))
        }
        Text("将二维码放入框内", style = MaterialTheme.typography.titleSmall, color = Color.White, textAlign = TextAlign.Center,
            modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = (maxHeight - side) / 2 - 36.dp).fillMaxWidth())
    }
}

@Composable
private fun Scanner(onText: (String) -> Unit, onError: () -> Unit) {
    val ctx = LocalContext.current
    val owner = LocalLifecycleOwner.current
    val view = remember { BarcodeView(ctx).apply { decoderFactory = DefaultDecoderFactory(listOf(BarcodeFormat.QR_CODE)) } }
    DisposableEffect(owner) {
        var last: String? = null
        val callback = BarcodeCallback { result ->
            val text = result.text ?: return@BarcodeCallback
            // Decoding goes on after a code that pairs nothing; the same code held in view counts once.
            if (text == last) return@BarcodeCallback
            last = text
            onText(text)
        }
        view.addStateListener(object : CameraPreview.StateListener {
            override fun previewSized() {}
            override fun previewStarted() {}
            override fun previewStopped() {}
            override fun cameraError(error: Exception?) { onError() }
            override fun cameraClosed() {}
        })
        view.decodeContinuous(callback)
        val obs = LifecycleEventObserver { _, e ->
            when (e) { Lifecycle.Event.ON_RESUME -> view.resume(); Lifecycle.Event.ON_PAUSE -> view.pause(); else -> Unit }
        }
        owner.lifecycle.addObserver(obs)
        if (owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) view.resume()
        onDispose { owner.lifecycle.removeObserver(obs); view.pause() }
    }
    AndroidView(factory = { view }, modifier = Modifier.fillMaxSize())
}
