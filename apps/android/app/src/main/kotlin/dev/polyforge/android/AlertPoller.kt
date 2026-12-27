package dev.polyforge.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Reads every paired host's open alert records once a minute while the app runs — in the foreground, or in the
 * background while 「后台保持连接」 keeps the process — and turns them into notifications (AlertWatch decides). The app
 * has no push service: a phone whose process is gone hears nothing until it runs again. A host that cannot be reached
 * or read changes nothing in the shade.
 */
class AlertPoller(
    private val hosts: () -> List<Host>,
    /** DeviceAuth.cookie */
    private val cookie: suspend (hostId: String, fresh: Boolean) -> String?,
    private val read: (host: Host, cookie: String) -> HostApi.Result<List<AlertWatch.Cell>>,
    private val shade: Shade,
    private val muted: () -> Boolean,
    private val log: (String) -> Unit = {},
) {
    /** The notification shade as the poller needs it. */
    interface Shade {
        /** The keys of the alert notifications it shows. */
        fun shown(): Set<String>
        fun post(item: AlertWatch.Item)
        /** The alert `key` is over: its notification goes, a quiet 「已恢复」 one takes its place. */
        fun recover(key: String)
    }

    /** One read of every host; none while muted with nothing in the shade: there is nothing to post or take away. */
    suspend fun look() {
        if (muted() && shade.shown().isEmpty()) return
        for (host in hosts().filter { !it.revoked }) {
            val cells = readHost(host) ?: continue
            val plan = AlertWatch.plan(host.id, host.name, cells, shade.shown(), muted())
            plan.post.forEach(shade::post)
            plan.recovered.forEach(shade::recover)
            if (plan.post.isNotEmpty() || plan.recovered.isNotEmpty()) log("alerts ${host.id}: ${plan.post.size} new, ${plan.recovered.size} recovered")
        }
    }

    private suspend fun readHost(host: Host): List<AlertWatch.Cell>? {
        var c = cookie(host.id, false) ?: return null
        var r = read(host, c)
        if (r is HostApi.Result.Err && r.failure is HostApi.Failure.LoggedOut) {
            c = cookie(host.id, true) ?: return null
            r = read(host, c)
        }
        return when (r) {
            is HostApi.Result.Ok -> r.value
            is HostApi.Result.Err -> { log("alerts ${host.id}: ${r.failure.javaClass.simpleName}"); null }
        }
    }

    /** Looks every EVERY_MS while `active` (the first look FIRST_MS after the start), until the scope ends. */
    fun start(scope: CoroutineScope, active: () -> Boolean): Job = scope.launch {
        delay(FIRST_MS)
        while (true) {
            if (active()) try { look() } catch (e: Exception) { log("alerts: look failed (${e.javaClass.simpleName})") }
            delay(EVERY_MS)
        }
    }

    companion object {
        const val EVERY_MS = 60_000L
        const val FIRST_MS = 5_000L
    }
}

/** The shade on the phone: channel 「告警」 (heads-up) for an alert, channel 「告警已恢复」 (quiet) for its end. */
class NotificationShade(private val ctx: Context) : AlertPoller.Shade {
    private val nm = ctx.getSystemService(NotificationManager::class.java)

    init {
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "告警", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "主机失联、模型限流等告警。可在 App 设置里静音。"
        })
        nm.createNotificationChannel(NotificationChannel(CHANNEL_BACK, "告警已恢复", NotificationManager.IMPORTANCE_LOW).apply {
            description = "告警解除时的提示，不响铃。"
            setShowBadge(false)
        })
    }

    override fun shown(): Set<String> =
        nm.activeNotifications.mapNotNull { it.tag }.filter { it.startsWith(AlertWatch.KEY_PREFIX) }.toSet()

    override fun post(item: AlertWatch.Item) {
        nm.notify(item.key, ID, NotificationCompat.Builder(ctx, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_polyforge)
            .setContentTitle(item.title)
            .setContentText(item.text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(item.text))
            .setCategory(NotificationCompat.CATEGORY_ERROR)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setOnlyAlertOnce(true)
            .setContentIntent(open())
            .build())
    }

    override fun recover(key: String) {
        val title = nm.activeNotifications.firstOrNull { it.tag == key }?.notification?.extras?.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        nm.cancel(key, ID)
        nm.notify("back:$key", ID, NotificationCompat.Builder(ctx, CHANNEL_BACK)
            .setSmallIcon(R.drawable.ic_stat_polyforge)
            .setContentTitle("已恢复" + (title?.let { " · $it" } ?: ""))
            .setContentText("这条告警已解除。")
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setAutoCancel(true)
            .setTimeoutAfter(BACK_TIMEOUT_MS)
            .setContentIntent(open())
            .build())
    }

    private fun open() = PendingIntent.getActivity(ctx, 2, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    companion object {
        const val CHANNEL = "alerts"
        const val CHANNEL_BACK = "alerts-back"
        const val ID = 31
        const val BACK_TIMEOUT_MS = 3600_000L
        const val TAG = "PF-SHELL"
    }
}

/** Android's log line for the poller (no secret: host ids, counts, failure classes). */
internal fun alertLog(line: String) { Log.i(NotificationShade.TAG, line) }
