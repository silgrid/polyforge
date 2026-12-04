package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * TESTA/AND4 security fix, as a regression gate over the sources (the built APKs are checked by e2e/check_apk_hooks.py):
 * the debug APK the owner installs must not contain test hooks other apps can reach, the test CA trust, or an exported
 * S0 screen. Hook code lives only in src/redroid (the local Redroid build type, never handed out).
 */
class SecurityGateTest {
    private val app = File(System.getProperty("user.dir")!!).let { if (File(it, "src/main").isDirectory) it else File(it, "app") }
    private fun files(set: String) = File(app, "src/$set").walkTopDown().filter { it.isFile && (it.extension == "kt" || it.extension == "xml") }.toList()
    private val ownerSets = listOf("main", "debug", "s0", "release")
    private val extraRead = Regex("""(get(String|Int|Boolean|Long)Extra|hasExtra)\("pf\.""")

    @Test fun noTestHookInOwnerBuilds() {
        val bad = ownerSets.flatMap(::files).filter { extraRead.containsMatchIn(it.readText()) }
        assertEquals("pf.* intent extras read outside src/redroid", emptyList<File>(), bad)
        val main = File(app, "src/main/kotlin/dev/polyforge/android/MainActivity.kt").readText()
        assertTrue("MainActivity (exported launcher) reads no intent extra at all",
            !Regex("""get(String|Int|Boolean|Long)Extra|hasExtra|getExtras""").containsMatchIn(main))
    }

    @Test fun testCaTrustOnlyInRedroid() {
        val bad = ownerSets.flatMap(::files).filter { it.readText().contains("\"test-ca.pem\"") || it.readText().contains("setRootsFile(\"") }
        assertEquals("test CA path outside src/redroid", emptyList<File>(), bad)
        assertTrue(File(app, "src/redroid/kotlin/dev/polyforge/android/RedroidApp.kt").readText().contains("\"test-ca.pem\""))
    }

    private val component = Regex("""<(activity|service|receiver|provider)\b([^>]*)>""", RegexOption.DOT_MATCHES_ALL)
    private fun exported(manifest: File) = component.findAll(manifest.readText())
        .filter { Regex("""android:exported="true"""").containsMatchIn(it.groupValues[2]) }
        .map { Regex("""android:name="([^"]+)"""").find(it.groupValues[2])!!.groupValues[1] }.toList()

    @Test fun onlyTheLauncherIsExported() {
        assertEquals(listOf(".MainActivity"), exported(File(app, "src/main/AndroidManifest.xml")))
        assertEquals("debug manifest exports nothing (S0Activity not exported)", emptyList<String>(), exported(File(app, "src/debug/AndroidManifest.xml")))
        assertEquals("redroid manifest exports nothing (hooks started as root)", emptyList<String>(), exported(File(app, "src/redroid/AndroidManifest.xml")))
        val s0 = component.findAll(File(app, "src/debug/AndroidManifest.xml").readText()).single { it.value.contains(".S0Activity") }
        assertTrue(s0.value.contains("android:exported=\"false\""))
    }
}
