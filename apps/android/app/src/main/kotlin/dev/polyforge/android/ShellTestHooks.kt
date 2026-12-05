package dev.polyforge.android

import android.content.Context
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue

/**
 * In-process seams for the redroid (local Redroid E2E) build type only — TESTA/AND4 security fix. Nothing in the main
 * sources fills them: src/redroid/kotlin (TestHookActivity, RedroidApp) does, and those sources and their manifest
 * entries are compiled into the redroid APK alone. The debug APK the owner installs carries no hook, no extra names and
 * no test CA path, so no other app can drive these (SecurityGateTest, e2e/check_apk_hooks.py).
 */
object ShellTestHooks {
    /** Commands for MainActivity (runs them in onCreate/onNewIntent/onResume). */
    val queue = ConcurrentLinkedQueue<(MainActivity) -> Unit>()

    /** Extra TLS roots for the embedded node (Redroid's private Headscale CA); null = system roots only. */
    @Volatile var testRoots: ((Context) -> File?)? = null
}
