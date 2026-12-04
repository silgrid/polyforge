package dev.polyforge.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * 「后台保持连接」 (owner 2026-12-03, AND4; default off): while the setting is on and the embedded node is in use, a
 * foreground service with a persistent notification keeps the process (and so the node and the page's connections)
 * running in the background; TsLifecycle then never closes the node. Type specialUse (Android 14+ needs a type; none of
 * the fixed types fits a userspace Tailscale node without VpnService, and specialUse has no daily time limit unlike
 * dataSync). Started only from the foreground (sync() from the Activity / settings), stopped by the setting, by the
 * notification's 「停止」 or when the node stops (mode change, control server change).
 */
class KeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            Log.i(TAG, "keep-alive: stopped from the notification")
            (application as PolyforgeApp).settings.keepAlive = false
            stop(); onChanged()
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(this),
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
            running = true
            Log.i(TAG, "keep-alive: foreground service running")
        } catch (e: Exception) {
            Log.i(TAG, "keep-alive: startForeground refused (${e.javaClass.simpleName})")
            running = false
            stopSelf()
        }
        onChanged()
        return START_NOT_STICKY
    }

    private fun stop() {
        running = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        onChanged()
        super.onDestroy()
    }

    companion object {
        const val TAG = "PF-SHELL"
        const val CHANNEL = "keep-alive"
        const val NOTIFICATION_ID = 17
        const val ACTION_STOP = "dev.polyforge.android.KEEP_ALIVE_STOP"
        @Volatile var running = false; private set
        /** Main thread: the service started or stopped (settings screen, TsLifecycle). */
        @Volatile var onChanged: () -> Unit = {}

        /** Starts or stops the service to match the setting and the node; call from the foreground only. */
        fun sync(ctx: Context, wanted: Boolean) {
            val i = Intent(ctx, KeepAliveService::class.java)
            if (wanted && !running) {
                try { ctx.startForegroundService(i) } catch (e: Exception) { Log.i(TAG, "keep-alive: start refused (${e.javaClass.simpleName})") }
            } else if (!wanted && running) {
                ctx.stopService(i)
                running = false
                onChanged()
            }
        }

        fun notification(ctx: Context): Notification {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, "后台保持连接", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "开启「后台保持连接」时常驻，表示内置 Tailscale 在后台运行。"
                    setShowBadge(false)
                })
            }
            val open = PendingIntent.getActivity(ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val stop = PendingIntent.getService(ctx, 1, Intent(ctx, KeepAliveService::class.java).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            return NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_polyforge)
                .setContentTitle("Polyforge 正在后台保持连接")
                .setContentText("内置 Tailscale 继续运行，回到 App 时页面不用重新连接。")
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(open)
                .addAction(0, "停止", stop)
                .build()
        }
    }
}
