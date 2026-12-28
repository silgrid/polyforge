package dev.polyforge.android

import android.content.Context
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * In-process seams for the redroid build type only: nothing in the main sources fills them, src/redroid does, and that is
 * compiled into the redroid APK alone, so no other app can drive the debug APK (SecurityGateTest, e2e/check_apk_hooks.py).
 */
object ShellTestHooks {
    /** MainActivity runs them in onCreate/onNewIntent/onResume. */
    val queue = ConcurrentLinkedQueue<(MainActivity) -> Unit>()

    /** Extra TLS roots for the embedded node (Redroid's private Headscale CA); null = system roots only. */
    @Volatile var testRoots: ((Context) -> File?)? = null
}
