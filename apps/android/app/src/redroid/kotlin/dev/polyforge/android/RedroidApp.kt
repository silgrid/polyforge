package dev.polyforge.android

import java.io.File

class RedroidApp : PolyforgeApp() {
    override fun onCreate() {
        ShellTestHooks.testRoots = { File(it.filesDir, "test-ca.pem") }
        super.onCreate()
    }
}
