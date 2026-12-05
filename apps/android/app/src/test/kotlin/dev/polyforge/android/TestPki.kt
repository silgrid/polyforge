package dev.polyforge.android

import java.io.File
import java.io.FileInputStream
import java.nio.file.Files
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit

/**
 * Throwaway certificates for the pinned-CA tests, made with the JDK's keytool in a temporary directory (deleted at exit):
 * two CAs as Caddy's internal one is (EC P-256 root, CA:TRUE pathlen 1, an intermediate under it), server certificates
 * under each intermediate for 127.0.0.1, one for another address, one for a DNS name. Nothing is kept in the repository.
 */
object TestPki {
    class Server(val leaf: X509Certificate, val intermediate: X509Certificate, val key: PrivateKey) {
        /** What Caddy sends: its own certificate, then the intermediate (never the root). */
        val chain get() = listOf(leaf, intermediate)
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

    private fun ec(store: String, alias: String, dn: String, vararg extra: String) =
        run(store, "-genkeypair", "-alias", alias, "-keyalg", "EC", "-groupname", "secp256r1", "-dname", dn, *extra)

    /** `alias`'s CSR signed by `issuer`, imported back with its chain (`chainPem`: the issuer's chain, PEM). */
    private fun sign(store: String, alias: String, issuer: String, chainPem: ByteArray, vararg ext: String): ByteArray {
        val cert = run(store, "-gencert", "-alias", issuer, "-rfc", *ext, input = run(store, "-certreq", "-alias", alias))
        run(store, "-importcert", "-alias", alias, "-noprompt", input = cert + chainPem)
        return cert
    }

    private fun authority(name: String, store: String): Triple<KeyStore, ByteArray, ByteArray> {
        ec(store, "root", "CN=$name Root", "-validity", "3650", "-startdate", "-1d", "-ext", "BC:c=ca:true,pathlen:1", "-ext", "KU:c=keyCertSign,cRLSign")
        val root = run(store, "-exportcert", "-alias", "root", "-rfc")
        ec(store, "int", "CN=$name Intermediate")
        val int = sign(store, "int", "root", root, "-validity", "7", "-startdate", "-1d", "-ext", "BC:c=ca:true,pathlen:0", "-ext", "KU:c=keyCertSign,cRLSign")
        return Triple(load(store), root, int)
    }

    private fun server(store: String, alias: String, san: String, chain: ByteArray): Server {
        ec(store, alias, "CN=leaf")
        sign(store, alias, "int", chain, "-validity", "2", "-startdate", "-1d", "-ext", "SAN:c=$san", "-ext", "EKU=serverAuth", "-ext", "KU=digitalSignature")
        val ks = load(store)
        val c = ks.getCertificateChain(alias)
        return Server(c[0] as X509Certificate, c[1] as X509Certificate, ks.getKey(alias, PASS.toCharArray()) as PrivateKey)
    }

    private fun load(store: String) = KeyStore.getInstance("PKCS12").apply { FileInputStream(File(dir, store)).use { load(it, PASS.toCharArray()) } }

    private val a = authority("Test A", "a.p12")
    private val b = authority("Test B", "b.p12")

    /** The CA a host's QR code pins. */
    val caA: X509Certificate = a.first.getCertificate("root") as X509Certificate
    val caPemA: String = String(a.second)
    /** Another host's CA, or this host's after its Caddy volume was replaced. */
    val caB: X509Certificate = b.first.getCertificate("root") as X509Certificate
    val caPemB: String = String(b.second)

    val serverA: Server = server("a.p12", "ip", "ip:127.0.0.1", a.third + a.second)
    val serverAOtherIp: Server = server("a.p12", "otherip", "ip:192.0.2.7", a.third + a.second)
    val serverAName: Server = server("a.p12", "name", "dns:office.example.com", a.third + a.second)
    val serverB: Server = server("b.p12", "ip", "ip:127.0.0.1", b.third + b.second)
}
