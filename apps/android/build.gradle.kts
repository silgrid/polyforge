plugins {
    id("com.android.application") version "9.5.3" apply false
    // Must match the Kotlin that AGP 9.5.3 builds in (2.2.10).
    id("org.jetbrains.kotlin.plugin.compose") version "2.2.10" apply false
}
