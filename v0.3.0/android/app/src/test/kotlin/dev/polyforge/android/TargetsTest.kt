package dev.polyforge.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TargetsTest {
    @Test fun parsesHttpAndHttpsWithDefaultPorts() {
        assertEquals(Targets.Target("http", "34.84.200.247", 30080), Targets.parse("http://34.84.200.247:30080/app/"))
        assertEquals("host.tail1.ts.net:443", Targets.parse("https://Host.tail1.ts.net/app/")!!.hostPort)
        assertEquals("tshost.tse2e.test:80", Targets.parse("http://tshost.tse2e.test/")!!.hostPort)
        assertEquals("[fd7a:115c:a1e0::1]:80", Targets.parse("http://[fd7a:115c:a1e0::1]/")!!.hostPort)
    }

    @Test fun rejectsOtherSchemesAndUserInfo() {
        assertNull(Targets.parse("file:///etc/hosts"))
        assertNull(Targets.parse("http://user:pw@host/"))
        assertNull(Targets.parse(""))
        assertNull(Targets.parse("javascript:alert(1)"))
    }

    @Test fun classifiesTailnet() {
        assertTrue(Targets.isTailnet(Targets.parse("https://h.tail1.ts.net/")!!))
        assertTrue(Targets.isTailnet(Targets.parse("http://100.64.0.1:80/")!!))
        assertTrue(Targets.isTailnet(Targets.parse("http://100.127.255.1/")!!))
        assertFalse(Targets.isTailnet(Targets.parse("http://100.128.0.1/")!!))
        assertFalse(Targets.isTailnet(Targets.parse("http://34.84.200.247:30080/")!!))
        assertTrue(Targets.isTailnet(Targets.parse("http://tshost.tse2e.test/")!!, listOf(".tse2e.test")))
    }

    @Test fun originAndAllowlist() {
        assertEquals("https://h.ts.net", Targets.parse("https://h.ts.net:443/x")!!.origin)
        assertEquals("http://1.2.3.4:8080", Targets.parse("http://1.2.3.4:8080/")!!.origin)
        val l = listOf(Targets.parse("http://a.ts.net/")!!, Targets.parse("https://a.ts.net/")!!, Targets.parse("http://a.ts.net/x")!!)
        assertEquals("a.ts.net:80,a.ts.net:443", Targets.allowlist(l))
    }
}
