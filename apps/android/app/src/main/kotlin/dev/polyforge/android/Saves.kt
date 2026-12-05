package dev.polyforge.android

import android.Manifest
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.activity.ComponentActivity
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID
import java.util.concurrent.Executors

/**
 * The shell's half of saveFile and share (M-BRIDGE, dev.30; owner Q3): the page's transfers (Transfers, on one I/O
 * thread in the order they came) end in 「下载」 — MediaStore Downloads from Android 10 (no permission), the public
 * Download directory with the storage permission on Android 8–9 — or in the share sheet (a file under cache/shared/
 * through the FileProvider, or a text). A save shows 「已存到「下载」 · <name>」 with 「打开」 (Ui.saved); its result goes
 * back to the page, which shows a failure itself — only the DownloadListener's saves, which no page waits for, show
 * theirs in the shell (Ui.saveFailed). Messages arrive on the main thread; replies are posted back to it.
 */
class Saves(private val activity: ComponentActivity, private val ui: Ui) {
    interface Ui {
        /** A file is in 「下载」 as `name` (the system may have renamed it): the hint with 「打开」 (ACTION_VIEW of `uri`). */
        fun saved(name: String, uri: Uri, mime: String)
        /** A save no page waits for (the DownloadListener's) failed or could not start: say why. */
        fun saveFailed(message: String)
        /** Android 8–9: 「下载」 needs WRITE_EXTERNAL_STORAGE; ask for it (the page was told to try again). */
        fun askStoragePermission()
        /** The system share sheet with `intent` (ACTION_SEND, already wrapped in a chooser). */
        fun share(intent: Intent)
    }

    private class Saved(val uri: Uri, val name: String, val mime: String)
    private class Shared(val uri: Uri, val mime: String)

    private val io get() = IO
    private val main = Handler(Looper.getMainLooper())
    private val resolver get() = activity.contentResolver
    private val authority = activity.packageName + ".files"
    private val sharedDir = File(activity.cacheDir, "shared")
    /** Who waits for each transfer's result (I/O thread only, as Transfers). */
    private val replies = HashMap<Int, (JSONObject) -> Unit>()
    private val transfers = Transfers(::open)

    /** A transfer's header; `reply` gets its result once, on the main thread. */
    fun begin(m: Bridge.Message.Begin, reply: (JSONObject) -> Unit) = io.execute {
        transfers.begin(m)?.let(::settle)
        replies[m.id] = reply
    }

    fun bytes(data: ByteArray) = io.execute { transfers.bytes(data) }

    fun end(m: Bridge.Message.End) = io.execute { transfers.end(m)?.let(::settle) }

    /** A new document, or the WebView went away: the open transfer fails. */
    fun reset() = io.execute { transfers.reset()?.let(::settle) }

    /** The DownloadListener's data: URL, decoded natively (DataUrls): saved as a save no page waits for. */
    fun saveBytes(name: String, mime: String, bytes: ByteArray) = io.execute {
        val b = Bridge.Message.Begin(0, Bridge.Kind.SAVE, name, mime, fallback = true)
        settle(try {
            val sink = open(b)
            try { sink.write(bytes); Transfers.Outcome.Done(b, sink.finish(), bytes.size.toLong()) } catch (e: Exception) { sink.abandon(); throw e }
        } catch (e: Transfers.Refused) {
            Transfers.Outcome.Failed(b, "refused", e.message ?: Transfers.WRITE_FAILED)
        } catch (_: Exception) {
            Transfers.Outcome.Failed(b, "failed", Transfers.WRITE_FAILED)
        })
    }

    private fun settle(o: Transfers.Outcome) {
        val reply = replies.remove(o.begin.id)
        val ok = JSONObject().put("ok", true)
        main.post {
            when (o) {
                is Transfers.Outcome.Failed -> {
                    Log.i(TAG, "transfer ${o.begin.kind} failed: ${o.code}")
                    reply?.invoke(o.json())
                    if (o.begin.fallback) ui.saveFailed(o.message)
                }
                is Transfers.Outcome.Done -> {
                    Log.i(TAG, "transfer ${o.begin.kind} done, ${o.size} bytes")
                    when (val r = o.result) {
                        is Saved -> ui.saved(r.name, r.uri, r.mime)
                        is Shared -> ui.share(Intent.createChooser(Intent(Intent.ACTION_SEND).setType(r.mime)
                            .putExtra(Intent.EXTRA_STREAM, r.uri).also { it.clipData = ClipData.newRawUri("", r.uri) }
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), null))
                        is String -> ui.share(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain")
                            .putExtra(Intent.EXTRA_TEXT, r), null))
                    }
                    reply?.invoke(ok)
                }
            }
        }
    }

    // ---------------------------------------------------------------- sinks (I/O thread)

    private fun open(b: Bridge.Message.Begin): Transfers.Sink {
        val name = SaveNames.clean(b.name, b.mime)
        val mime = mimeOf(name)
        return when (b.kind) {
            Bridge.Kind.SHARE_TEXT -> TextSink()
            Bridge.Kind.SHARE_FILE -> {
                // A shared file stays while the target app may still read it; the next share removes those over an hour old.
                sharedDir.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 3_600_000 }?.forEach { it.deleteRecursively() }
                val file = File(File(sharedDir, UUID.randomUUID().toString()).apply { mkdirs() }, name)
                FileSink(file) { Shared(FileProvider.getUriForFile(activity, authority, file), mime) }
            }
            Bridge.Kind.SAVE -> if (Build.VERSION.SDK_INT >= 29) downloadSink(name, mime) else legacyDownloadSink(name, mime)
        }
    }

    /** By the name's extension: what MediaStore keeps without renaming, and what 「打开」 asks an app for. */
    private fun mimeOf(name: String): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    /** Android 10+: a pending MediaStore Downloads entry, written as the bytes come, published at the end. */
    @RequiresApi(29)
    private fun downloadSink(clean: String, mime: String): Transfers.Sink {
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val folder = Environment.DIRECTORY_DOWNLOADS + "/"
        val name = SaveNames.unique(clean) { candidate ->
            resolver.query(collection, arrayOf(MediaStore.Downloads._ID),
                "${MediaStore.Downloads.DISPLAY_NAME}=? AND ${MediaStore.Downloads.RELATIVE_PATH}=?", arrayOf(candidate, folder), null)
                ?.use { it.count > 0 } ?: false
        }
        val uri = resolver.insert(collection, ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, mime)
            put(MediaStore.Downloads.RELATIVE_PATH, folder)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }) ?: throw java.io.IOException("MediaStore insert")
        val out = try { resolver.openOutputStream(uri) ?: throw java.io.IOException("no stream") } catch (e: Exception) { resolver.delete(uri, null, null); throw e }
        return object : StreamSink(out) {
            override fun published(): Any {
                resolver.update(uri, ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }, null, null)
                val shown = resolver.query(uri, arrayOf(MediaStore.Downloads.DISPLAY_NAME), null, null, null)
                    ?.use { c -> if (c.moveToFirst()) c.getString(0) else null } ?: name
                return Saved(uri, shown, mime)
            }
            override fun removed() { resolver.delete(uri, null, null) }
        }
    }

    /**
     * Android 8–9 (no MediaStore Downloads): the public Download directory, which needs WRITE_EXTERNAL_STORAGE
     * (maxSdkVersion 28 in the manifest). Without it the save is refused and the permission asked for; the user taps
     * 「下载」 again. Indexed by the media scanner; 「打开」 goes through the FileProvider. Not exercised on a device yet
     * (Redroid is Android 15): owner checklist.
     */
    private fun legacyDownloadSink(clean: String, mime: String): Transfers.Sink {
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            main.post { ui.askStoragePermission() }
            throw Transfers.Refused("需要存储权限才能存到「下载」：请在弹出的对话框里允许，然后再试一次。")
        }
        @Suppress("DEPRECATION") val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).apply { mkdirs() }
        val file = File(dir, SaveNames.unique(clean) { File(dir, it).exists() })
        return FileSink(file) {
            MediaScannerConnection.scanFile(activity, arrayOf(file.path), arrayOf(mime), null)
            Saved(FileProvider.getUriForFile(activity, authority, file), file.name, mime)
        }
    }

    private abstract class StreamSink(private val out: OutputStream) : Transfers.Sink {
        override fun write(bytes: ByteArray) = out.write(bytes)
        override fun finish(): Any { out.close(); return published() }
        override fun abandon() { try { out.close() } catch (_: Exception) {}; removed() }
        abstract fun published(): Any
        abstract fun removed()
    }

    private class FileSink(private val file: File, private val done: () -> Any) : StreamSink(FileOutputStream(file)) {
        override fun published() = done()
        override fun removed() { file.delete() }
    }

    /** A text to share, held in memory: at most MAX_TEXT bytes (an Intent extra crosses the binder). */
    private class TextSink : Transfers.Sink {
        private val out = ByteArrayOutputStream()
        override fun write(bytes: ByteArray) {
            if (out.size() + bytes.size > MAX_TEXT) throw Transfers.Refused("文字太长，无法分享。")
            out.write(bytes)
        }
        override fun finish(): Any = out.toString(Charsets.UTF_8.name())
        override fun abandon() = out.reset()
    }

    companion object {
        const val TAG = "PF-SHELL"
        const val MAX_TEXT = 256 * 1024
        /** One I/O thread for the process (an activity recreated keeps it). */
        private val IO = Executors.newSingleThreadExecutor { r -> Thread(r, "pf-saves").apply { isDaemon = true } }
    }
}
