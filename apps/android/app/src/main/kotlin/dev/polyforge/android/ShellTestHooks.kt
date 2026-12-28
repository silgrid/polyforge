package dev.polyforge.android

import android.content.Context
import java.io.File
import java.util.concurrent.ConcurrentLinkedQueue

object ShellTestHooks {
    val queue = ConcurrentLinkedQueue<(MainActivity) -> Unit>()

    @Volatile var testRoots: ((Context) -> File?)? = null
}
