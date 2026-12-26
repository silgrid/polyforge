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
        assertEquals(Bridge.Message.Call(8, "clipboard"), Bridge.parse("""{"t":"call","id":8,"method":"clipboard"}"""))
        assertEquals(Bridge.Message.Call(9, "hosts"), Bridge.parse("""{"t":"call","id":9,"method":"hosts"}"""))
        assertNull("only reauth, clipboard and hosts are callable", Bridge.parse("""{"t":"call","id":7,"method":"credential"}"""))
        assertEquals(Bridge.Message.Switch(10, "bbbbbbbbbbbbbbbb"), Bridge.parse("""{"t":"switch","id":10,"host":"bbbbbbbbbbbbbbbb"}"""))
        assertNull("a host id is a string", Bridge.parse("""{"t":"switch","id":10,"host":7}"""))
        assertNull(Bridge.parse("""{"t":"switch","id":10,"host":"${"x".repeat(65)}"}"""))
        assertEquals(Bridge.Message.HostList, Bridge.parse("""{"t":"hostList"}"""))
        assertEquals("""{"t":"reply","id":9,"value":[]}""", Bridge.reply(9, org.json.JSONArray()))
        assertEquals(Bridge.Message.Theme("dark"), Bridge.parse("""{"t":"theme","value":"dark"}"""))
        assertNull(Bridge.parse("""{"t":"theme","value":"pink"}"""))
        // 雾青: light with the page's canvas; a canvas that is no #rrggbb goes as none.
        assertEquals(Bridge.Message.Theme("light", 0xFFECF3F0.toInt()), Bridge.parse("""{"t":"theme","value":"light","canvas":"#ecf3f0"}"""))
        for (bad in listOf("\"ecf3f0\"", "\"#ecf3f\"", "\"#ecf3f0aa\"", "\"#ecf3fg\"", "\"red\"", "7", "null", "{}"))
            assertEquals(bad, Bridge.Message.Theme("light"), Bridge.parse("""{"t":"theme","value":"light","canvas":$bad}"""))
        assertNull(Bridge.parse("""{"t":"theme","value":"mist","canvas":"#ecf3f0"}"""))
        assertNull(Bridge.parse("nope"))
        assertNull(Bridge.parse("x".repeat(5000)))
        assertEquals("""{"t":"reply","id":7,"value":true}""", Bridge.reply(7, true))
        assertEquals(Bridge.Message.Retry, Bridge.parse("""{"t":"retry"}"""))
        assertEquals("""{"t":"connection","down":true}""", Bridge.connection(true))
        assertEquals(Bridge.Message.Edge, Bridge.parse("""{"t":"edge"}"""))
        assertEquals("""{"t":"inset","bottom":48}""", Bridge.bottomInset(48))
        assertEquals(Bridge.Message.Keyboard, Bridge.parse("""{"t":"keyboard"}"""))
        assertEquals("""{"t":"keyboard","height":300}""", Bridge.keyboard(300))
    }

    /**
     * The page under the navigation bar: only a page that declared it (onBottomInset) gets the bottom inset, each change
     * once; a new document has declared nothing until it does again.
     */
    @Test fun theShellTellsADeclaringPageItsBottomInset() {
        val posted = mutableListOf<String>()
        val e = PageEdge { posted += it }
        e.set(48)
        assertTrue("an undeclared page hears nothing", posted.isEmpty())
        assertEquals(false, e.declared)
        e.declare()
        assertEquals(listOf("""{"t":"inset","bottom":48}"""), posted)
        assertEquals(true, e.declared)
        e.set(48); e.set(0)
        assertEquals(listOf(48, 0), posted.map { Regex("\\d+").find(it)!!.value.toInt() })
        e.hello() // a new document (a reload, an older host page) starts undeclared
        assertEquals(false, e.declared)
        e.set(24)
        assertEquals(2, posted.size)
        e.declare()
        assertEquals("""{"t":"inset","bottom":24}""", posted.last())
    }

    /**
     * The page and the keyboard: a page that declared it (onKeyboard) hears each final height once and has a WebView no
     * inset pads; until it does, and again in a new document, the keyboard pads the WebView as before.
     */
    @Test fun theShellTellsADeclaringPageTheKeyboardsFinalHeight() {
        val posted = mutableListOf<String>()
        val e = PageEdge { posted += it }
        assertEquals(WebBottom.ALL, e.web)
        e.setKeyboard(300)
        assertTrue("an undeclared page hears nothing", posted.isEmpty())
        e.setKeyboard(0)
        e.declare()
        assertEquals("the keyboard still pads a page that declared the bar alone", WebBottom.KEYBOARD, e.web)
        posted.clear()
        e.declareKeyboard()
        assertEquals(WebBottom.NONE, e.web)
        e.setKeyboard(0); e.setKeyboard(300); e.setKeyboard(300); e.setKeyboard(340); e.setKeyboard(0)
        assertEquals(listOf(0, 300, 340, 0).map { """{"t":"keyboard","height":$it}""" }, posted)
        e.setKeyboard(300)
        posted.clear()
        e.hello() // a new document (a reload, an older host page) starts undeclared
        assertEquals(WebBottom.ALL, e.web)
        e.setKeyboard(0)
        assertTrue(posted.isEmpty())
        e.setKeyboard(320)
        e.declareKeyboard()
        assertEquals("one that comes under an open keyboard hears it", listOf("""{"t":"keyboard","height":320}"""), posted)
    }

    /**
     * The page's inset is the navigation bar the keyboard does not cover, in CSS pixels (dp); the whole bar for a page
     * that hears the keyboard's height, whatever the keyboard does.
     */
    @Test fun thePageBottomInsetIsTheUncoveredNavigationBar() {
        fun bottom(navPx: Int, imePx: Int, density: Float = 2.625f, web: WebBottom = WebBottom.KEYBOARD) = PageEdge.pageBottom(web, navPx, density) { imePx }
        assertEquals(48, bottom(navPx = 126, imePx = 0))
        assertEquals(24, bottom(navPx = 63, imePx = 0))
        assertEquals("a keyboard over it leaves none", 0, bottom(navPx = 126, imePx = 900))
        assertEquals(0, bottom(navPx = 0, imePx = 0, density = 3f))
        assertEquals("mid-animation, what still shows", 16, bottom(navPx = 126, imePx = 84))
        assertEquals("an undeclared page the same", 16, bottom(navPx = 126, imePx = 84, web = WebBottom.ALL))
        assertEquals(48, PageEdge.pageBottom(WebBottom.NONE, 126, 2.625f) { throw AssertionError("the keyboard is read on none of its frames") })
    }

    /** M-BRIDGE: saveFile and share as a header, ArrayBuffer messages and an end; replies carry objects. */
    @Test fun transferMessages() {
        assertEquals(Bridge.Message.Begin(4, Bridge.Kind.SAVE, "a.svg", "image/svg+xml"),
            Bridge.parse("""{"t":"save","name":"a.svg","mime":"image/svg+xml","id":4}"""))
        assertEquals(Bridge.Message.Begin(5, Bridge.Kind.SAVE, "", "", fallback = true),
            Bridge.parse("""{"t":"save","name":"","mime":"","fallback":true,"id":5}"""))
        assertEquals(Bridge.Message.Begin(6, Bridge.Kind.SHARE_FILE, "a.png", "image/png"),
            Bridge.parse("""{"t":"share","name":"a.png","mime":"image/png","id":6}"""))
        assertEquals(Bridge.Message.Begin(7, Bridge.Kind.SHARE_TEXT, "", "text/plain"),
            Bridge.parse("""{"t":"share","text":true,"name":"","mime":"text/plain","id":7}"""))
        assertEquals("a share is never a fallback save", Bridge.Message.Begin(8, Bridge.Kind.SHARE_FILE, "", ""),
            Bridge.parse("""{"t":"share","name":"","mime":"","fallback":true,"id":8}"""))
        assertNull("a name is required", Bridge.parse("""{"t":"save","mime":"","id":4}"""))
        assertNull("a string name", Bridge.parse("""{"t":"save","name":3,"mime":"","id":4}"""))
        assertNull("an id is required", Bridge.parse("""{"t":"save","name":"","mime":""}"""))
        assertEquals(Bridge.Message.End(4, 300000, false), Bridge.parse("""{"t":"end","id":4,"size":300000}"""))
        assertEquals(Bridge.Message.End(4, 12, true), Bridge.parse("""{"t":"end","id":4,"size":12,"abort":true}"""))
        assertNull(Bridge.parse("""{"t":"end","id":4}"""))
        assertEquals("""{"t":"reply","id":4,"value":{"ok":true}}""", Bridge.reply(4, org.json.JSONObject().put("ok", true)))
        assertEquals("""{"t":"reply","id":8,"value":null}""", Bridge.reply(8, null as org.json.JSONObject?))
        assertEquals("""window.__polyforgeAndroidSave && window.__polyforgeAndroidSave("blob:http://h/1", "a\"b", "")""",
            Bridge.saveCall("blob:http://h/1", "a\"b", ""))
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

    /** SHELLFIX: the system bars take the page's canvas; their icons are whichever of black and white reads better. */
    @Test fun systemBarsFollowThePageCanvas() {
        assertEquals(0xFFECF3F0.toInt(), SystemBars.canvas("#ecf3f0"))
        assertEquals(0xFF1E1E20.toInt(), SystemBars.canvas("#1E1E20"))
        for (bad in listOf("ecf3f0", "#ecf3f", "#ecf3f00", "#ecf3fg", "", null, 7)) assertNull("$bad", SystemBars.canvas(bad))
        // 雾青, 浅色 and 深色's canvases (style.css --canvas), then the extremes and two mid colours.
        for ((hex, dark) in listOf("#ecf3f0" to true, "#f7f7f8" to true, "#1e1e20" to false, "#ffffff" to true, "#000000" to false,
            "#808080" to true, "#0000ff" to false)) assertEquals(hex, dark, SystemBars.darkIcons(SystemBars.canvas(hex)!!))
    }

    @Test fun shimDeclaresTheContract() {
        val js = Bridge.shim("0.3.0-dev.26\"</script>")
        assertTrue(js.contains("platform: 'android'"))
        assertTrue("version is a JSON string", js.contains("\"0.3.0-dev.26\\\"<\\/script>\""))
        for (member in listOf("onBack(listener)", "reauth()", "setThemeSource(theme, canvas)", "onConnection(listener)", "retryConnection()",
            "m.t === 'connection'", "t: 'retry'", "window.top !== window", "saveFile(source, name, mime)", "share(input)",
            "readClipboard()", "listHosts()", "switchHost(host)", "openHostList()", "onBottomInset(listener)", "m.t === 'inset'", "t: 'edge'", "onKeyboard(listener)", "m.t === 'keyboard'", "t: 'keyboard'", "const binary = true", "'__polyforgeAndroidSave'", "u.pathname.startsWith('/api/')")) assertTrue(member, js.contains(member))
        assertTrue("the shim's JavaScript has no Kotlin template left", !Regex("""\$[A-Za-z{]""").containsMatchIn(js))
        assertTrue("without ArrayBuffer messages no saveFile or share", Bridge.shim("1", binary = false).contains("const binary = false"))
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
