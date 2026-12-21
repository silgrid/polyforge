// Polyforge Android shell (plan-android S5/S6/S9): Kotlin, native Compose screens + system WebView, tsbridge.aar
// (../build-aar.sh): the embedded Tailscale node, the default 「Tailscale 连接方式」 since S9 (A20 go).
// Build types:
//   debug   – arm64-v8a, for the owner's phone (debug-signed).
//   redroid – x86_64, for the local Redroid test device; trusts the throwaway test CA given by -Ppf.testCa=<pem>
//             (NSC debug-overrides, generated into build/, never checked in).
// Both debug types also carry the S0 spike screen (src/s0, S0Activity) for the owner's S0 verdict and S9.
plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Oldest host Bundle this app pairs with (device API: AH, dev.26; HostApi.TooOld — the only version gate: every page is
// opened after a device login, and the dev.26 page already registers onBack and reauth; its page has no boot marker, so
// PageLoad takes its load event instead, ANDLOAD). The release kit reads this one line
// (R/lib/android-pin.sh → android envelope minHost) and the home page shows 「主机需 <minHost> 或更新」: keep it a single
// top-level literal and raise it when the app needs a newer host.
val minHost = "0.3.0-dev.26"
val testCa = providers.gradleProperty("pf.testCa").orNull

// One property, -Ppf.devVersion=<X.Y.Z-dev.YYYYMMDD.N>, derives the dev-channel APK beside the release one: version,
// .dev package suffix and「Polyforge Dev」. versionCode = YYMMDD*100+N needs N 1..99 to stay ordered within a day.
// Without the property the release defaults below are unchanged.
data class DevBuild(val versionName: String, val versionCode: Int)
val devBuild = providers.gradleProperty("pf.devVersion").orNull?.let { raw ->
    val m = Regex("""^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)-dev\.([0-9]{8})\.([1-9][0-9]*)$""")
        .matchEntire(raw) ?: throw GradleException("pf.devVersion 必须是 X.Y.Z-dev.YYYYMMDD.N：$raw")
    val n = m.groupValues[2].toIntOrNull()
    if (n == null || n > 99) throw GradleException("pf.devVersion 的 N 必须在 1..99：$raw")
    DevBuild(raw, m.groupValues[1].substring(2).toInt() * 100 + n)
}
val genRedroidRes = layout.buildDirectory.dir("generated/s0-redroid-res").get().asFile
val genDevRes = layout.buildDirectory.dir("generated/pf-dev-res").get().asFile
if (devBuild != null) {
    File(genDevRes, "values/strings.xml").apply {
        parentFile.mkdirs()
        writeText("<resources><string name=\"app_name\">Polyforge Dev</string></resources>\n")
    }
}

android {
    namespace = "dev.polyforge.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.polyforge.android"
        minSdk = 26
        targetSdk = 36
        versionCode = devBuild?.versionCode ?: 9
        versionName = devBuild?.versionName ?: "0.3.0-rc.2"
        // A20 = go (owner's real-phone S0, 2026-12-02): the embedded Tailscale node ships and is the default mode;
        // 「使用手机上的 Tailscale App」 stays as the fallback setting.
        buildConfigField("boolean", "EMBEDDED_TS_ENABLED", "true")
    }

    buildTypes {
        getByName("debug") {
            if (devBuild != null) applicationIdSuffix = ".dev"
            ndk { abiFilters += listOf("arm64-v8a") }
            buildConfigField("boolean", "S0_LOG_AUTH_URL", "false")
        }
        create("redroid") {
            initWith(getByName("debug"))
            applicationIdSuffix = if (devBuild != null) ".dev" else ""
            ndk { abiFilters.clear(); abiFilters += listOf("x86_64") }
            buildConfigField("boolean", "S0_LOG_AUTH_URL", "true")
            matchingFallbacks += listOf("debug")
        }
    }

    sourceSets {
        getByName("debug") {
            kotlin.directories.add("src/s0/kotlin")
            if (devBuild != null) res.directories.add(genDevRes.path)
        }
        getByName("redroid") {
            res.directories.add(genRedroidRes.path); kotlin.directories.add("src/s0/kotlin")
            if (devBuild != null) res.directories.add(genDevRes.path)
        }
    }

    packaging {
        // A19: native libs compressed in the APK (smaller download), extracted at install.
        jniLibs { useLegacyPackaging = true }
    }

    buildFeatures { buildConfig = true; compose = true }

    testOptions { unitTests.isReturnDefaultValues = false }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { jvmToolchain(21) }

// Generated NSC for the redroid build type: base config of main + debug-overrides trusting the test CA.
if (testCa != null) {
    val xml = File(genRedroidRes, "xml/network_security_config.xml")
    val raw = File(genRedroidRes, "raw/s0_test_ca.pem")
    xml.parentFile.mkdirs(); raw.parentFile.mkdirs()
    file(testCa).copyTo(raw, overwrite = true)
    xml.writeText(
        """<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="true">
        <trust-anchors><certificates src="system" /></trust-anchors>
    </base-config>
    <debug-overrides>
        <trust-anchors>
            <certificates src="system" />
            <certificates src="@raw/s0_test_ca" />
        </trust-anchors>
    </debug-overrides>
</network-security-config>
"""
    )
}

// 设置 → 开源许可 (plan §2.7.5, S8): every Maven module on the variant's runtime classpath with its POM license (parent POMs
// followed), the Go modules linked into tsbridge.aar (../build-aar.sh → build/tsbridge/licenses-go.json) and the Apache
// 2.0 text, as assets under licenses/. A module without a license fails the build: the list is complete or there is
// no APK.
abstract class OpenSourceLicenses : DefaultTask() {
    @get:Input abstract val components: ListProperty<String> // group:name:version
    @get:Input abstract val gradleHome: Property<String>
    @get:InputFile abstract val goLicenses: RegularFileProperty
    @get:InputFile abstract val apacheText: RegularFileProperty
    @get:OutputDirectory abstract val outputDir: DirectoryProperty

    private fun pom(g: String, n: String, v: String): File? =
        File(gradleHome.get(), "caches/modules-2/files-2.1/$g/$n/$v").listFiles()?.asSequence()
            ?.map { File(it, "$n-$v.pom") }?.firstOrNull { it.isFile }

    private fun licensesOf(g: String, n: String, v: String, depth: Int = 0): List<Pair<String, String>> {
        val f = pom(g, n, v) ?: return emptyList()
        val doc = javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(f)
        val out = mutableListOf<Pair<String, String>>()
        val ls = doc.getElementsByTagName("license")
        for (i in 0 until ls.length) {
            val e = ls.item(i) as org.w3c.dom.Element
            fun t(tag: String) = e.getElementsByTagName(tag).item(0)?.textContent?.trim().orEmpty()
            out += t("name") to t("url")
        }
        if (out.isEmpty() && depth < 5) {
            val p = doc.getElementsByTagName("parent").item(0) as? org.w3c.dom.Element ?: return out
            fun t(tag: String) = p.getElementsByTagName(tag).item(0)?.textContent?.trim().orEmpty()
            return licensesOf(t("groupId"), t("artifactId"), t("version"), depth + 1)
        }
        return out
    }

    private fun spdx(name: String, url: String): String {
        val s = "$name $url".lowercase()
        return when {
            "apache" in s && ("2.0" in s || "license-2.0" in s) -> "Apache-2.0"
            Regex("\\bmit\\b").containsMatchIn(s) -> "MIT"
            else -> name
        }
    }

    @TaskAction fun run() {
        val dir = outputDir.get().asFile.resolve("licenses")
        dir.deleteRecursively(); dir.mkdirs()
        val missing = mutableListOf<String>()
        val rows = components.get().distinct().sorted().map { c ->
            val (g, n, v) = c.split(":")
            val ls = licensesOf(g, n, v)
            if (ls.isEmpty()) missing += c
            mapOf("name" to "$g:$n", "version" to v, "license" to ls.joinToString(" OR ") { spdx(it.first, it.second) },
                "url" to (ls.firstOrNull()?.second ?: ""))
        }
        if (missing.isNotEmpty()) throw GradleException("no license in the POM (or its parents) of: ${missing.joinToString()}")
        dir.resolve("maven.json").writeText(groovy.json.JsonOutput.prettyPrint(groovy.json.JsonOutput.toJson(mapOf("source" to "maven", "modules" to rows))))
        goLicenses.get().asFile.copyTo(dir.resolve("go.json"))
        apacheText.get().asFile.copyTo(dir.resolve("Apache-2.0.txt"))
    }
}

fun moduleIds(root: org.gradle.api.artifacts.result.ResolvedComponentResult): List<String> {
    val seen = LinkedHashSet<String>()
    val todo = ArrayDeque(listOf(root))
    val visited = HashSet<Any>()
    while (todo.isNotEmpty()) {
        val c = todo.removeFirst()
        if (!visited.add(c.id)) continue
        (c.id as? org.gradle.api.artifacts.component.ModuleComponentIdentifier)?.let { seen += "${it.group}:${it.module}:${it.version}" }
        c.dependencies.filterIsInstance<org.gradle.api.artifacts.result.ResolvedDependencyResult>().forEach { todo += it.selected }
    }
    return seen.toList()
}

androidComponents {
    onVariants { variant ->
        val cap = variant.name.replaceFirstChar { it.uppercase() }
        val task = tasks.register<OpenSourceLicenses>("generate${cap}OpenSourceLicenses") {
            components.set(variant.runtimeConfiguration.incoming.resolutionResult.rootComponent.map(::moduleIds))
            gradleHome.set(gradle.gradleUserHomeDir.absolutePath)
            goLicenses.set(rootProject.layout.projectDirectory.file("build/tsbridge/licenses-go.json"))
            apacheText.set(layout.projectDirectory.file("licenses/Apache-2.0.txt"))
        }
        variant.sources.assets?.addGeneratedSourceDirectory(task, OpenSourceLicenses::outputDir)
    }
}

// LicensesTest.generatedListsAreComplete reads the debug variant's generated lists.
tasks.matching { it.name == "testDebugUnitTest" }.configureEach {
    dependsOn("generateDebugOpenSourceLicenses")
    (this as Test).systemProperty("pf.licensesDir",
        layout.buildDirectory.dir("generated/assets/generateDebugOpenSourceLicenses/licenses").get().asFile.path)
}

dependencies {
    implementation(files("../build/tsbridge/tsbridge.aar"))
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.browser:browser:1.10.0")
    implementation("androidx.lifecycle:lifecycle-process:2.10.0")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.activity:activity-ktx:1.12.4")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation(platform("androidx.compose:compose-bom:2025.12.01"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.12.4")
    // A10: ZXing (Apache-2.0), no Google Play services.
    implementation("com.journeyapps:zxing-android-embedded:4.3.0") { isTransitive = false }
    implementation("com.google.zxing:core:3.5.4")
    testImplementation("junit:junit:4.13.2")
    // The real org.json on the JVM (android.jar's is a stub there).
    testImplementation("org.json:json:20250517")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
}
