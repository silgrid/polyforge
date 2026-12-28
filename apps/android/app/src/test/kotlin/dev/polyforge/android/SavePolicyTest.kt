package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

class SavePolicyTest {
    @Test fun namesAreCleanedForDownloads() {
        assertEquals("upgrade.md", SaveNames.clean("upgrade.md", ""))
        assertEquals("迁移数据包 (1).tar.gz", SaveNames.clean("pf-v02/迁移数据包 (1).tar.gz", ""))
        assertEquals("only the last path part", "passwd", SaveNames.clean("../../etc/passwd", ""))
        assertEquals("a_b_c_d_.txt", SaveNames.clean("a<b>c:d?.txt", ""))
        assertEquals("tab and newline", "a_b_c.txt", SaveNames.clean("a\tb\nc.txt", ""))
        assertEquals("backslash", "a_b.txt", SaveNames.clean("a\\b.txt", ""))
        assertEquals("no hidden file, no trailing dot", "bashrc", SaveNames.clean("...bashrc..", ""))
        assertEquals("blank runs", "a b.txt", SaveNames.clean("  a   b.txt ", ""))
        assertEquals("nothing left", "download", SaveNames.clean(" ./ ", ""))
        assertEquals("nothing left, a type", "download.png", SaveNames.clean("", "image/png"))
        assertEquals("no extension: the type's", "image.svg", SaveNames.clean("image", "image/svg+xml;charset=utf-8"))
        assertEquals("an extension of its own stays", "notes.log", SaveNames.clean("notes.log", "text/plain"))
        assertEquals("unknown type, no extension", "Makefile", SaveNames.clean("Makefile", "application/octet-stream"))
        val long = SaveNames.clean("长".repeat(200) + ".tar.gz", "")
        assertEquals(SaveNames.MAX, long.length)
        assertTrue(long.endsWith("长.tar.gz"))
        assertEquals("a long 'extension' is part of the name", 120, SaveNames.clean("a." + "x".repeat(300), "").length)
        assertEquals("a surrogate pair is never split", "a".repeat(119), SaveNames.clean("a".repeat(119) + "😀😀", ""))
    }

    @Test fun aTakenNameGetsANumber() {
        val taken = mutableSetOf("a.txt", "a (1).txt", "kit.tar.gz", "Makefile")
        assertEquals("b.txt", SaveNames.unique("b.txt", taken::contains))
        assertEquals("a (2).txt", SaveNames.unique("a.txt", taken::contains))
        assertEquals("the number goes before a compound extension", "kit (1).tar.gz", SaveNames.unique("kit.tar.gz", taken::contains))
        assertEquals("Makefile (1)", SaveNames.unique("Makefile", taken::contains))
    }

    @Test fun theClipboardIsReadOnlyRightAfterATouch() {
        assertTrue(ClipboardGate.allowed(10_000, 9_000))
        assertTrue(ClipboardGate.allowed(10_000, 10_000 - ClipboardGate.WINDOW_MS))
        assertFalse(ClipboardGate.allowed(10_000, 10_000 - ClipboardGate.WINDOW_MS - 1))
        assertFalse("no touch yet", ClipboardGate.allowed(10_000, 0))
        assertFalse("a touch from the future (another clock)", ClipboardGate.allowed(10_000, 10_001))
        assertNull(ClipboardGate.value(null))
        assertNull(ClipboardGate.value(""))
        val small = ClipboardGate.value("你好 🙂")!!
        assertEquals("你好 🙂", small.getString("text"))
        assertFalse(small.getBoolean("truncated"))
        val big = ClipboardGate.value("x".repeat(ClipboardGate.MAX_CHARS + 5))!!
        assertEquals(ClipboardGate.MAX_CHARS, big.getString("text").length)
        assertTrue(big.getBoolean("truncated"))
    }

    private class MemorySink(val log: MutableList<String>, val failAt: Int = -1) : Transfers.Sink {
        val out = ByteArrayOutputStream()
        override fun write(bytes: ByteArray) {
            if (failAt >= 0 && out.size() + bytes.size > failAt) throw java.io.IOException("disk full")
            out.write(bytes)
        }
        override fun finish(): Any { log += "finish ${out.size()}"; return out.toByteArray() }
        override fun abandon() { log += "abandon ${out.size()}" }
    }

    private fun begin(id: Int, kind: Bridge.Kind = Bridge.Kind.SAVE) = Bridge.Message.Begin(id, kind, "a.bin", "application/octet-stream")

    @Test fun chunksAssembleInOrderAndEndWithTheirCount() {
        val log = mutableListOf<String>()
        val t = Transfers { MemorySink(log) }
        assertNull(t.begin(begin(1)))
        t.bytes(byteArrayOf(1, 2, 3)); t.bytes(byteArrayOf()); t.bytes(byteArrayOf(4, 5))
        assertNull("another transfer's end is not this one's", t.end(Bridge.Message.End(9, 5, false)))
        val done = t.end(Bridge.Message.End(1, 5, false)) as Transfers.Outcome.Done
        assertEquals(1, done.begin.id)
        assertEquals(5L, done.size)
        assertEquals(listOf<Byte>(1, 2, 3, 4, 5), (done.result as ByteArray).toList())
        assertEquals(listOf("finish 5"), log)
        t.bytes(byteArrayOf(9))
        assertNull(t.begin(begin(2)))
        assertTrue(t.end(Bridge.Message.End(2, 0, false)) is Transfers.Outcome.Done)
    }

    @Test fun aShortOrAbortedOrCutOffTransferLeavesNothing() {
        val log = mutableListOf<String>()
        val t = Transfers { MemorySink(log) }
        t.begin(begin(1)); t.bytes(ByteArray(4))
        val short = t.end(Bridge.Message.End(1, 5, false)) as Transfers.Outcome.Failed
        assertEquals("failed" to Transfers.INTERRUPTED, short.code to short.message)
        t.begin(begin(2)); t.bytes(ByteArray(2))
        val aborted = t.end(Bridge.Message.End(2, 2, true)) as Transfers.Outcome.Failed
        assertEquals(Transfers.READ_FAILED, aborted.message)
        t.begin(begin(3)); t.bytes(ByteArray(3))
        val cut = t.begin(begin(4)) as Transfers.Outcome.Failed
        assertEquals(3, cut.begin.id)
        assertEquals(Transfers.INTERRUPTED, cut.message)
        val gone = t.reset() as Transfers.Outcome.Failed
        assertEquals("a new document ends the open transfer", 4, gone.begin.id)
        assertNull(t.reset())
        assertEquals(listOf("abandon 4", "abandon 2", "abandon 3", "abandon 0"), log)
        val json = gone.json()
        assertEquals(listOf(false, "failed", Transfers.INTERRUPTED), listOf(json.getBoolean("ok"), json.getString("code"), json.getString("message")))
    }

    @Test fun aRefusedOrFailingSinkFailsOnceAndDropsTheRest() {
        val log = mutableListOf<String>()
        var refuse = true
        val t = Transfers { b -> if (refuse) throw Transfers.Refused("需要存储权限。") else MemorySink(log, failAt = 3) }
        t.begin(begin(1)); t.bytes(ByteArray(10))
        val refused = t.end(Bridge.Message.End(1, 10, false)) as Transfers.Outcome.Failed
        assertEquals("refused" to "需要存储权限。", refused.code to refused.message)
        refuse = false
        t.begin(begin(2)); t.bytes(ByteArray(2)); t.bytes(ByteArray(2)); t.bytes(ByteArray(2))
        val full = t.end(Bridge.Message.End(2, 6, false)) as Transfers.Outcome.Failed
        assertEquals("failed" to Transfers.WRITE_FAILED, full.code to full.message)
        assertEquals("abandoned once, at the failing write", listOf("abandon 2"), log)
    }
}
