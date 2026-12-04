package dev.polyforge.android

import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ShellPolicyTest {
    @Test fun backAfterThePage() {
        assertEquals(BackPolicy.Action.HANDLED_BY_PAGE, BackPolicy.afterPage(true, 1))
        assertEquals(BackPolicy.Action.HOST_LIST, BackPolicy.afterPage(false, 2))
        assertEquals(BackPolicy.Action.BACKGROUND, BackPolicy.afterPage(false, 1))
        assertEquals(300L, BackPolicy.PAGE_TIMEOUT_MS)
    }

    @Test fun webViewGate() {
        assertNull(WebViewGate.refusal("128.0.6613.88", true, true))
        assertNull(WebViewGate.refusal("126.0.1", true, true))
        assertTrue(WebViewGate.refusal("125.0.6422.165", true, true)!!.contains("125.0.6422.165"))
        assertTrue(WebViewGate.refusal(null, true, true)!!.contains("未知"))
        assertTrue(WebViewGate.refusal("130.0", false, true) != null)
    }

    @Test fun fileChooserSplitsImagesFromDocuments() {
        assertEquals(FileChooserPolicy.Kind.Images, FileChooserPolicy.kind(arrayOf("image/*")))
        assertEquals(FileChooserPolicy.Kind.Images, FileChooserPolicy.kind(arrayOf("image/png,image/jpeg", ".webp")))
        assertEquals(FileChooserPolicy.Kind.Documents(listOf("*/*")), FileChooserPolicy.kind(arrayOf("")))
        assertEquals(FileChooserPolicy.Kind.Documents(listOf("*/*")), FileChooserPolicy.kind(null))
        assertEquals(FileChooserPolicy.Kind.Documents(listOf("image/png", "application/pdf")), FileChooserPolicy.kind(arrayOf("image/png", ".pdf")))
    }

    @Test fun bridgeMessages() {
        assertEquals(Bridge.Message.Hello, Bridge.parse("""{"t":"hello"}"""))
        assertEquals(Bridge.Message.OnBack, Bridge.parse("""{"t":"onBack"}"""))
        assertEquals(Bridge.Message.Back(3, true), Bridge.parse("""{"t":"back","id":3,"handled":true}"""))
        assertEquals(Bridge.Message.Call(7, "reauth"), Bridge.parse("""{"t":"call","id":7,"method":"reauth"}"""))
        assertNull("only reauth is callable", Bridge.parse("""{"t":"call","id":7,"method":"credential"}"""))
        assertEquals(Bridge.Message.Theme("dark"), Bridge.parse("""{"t":"theme","value":"dark"}"""))
        assertNull(Bridge.parse("""{"t":"theme","value":"pink"}"""))
        assertNull(Bridge.parse("nope"))
        assertNull(Bridge.parse("x".repeat(5000)))
        assertEquals("""{"t":"reply","id":7,"value":true}""", Bridge.reply(7, true))
        assertEquals(Bridge.Message.Retry, Bridge.parse("""{"t":"retry"}"""))
        assertEquals("""{"t":"connection","down":true}""", Bridge.connection(true))
    }

    /** CONN-BAR: the shell's 「正在恢复连接」 reaches the page's one connection bar, each change once, a new document the current value. */
    @Test fun theShellReportsItsConnectionToThePage() {
        val posted = mutableListOf<String>()
        val c = PageConnection { posted += it }
        c.set(false)
        assertTrue("no change, nothing posted", posted.isEmpty())
        c.set(true); c.set(true)
        assertEquals(listOf("""{"t":"connection","down":true}"""), posted)
        c.hello() // a new document (a reload) learns the state it missed
        assertEquals("""{"t":"connection","down":true}""", posted.last())
        c.set(false)
        assertEquals(listOf(true, true, false), posted.map { it.contains("true") })
        assertEquals(false, c.down)
    }

    @Test fun shimDeclaresTheContract() {
        val js = Bridge.shim("0.3.0-dev.26\"</script>")
        assertTrue(js.contains("platform: 'android'"))
        assertTrue("version is a JSON string", js.contains("\"0.3.0-dev.26\\\"<\\/script>\""))
        for (member in listOf("onBack(listener)", "reauth()", "setThemeSource(theme)", "onConnection(listener)", "retryConnection()",
            "m.t === 'connection'", "t: 'retry'", "window.top !== window")) assertTrue(member, js.contains(member))
        assertTrue("no credential crosses the bridge", !js.contains("credential") && !js.contains("cookie"))
    }

    @Test fun qrDecoderReadsThePairingCode() {
        val url = "http://172.31.226.1:30190/app/pair#v1." + "Ab_-".repeat(10) + "xyz"
        val m = QRCodeWriter().encode(url, BarcodeFormat.QR_CODE, 300, 300)
        val px = IntArray(300 * 300) { i -> if (m.get(i % 300, i / 300)) 0xFF000000.toInt() else 0xFFFFFFFF.toInt() }
        assertEquals(url, QrImage.decode(300, 300, px))
        val inverted = IntArray(px.size) { px[it] xor 0x00FFFFFF }
        assertEquals("dark-mode screenshots (light on dark)", url, QrImage.decode(300, 300, inverted))
        assertNull(QrImage.decode(10, 10, IntArray(100) { -1 }))
    }
}
