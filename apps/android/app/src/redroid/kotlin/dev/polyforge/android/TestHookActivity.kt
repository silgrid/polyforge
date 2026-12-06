package dev.polyforge.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Redroid E2E hooks (redroid build type only; declared exported="false" in src/redroid/AndroidManifest.xml, so only the
 * app itself or root can start it: the scripts use `adb shell su 0 am start -n dev.polyforge.android/.TestHookActivity`).
 * It queues the command for MainActivity and brings MainActivity up. Extras:
 *   pf.control <url>   private Headscale instead of Tailscale (EmbeddedTs.changeControl, clears the node state)
 *   pf.tsMode, pf.bgCloseSec, pf.keepAlive, pf.relogin, pf.preview, pf.theme, pf.tsLogin, pf.diag, pf.qrImage
 */
class TestHookActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val i = Intent(intent)
        ShellTestHooks.queue.add { a -> TestHooks.apply(a, i) }
        startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }
}

object TestHooks {
    fun apply(a: MainActivity, i: Intent) {
        val app = a.app
        i.getStringExtra("pf.control")?.let { if (it != app.settings.tsControl) EmbeddedTs.changeControl(it) }
        i.getStringExtra("pf.tsMode")?.let { k -> AppSettings.TsMode.entries.firstOrNull { it.key == k }?.let { a.setTsMode(it) } }
        if (i.hasExtra("pf.bgCloseSec")) { TsLifecycle.closeAfterSec = i.getIntExtra("pf.bgCloseSec", 0); TsLifecycle.rearm() }
        if (i.hasExtra("pf.keepAlive")) a.setKeepAlive(i.getBooleanExtra("pf.keepAlive", false))
        // open the shown host again with a fresh device login (the 503 remote-reconnecting retry on the native path)
        if (i.getBooleanExtra("pf.relogin", false)) a.m.webHost?.let { app.auth.forget(it.id); a.open(app.hosts.get(it.id) ?: it) }
        i.getStringExtra("pf.preview")?.let { a.previewing = true; Previews.apply(a.m, it); if (it == "licenses") a.licenses(); return }
        i.getStringExtra("pf.theme")?.let { a.m.themeSource = it }
        if (i.getBooleanExtra("pf.tsLogin", false)) a.tsLogin()
        if (i.getBooleanExtra("pf.diag", false)) {
            File(a.filesDir, "diag.json").writeText(a.diagnostics().toString(2))
            Log.i(MainActivity.TAG, "test diagnostics written")
        }
        // Redroid has no camera: a QR image the test put into the app's files goes through the same ZXing decoder as
        // 「从图片识别」; the confirm page still needs the tap.
        val name = i.getStringExtra("pf.qrImage") ?: return
        val f = File(a.filesDir, name).canonicalFile
        if (f.parentFile != a.filesDir.canonicalFile || !f.exists()) return
        a.lifecycleScope.launch {
            val text = withContext(Dispatchers.IO) { a.decodeQr(f.readBytes()) }
            f.delete()
            Log.i(MainActivity.TAG, "test QR image decoded: ${text != null}")
            if (text == null) { a.m.screen = Screen.Scan; a.m.scanError = "图片里没有找到二维码。" } else a.scanned(text)
        }
    }
}
