package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Test

class DevVersionTest {
    private val dev = Regex("""^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-dev\.([0-9]{8})\.([1-9]\d*)$""")
        .matchEntire(BuildConfig.VERSION_NAME)

    @Test fun versionCodeIsTheDevDateAndSequenceOrTheReleaseDefault() {
        if (dev == null) {
            assertEquals(9, BuildConfig.VERSION_CODE)
            return
        }
        val expected = dev.groupValues[1].takeLast(6).toInt() * 100 + dev.groupValues[2].toInt()
        assertEquals("versionCode = YYMMDD * 100 + N", expected, BuildConfig.VERSION_CODE)
    }

    @Test fun applicationIdCarriesTheDevSuffixOnlyForDevBuilds() {
        assertEquals(if (dev == null) "dev.polyforge.android" else "dev.polyforge.android.dev", BuildConfig.APPLICATION_ID)
    }
}
