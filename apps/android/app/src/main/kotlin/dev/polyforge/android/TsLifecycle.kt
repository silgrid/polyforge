package dev.polyforge.android

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner

/**
 * Closes the embedded node `closeAfterMs()` after the app leaves the foreground and starts it again when the app comes back;
 * never while 「后台保持连接」's foreground service runs. Idle unless a node was started.
 */
object TsLifecycle {
    @Volatile var backgroundAt = 0L
    @Volatile var closedByBackground = false
    @Volatile var inForeground = false; private set
    /** The redroid build's E2E: seconds instead of the setting; 0 = use the setting. */
    @Volatile var closeAfterSec = 0
    /** null = never (keep-alive service running). Set by PolyforgeApp. */
    @Volatile var closeAfterMs: () -> Long? = { BackgroundPolicy.DEFAULT_MINUTES * 60_000L }
    /** null = no node was started. */
    @Volatile var restart: (() -> Unit)? = null
    /** Main thread; for the diagnostics ring buffer. */
    @Volatile var trace: (String) -> Unit = {}

    private val main = Handler(Looper.getMainLooper())
    private var scheduledMs = 0L
    private val closeLater = Runnable {
        closedByBackground = true
        TsNode.log("background ${scheduledMs / 1000}s: closing node")
        trace("background ${scheduledMs / 1000} s: node closed")
        TsNode.close()
    }

    /** The setting or the keep-alive service changed while in the background. */
    fun rearm() {
        if (inForeground) return
        main.removeCallbacks(closeLater)
        schedule()
    }

    private fun schedule() {
        if (!TsNode.started) return
        val ms = closeAfterMs() ?: run { trace("background: node kept (后台保持连接)"); return }
        val left = maxOf(0L, ms - (SystemClock.elapsedRealtime() - backgroundAt))
        scheduledMs = ms
        main.postDelayed(closeLater, left)
    }

    fun install() {
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStop(owner: LifecycleOwner) {
                inForeground = false
                backgroundAt = SystemClock.elapsedRealtime()
                trace("app to background")
                schedule()
            }

            override fun onStart(owner: LifecycleOwner) {
                inForeground = true
                main.removeCallbacks(closeLater)
                if (backgroundAt > 0) trace("app to foreground after ${(SystemClock.elapsedRealtime() - backgroundAt) / 1000} s")
                if (closedByBackground) {
                    closedByBackground = false
                    restart?.invoke()
                }
            }
        })
    }
}
