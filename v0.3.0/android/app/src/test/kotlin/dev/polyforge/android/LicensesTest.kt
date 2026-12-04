package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** 开源许可 (S8): the parser, and the lists this build generated (build-aar.sh + the Gradle task) are complete. */
class LicensesTest {
    private val apache = "Apache License\nVersion 2.0, January 2004"

    @Test fun mergesGoAndMavenSorted() {
        val go = """{"modules":[{"name":"tailscale.com","version":"v1.104.7","license":"BSD-3-Clause","files":[
            {"name":"LICENSE","text":"BSD text"},{"name":"PATENTS","text":"patent grant"}]}]}"""
        val mvn = """{"modules":[{"name":"androidx.webkit:webkit","version":"1.18.0","license":"Apache-2.0","url":"https://www.apache.org/licenses/LICENSE-2.0.txt"},
            {"name":"x:y","version":"1","license":"Some License","url":"https://x/l"}]}"""
        val items = Licenses.parse(go, mvn, apache)
        assertEquals(listOf("androidx.webkit:webkit", "tailscale.com", "x:y"), items.map { it.name })
        val ts = items.single { it.name == "tailscale.com" }
        assertTrue("both files, verbatim", ts.text.contains("── LICENSE ──\nBSD text") && ts.text.contains("patent grant"))
        assertEquals(apache, items.single { it.name == "androidx.webkit:webkit" }.text)
        assertEquals("Some License\nhttps://x/l", items.single { it.name == "x:y" }.text)
    }

    /** The generated assets (testDebugUnitTest depends on generateDebugOpenSourceLicenses). */
    @Test fun generatedListsAreComplete() {
        val dir = File(System.getProperty("pf.licensesDir") ?: error("pf.licensesDir not set by the build"))
        val items = Licenses.parse(dir.resolve("go.json").readText(), dir.resolve("maven.json").readText(), dir.resolve("Apache-2.0.txt").readText())
        val known = setOf("Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MPL-2.0")
        for (i in items) {
            assertTrue("${i.name}: ${i.license}", i.license in known)
            assertTrue("${i.name}: no text", i.text.length > 200)
        }
        val names = items.map { it.name }.toSet()
        for (must in listOf("tailscale.com", "golang.org/x/mobile", "Go (standard library and runtime)", "github.com/tailscale/wireguard-go",
                "gvisor.dev/gvisor", "androidx.webkit:webkit", "com.google.zxing:core", "com.journeyapps:zxing-android-embedded",
                "org.jetbrains.kotlin:kotlin-stdlib")) {
            assertTrue("missing $must", must in names)
        }
        assertTrue(items.single { it.name == "tailscale.com" }.text.contains("PATENTS"))
    }
}
