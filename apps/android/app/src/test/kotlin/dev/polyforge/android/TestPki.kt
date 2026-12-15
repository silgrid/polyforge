package dev.polyforge.android

import java.io.File
import java.io.FileInputStream
import java.nio.file.Files
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit

/**
 * Throwaway certificates for the pinned-certificate tests, made with the JDK's keytool in a temporary directory
 * (deleted at exit): a host's own certificate as #580's station serves it — self-signed, EC P-256, the host's address
 * in its SAN — and another host's. Nothing is kept in the repository.
 */
object TestPki {
    class Server(val leaf: X509Certificate, val key: PrivateKey) {
        /** What the host sends: the one certificate, nothing else. */
        val chain get() = listOf(leaf)
    }

    private val dir: File = Files.createTempDirectory("pf-pinned-ca-").toFile().also { d -> Runtime.getRuntime().addShutdownHook(Thread { d.deleteRecursively() }) }
    private val keytool = File(System.getProperty("java.home"), "bin/keytool").path
    private const val PASS = "testpass"

    private fun run(store: String, vararg args: String, input: ByteArray? = null): ByteArray {
        val p = ProcessBuilder(listOf(keytool, "-storetype", "PKCS12", "-storepass", PASS, "-keypass", PASS, "-keystore", File(dir, store).path) + args)
            .redirectError(ProcessBuilder.Redirect.appendTo(File(dir, "keytool.err"))).start()
        p.outputStream.use { if (input != null) it.write(input) }
        val out = p.inputStream.readBytes()
        check(p.waitFor(60, TimeUnit.SECONDS) && p.exitValue() == 0) { "keytool ${args.first()} failed" }
        return out
    }

    /** A self-signed certificate as the station's openssl req -x509 makes it: one certificate, the address in its SAN. */
    private fun selfSigned(store: String, alias: String, dn: String, san: String): Server {
        run(store, "-genkeypair", "-alias", alias, "-keyalg", "EC", "-groupname", "secp256r1", "-dname", dn,
            "-validity", "3650", "-startdate", "-1d", "-ext", "SAN=$san", "-ext", "KU=digitalSignature")
        val ks = load(store)
        return Server(ks.getCertificateChain(alias)[0] as X509Certificate, ks.getKey(alias, PASS.toCharArray()) as PrivateKey)
    }

    private fun load(store: String) = KeyStore.getInstance("PKCS12").apply { FileInputStream(File(dir, store)).use { load(it, PASS.toCharArray()) } }

    private val a = selfSigned("a.p12", "a", "CN=203.0.113.10", "ip:127.0.0.1,dns:office.example.com")
    private val b = selfSigned("b.p12", "b", "CN=192.0.2.7", "ip:192.0.2.7")

    /** The host's certificate its QR code pins, and the PEM GET /api/devices/ca hands out. */
    val serverA: Server = a
    val pemA: String = String(run("a.p12", "-exportcert", "-alias", "a", "-rfc"))
    /** Another host's certificate, or this host's after its certificate was rotated. */
    val serverB: Server = b
    val pemB: String = String(run("b.p12", "-exportcert", "-alias", "b", "-rfc"))
}
