package dev.polyforge.android

import java.io.File

/** The private Headscale's test CA (pushed by the E2E with adb run-as) as extra node roots. */
class RedroidApp : PolyforgeApp() {
    override fun onCreate() {
        ShellTestHooks.testRoots = { File(it.filesDir, "test-ca.pem") }
        super.onCreate()
    }
}
