package dev.polyforge.android

import android.Manifest
import android.content.ContentValues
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
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.concurrent.Executors

/**
 * Transfers run on one I/O thread in the order they came. A result goes back to the page, which shows a failure itself.
 * Messages arrive on the main thread; replies are posted back to it.
 */
class Saves(private val activity: ComponentActivity, private val ui: Ui) {
    interface Ui {
        /** `name`: the system may have renamed the file. */
        fun saved(name: String, uri: Uri, mime: String)
        /** A download the page did not hand to saveFile, which the shell does not save. */
        fun saveFailed(message: String)
        /** Android 8–9: 「下载」 needs WRITE_EXTERNAL_STORAGE; the page was told to try again. */
        fun askStoragePermission()
    }

    private class Saved(val uri: Uri, val name: String, val mime: String)

    private val io get() = IO
    private val main = Handler(Looper.getMainLooper())
    private val resolver get() = activity.contentResolver
    private val authority = activity.packageName + ".files"
    /** I/O thread only, as Transfers. */
    private val replies = HashMap<Int, (JSONObject) -> Unit>()
    private val transfers = Transfers(::open)

    /** `reply` gets the result once, on the main thread. */
    fun begin(m: Bridge.Message.Begin, reply: (JSONObject) -> Unit) = io.execute {
        transfers.begin(m)?.let(::settle)
        replies[m.id] = reply
    }

    fun bytes(data: ByteArray) = io.execute { transfers.bytes(data) }

    fun end(m: Bridge.Message.End) = io.execute { transfers.end(m)?.let(::settle) }

    fun reset() = io.execute { transfers.reset()?.let(::settle) }

    private fun settle(o: Transfers.Outcome) {
        val reply = replies.remove(o.begin.id)
        val ok = JSONObject().put("ok", true)
        main.post {
            when (o) {
                is Transfers.Outcome.Failed -> {
                    Log.i(TAG, "transfer ${o.begin.kind} failed: ${o.code}")
                    reply?.invoke(o.json())
                }
                is Transfers.Outcome.Done -> {
                    Log.i(TAG, "transfer ${o.begin.kind} done, ${o.size} bytes")
                    val r = o.result as Saved
                    ui.saved(r.name, r.uri, r.mime)
                    reply?.invoke(ok)
                }
            }
        }
    }

    private fun open(b: Bridge.Message.Begin): Transfers.Sink {
        val name = SaveNames.clean(b.name, b.mime)
        val mime = mimeOf(name)
        return if (Build.VERSION.SDK_INT >= 29) downloadSink(name, mime) else legacyDownloadSink(name, mime)
    }

    /** By the name's extension: what MediaStore keeps without renaming, and what 「打开」 asks an app for. */
    private fun mimeOf(name: String): String =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

    /** A pending MediaStore entry, published at the end. */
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
     * Android 8–9 have no MediaStore Downloads: the public Download directory needs WRITE_EXTERNAL_STORAGE. Without it the save
     * is refused and the permission asked for; the user taps 「下载」 again. Not exercised on a device yet (Redroid is Android
     * 15).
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

    companion object {
        const val TAG = "PF-SHELL"
        /** One I/O thread for the process (an activity recreated keeps it). */
        private val IO = Executors.newSingleThreadExecutor { r -> Thread(r, "pf-saves").apply { isDaemon = true } }
    }
}
