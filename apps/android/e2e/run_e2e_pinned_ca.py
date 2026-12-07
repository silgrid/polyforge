#!/usr/bin/env python3
"""dev.31 HTTPS-PHONE end to end on a Redroid of its own: a host on an IP address behind the real Caddy front
(apps/workstation/Caddyfile.linux: tls internal, the in-network root.crt listener) and the real V station, paired by
QR code (the app's ZXing decoder) with the CA's pin; the page loads through the pinned CA; 设置 → 主机证书 removes the
trust and the page is refused; a new scan brings it back; a replaced CA (Caddy's data volume removed) is refused.

    python3 -I e2e/run_e2e_pinned_ca.py --work <dir> --prefix <docker name prefix> [--subnet 172.31.231] [--adb-port 15631]
        [--station-port 30141] [--apk <redroid apk>] [--skip-web-build]

Builds nothing Android: the APK is `./gradlew :app:assembleRedroid` WITHOUT -Ppf.testCa (a trusted test CA would make
the system accept Caddy's certificate and the pinned path would never run). Starts and removes only containers, the
network and the volumes named <prefix>-*: Redroid (the pinned image of s0/redroid.sh), Caddy (the image named by
--caddy-image). The station runs on the network's gateway, on the product's port 30141 unless --station-port (or
PF_E2E_STATION_PORT) names another, free one (a station of the machine's own may hold 30141 on every address); then
Caddy gets a copy of Caddyfile.linux forwarding to that port. Exit 0 only if every step passed; writes
<work>/out/{e2e-result.json,shots/*.png,logcat.txt,station.log}. Tickets, credentials and keys are never printed.
"""
import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import signal
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
V = os.path.dirname(ROOT)
PKG = "dev.polyforge.android"
REDROID_IMAGE = "redroid/redroid:15.0.0_64only-latest@sha256:b51bde9cef80f7bd7581148192f2b2f4d41f23c6344cfe88eceeb8ddd67490ee"
CDP_PORT = 9334

ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--prefix", required=True, help="every container, network and volume this run makes starts with it")
ap.add_argument("--subnet", default="172.31.231", help="a free /24 (first three octets): .1 station, .2 Redroid, .10 Caddy")
ap.add_argument("--adb-port", type=int, default=15631)
ap.add_argument("--station-port", type=int, default=int(os.environ.get("PF_E2E_STATION_PORT") or 30141),
                help="the station's port on the gateway (default PF_E2E_STATION_PORT, else the product's 30141)")
ap.add_argument("--caddy-image", default="caddy:2.10.2-alpine")
ap.add_argument("--apk", default=os.path.join(ROOT, "app/build/outputs/apk/redroid/app-redroid.apk"))
ap.add_argument("--skip-web-build", action="store_true")
args = ap.parse_args()
WORK = os.path.abspath(args.work)
OUT = os.path.join(WORK, "out")
SHOTS = os.path.join(OUT, "shots")
os.makedirs(SHOTS, exist_ok=True)
P = args.prefix
NET, REDROID, CADDY, CADDY_DATA, REDROID_DATA = f"{P}-net", f"{P}-redroid", f"{P}-caddy", f"{P}-caddy-data", f"{P}-redroid-data"
GW, DEV_IP, HOST_IP = f"{args.subnet}.1", f"{args.subnet}.2", f"{args.subnet}.10"
ORIGIN = f"https://{HOST_IP}"
ADB = ["adb", "-s", f"127.0.0.1:{args.adb_port}"]
results = []


def log(msg):
    print(f"[e2e-pinned] {msg}", file=sys.stderr, flush=True)


def check(step, ok, detail=""):
    results.append({"step": step, "ok": bool(ok), "detail": detail})
    log(f"{'PASS' if ok else 'FAIL'} {step} {detail}")
    return ok


def run(cmd, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, **kw)


def adb(*a, check_rc=False):
    r = run(ADB + list(a))
    if check_rc and r.returncode != 0:
        raise RuntimeError(f"adb {' '.join(a[:2])}: {r.stderr.strip()}")
    return r.stdout


def hook(*extras):
    """Redroid build only: the non-exported TestHookActivity, started as root."""
    return adb("shell", "su", "0", "am", "start", "-n", f"{PKG}/.TestHookActivity", *extras)


def shot(name):
    with open(os.path.join(SHOTS, f"{name}.png"), "wb") as f:
        f.write(subprocess.run(ADB + ["exec-out", "screencap", "-p"], capture_output=True).stdout)


# ---------------------------------------------------------------- UI (uiautomator)

LAST_XML = [""]


def nodes():
    for _ in range(3):
        adb("shell", "uiautomator", "dump", "/data/local/tmp/ui.xml")
        xml = adb("shell", "cat", "/data/local/tmp/ui.xml")
        LAST_XML[0] = xml
        try:
            return list(ET.fromstring(xml).iter("node"))
        except ET.ParseError:
            time.sleep(0.5)
    return []


def find(text=None, contains=None, desc=None, ns=None):
    for n in ns if ns is not None else nodes():
        if text is not None and n.get("text") != text:
            continue
        if contains is not None and contains not in (n.get("text") or "") + (n.get("content-desc") or ""):
            continue
        if desc is not None and n.get("content-desc") != desc:
            continue
        return n
    return None


def wait_for(timeout=20, **kw):
    end = time.time() + timeout
    while time.time() < end:
        n = find(**kw)
        if n is not None:
            return n
        time.sleep(0.5)
    return None


def tap(n):
    a, b, c, d = map(int, re.findall(r"\d+", n.get("bounds")))
    adb("shell", "input", "tap", str((a + c) // 2), str((b + d) // 2))


def tap_text(text, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        ns = nodes()
        n = find(text=text, ns=ns)
        if n is None:
            n = find(desc=text, ns=ns)
        if n is not None:
            tap(n)
            return
        time.sleep(0.5)
    with open(os.path.join(OUT, "last-ui.xml"), "w") as f:
        f.write(LAST_XML[0])
    raise RuntimeError(f"no view with text {text!r}")


def scroll_to(tries=6, **kw):
    for _ in range(tries):
        n = find(**kw)
        if n is not None:
            return n
        adb("shell", "input", "swipe", "360", "1000", "360", "400", "300")
        time.sleep(0.6)
    return find(**kw)


# ---------------------------------------------------------------- page (DevTools protocol, debuggable build)

def cdp(expr):
    pid = adb("shell", "pidof", PKG).strip()
    if not pid:
        raise RuntimeError("app not running")
    run(ADB + ["forward", f"tcp:{CDP_PORT}", f"localabstract:webview_devtools_remote_{pid}"])
    for _ in range(10):
        r = run(["node", os.path.join(HERE, "cdp.mjs"), str(CDP_PORT), expr])
        if r.returncode == 0:
            return json.loads(r.stdout)
        time.sleep(1)
    raise RuntimeError(f"cdp failed: {r.stderr.strip()[:300]}")


def page_state():
    """The page's login, and a fetch, an EventSource and a download read through the pinned CA."""
    return cdp("""(async () => {
      const auth = await fetch('/api/web-auth', { cache: 'no-store' }).then(r => r.json());
      const sse = await new Promise(done => { const es = new EventSource('/api/stream'); const t = setTimeout(() => { es.close(); done('timeout'); }, 8000);
        es.onopen = () => { clearTimeout(t); es.close(); done('open'); }; es.onerror = () => { clearTimeout(t); es.close(); done('error'); }; });
      const dl = await fetch('/app/', { cache: 'no-store' }).then(r => r.blob()).then(b => b.size).catch(() => -1);
      return { url: location.origin + location.pathname, authenticated: auth.authenticated, device: auth.device?.id ?? null,
        rendered: (document.getElementById('root')?.childElementCount ?? 0) > 0, sse, download: dl };
    })()""")


def wait_page(timeout=60):
    end = time.time() + timeout
    st = None
    while time.time() < end:
        try:
            st = page_state()
            if st["url"] == ORIGIN + "/app/" and st["authenticated"] and st["rendered"]:
                return st
        except Exception as e:  # noqa: BLE001 - page still loading
            st = {"error": str(e)[:200]}
        time.sleep(1)
    return st


# ---------------------------------------------------------------- the host: the V station behind the real Caddy front

class Station:
    def __init__(self):
        self.key = "e2e-key-" + os.urandom(6).hex()
        self.dir = os.path.join(WORK, "station")
        self.proc = None

    def start(self):
        for d in ("state/home", "work"):
            os.makedirs(os.path.join(self.dir, d), exist_ok=True)
        env = {"PATH": os.environ["PATH"], "HOME": os.path.join(self.dir, "state", "home"), "PF_STATION_PASSWORD": self.key,
               "PF_STATION_HOST": GW, "PF_STATION_PORT": str(args.station_port), "PF_STATION_ORIGIN": ORIGIN,
               "PF_STATION_HTTPS_CA_URL": f"http://{HOST_IP}:8079/",
               "PF_STATION_STATE": os.path.join(self.dir, "state"), "PF_STATION_WORKSPACE": os.path.join(self.dir, "work"),
               "PF_STATION_WEB": os.path.join(WORK, "web"), "PF_STATION_PF": os.path.join(WORK, "absent-pf")}
        logf = open(os.path.join(OUT, "station.log"), "a")
        self.proc = subprocess.Popen(["node", "--conditions=source", "--disable-warning=ExperimentalWarning", os.path.join(V, "workstation/service/src.ts")],
                                     env=env, stdout=logf, stderr=logf, cwd=self.dir, start_new_session=True)
        for _ in range(60):
            try:
                if self.call("GET", "/api/web-auth")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.5)
        raise RuntimeError("station did not start")

    def stop(self):
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
        self.proc = None

    def call(self, method, path, body=None, cookie=None):
        """Straight to the station (the gateway), as Caddy forwards: the origin's Host, no TLS."""
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://{GW}:{args.station_port}{path}", data=data, method=method, headers={"host": HOST_IP})
        if data is not None:
            req.add_header("content-type", "application/json")
        if cookie:
            req.add_header("cookie", cookie)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"{}"), r.headers.get_all("set-cookie") or []
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), []

    def pairing(self):
        st, _, cookies = self.call("POST", "/api/web-auth", {"password": self.key})
        assert st == 200, st
        st, body, _ = self.call("POST", "/api/devices/pairing", {}, cookies[0].split(";")[0])
        assert st == 200, (st, body.get("code"))
        return body


def docker(*a, check_rc=True):
    r = run(["docker", *a])
    if check_rc and r.returncode != 0:
        raise RuntimeError(f"docker {a[0]}: {r.stderr.strip()[:300]}")
    return r.stdout.strip()


def caddyfile():
    """The product's Caddyfile.linux; with another --station-port, a copy in the work dir forwarding there."""
    product = os.path.join(V, "workstation/Caddyfile.linux")
    if args.station_port == 30141:
        return product
    text = open(product).read()
    assert text.count("reverse_proxy station:30141\n") == 1, "Caddyfile.linux no longer forwards to station:30141"
    copy = os.path.join(WORK, "Caddyfile.linux")
    with open(copy, "w") as f:
        f.write(text.replace("reverse_proxy station:30141\n", f"reverse_proxy station:{args.station_port}\n"))
    return copy


def caddy_up():
    CREATED.append(("container", CADDY))
    CREATED.append(("volume", CADDY_DATA))
    docker("run", "-d", "--name", CADDY, "--network", NET, "--ip", HOST_IP, "--add-host", f"station:{GW}",
           "-e", f"WORKSTATION_HTTPS_HOST={HOST_IP}", "-e", f"WORKSTATION_PREVIEW_SITE={HOST_IP}:8443",
           "-v", f"{caddyfile()}:/etc/caddy/Caddyfile:ro",
           "-v", f"{CADDY_DATA}:/data", args.caddy_image)
    for _ in range(40):
        if run(["docker", "exec", CADDY, "test", "-f", "/data/caddy/pki/authorities/local/root.crt"]).returncode == 0:
            break
        time.sleep(0.5)
    return docker("exec", CADDY, "cat", "/data/caddy/pki/authorities/local/root.crt")


def caddy_down(drop_ca=False):
    docker("rm", "-f", CADDY, check_rc=False)
    if drop_ca:
        docker("volume", "rm", CADDY_DATA, check_rc=False)


def pin_of(pem):
    der = ssl.PEM_cert_to_DER_cert(pem)
    return base64.urlsafe_b64encode(hashlib.sha256(der).digest()).decode().rstrip("=")


def qr_png(url, name):
    path = os.path.join(WORK, name)
    r = subprocess.run(["node", os.path.join(HERE, "qr-png.mjs"), path], input=url, text=True, capture_output=True)
    assert r.returncode == 0, r.stderr
    return path


def feed_qr(png):
    """Redroid has no camera: the QR image goes through the app's ZXing decoder (TestHookActivity's pf.qrImage)."""
    adb("push", png, "/data/local/tmp/pf-qr.png", check_rc=True)
    out = adb("shell", f"run-as {PKG} sh -c 'mkdir -p files && cp /data/local/tmp/pf-qr.png files/pf-qr.png && echo copied'")
    adb("shell", "rm", "/data/local/tmp/pf-qr.png")
    if "copied" not in out:
        raise RuntimeError(f"QR image not copied into the app: {out.strip()[:200]}")
    hook("--es", "pf.qrImage", "pf-qr.png")


def pair(station, name):
    body = station.pairing()
    png = qr_png(body["url"], f"{name}.png")
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    if wait_for(timeout=15, text="扫码添加") is None:  # the app is up (its files directory exists) before the hook
        back_to_list()
    feed_qr(png)
    return body


# ================================================================ the run

CREATED = []  # what this run made, in order; teardown removes these and nothing else


def setup():
    for kind, name in (("container", REDROID), ("container", CADDY), ("network", NET), ("volume", REDROID_DATA), ("volume", CADDY_DATA)):
        if run(["docker", kind, "inspect", name]).returncode == 0:
            raise RuntimeError(f"{kind} {name} exists already: this run removes only what it made, so it stops here")
    docker("network", "create", "--subnet", f"{args.subnet}.0/24", NET)
    CREATED.append(("network", NET))
    CREATED.append(("volume", REDROID_DATA))
    CREATED.append(("container", REDROID))
    docker("run", "-d", "--name", REDROID, "--privileged", "--network", NET, "--ip", DEV_IP, "-p", f"127.0.0.1:{args.adb_port}:5555",
           "-v", f"{REDROID_DATA}:/data", REDROID_IMAGE, "androidboot.redroid_width=720", "androidboot.redroid_height=1280",
           "androidboot.redroid_dpi=320", "androidboot.redroid_gpu_mode=guest")
    for _ in range(120):
        run(["adb", "connect", f"127.0.0.1:{args.adb_port}"])
        if adb("shell", "getprop", "sys.boot_completed").strip() == "1":
            break
        time.sleep(2)
    else:
        raise RuntimeError("Redroid did not boot")


def teardown():
    run(["adb", "disconnect", f"127.0.0.1:{args.adb_port}"])
    order = {"container": 0, "network": 1, "volume": 2}
    for kind, name in sorted(dict.fromkeys(CREATED), key=lambda c: order[c[0]]):
        run(["docker", "rm", "-f", name] if kind == "container" else ["docker", kind, "rm", name])


def steps(station):
    adb("install", "-r", args.apk, check_rc=True)
    adb("logcat", "-c")

    ca = caddy_up()
    body = pair(station, "qr1")
    m = re.match(r"^https://[0-9.]+/app/pair#v1\.[A-Za-z0-9_-]{43}\.([A-Za-z0-9_-]{43})$", body["url"])
    check("01 the code carries the pin of Caddy's root certificate", m is not None and m.group(1) == pin_of(ca),
          f"caFingerprint={'yes' if body.get('caFingerprint') else 'no'}")
    check("02 the confirm screen says the host signs its HTTPS itself", wait_for(contains="这台主机用它自己签发的 HTTPS 证书") is not None)
    shot("02-confirm-pinned")
    tap_text("添加")
    st = wait_page()
    check("03 the page loads through the pinned CA: logged in, a fetch, an EventSource and a download read",
          isinstance(st, dict) and st.get("authenticated") and st.get("sse") == "open" and (st.get("download") or 0) > 0, json.dumps(st)[:300])
    shot("03-page")

    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    back_to_list()
    tap_text("设置")
    row = scroll_to(desc=f"pinned-ca-{ORIGIN}")
    check("04 设置 → 主机证书 lists the host", row is not None)
    shot("04-settings-pinned")
    tap_text("移除信任")
    tap_text("移除信任")  # the dialog's button
    time.sleep(1)
    check("05 the trust is removed: 设置 → 主机证书 no longer lists the host", find(desc=f"pinned-ca-{ORIGIN}") is None)
    back_to_list()
    tap(wait_for(desc=f"host-{ORIGIN}"))
    check("06 without the trust the host is refused with a way that works", wait_for(timeout=40, contains="二维码带证书指纹") is not None)
    shot("06-refused-untrusted")

    paired = len(re.findall(r"paired with ", adb("logcat", "-d", "-s", "PF-SHELL")))
    pair(station, "qr2")
    tap_text("添加", timeout=20)
    end = time.time() + 40
    while time.time() < end and len(re.findall(r"paired with ", adb("logcat", "-d", "-s", "PF-SHELL"))) <= paired:
        time.sleep(1)
    shot("07-repaired")
    st = wait_page()
    check("07 a new scan brings it back (paired again, page logged in)",
          len(re.findall(r"paired with ", adb("logcat", "-d", "-s", "PF-SHELL"))) > paired and isinstance(st, dict) and st.get("authenticated"),
          json.dumps(st)[:200])

    log("replace the host's CA: Caddy's data volume goes")
    caddy_down(drop_ca=True)
    ca2 = caddy_up()
    check("08 Caddy has a new CA", pin_of(ca2) != pin_of(ca))
    adb("shell", "am", "force-stop", PKG)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    found = wait_for(timeout=60, contains="证书换了")
    if found is None:
        back_to_list()
        n = wait_for(desc=f"host-{ORIGIN}")
        if n is not None:
            tap(n)
        found = wait_for(timeout=40, contains="证书换了")
    check("09 a replaced CA is refused: 「主机的 HTTPS 证书换了」", found is not None)
    shot("09-refused-other-ca")


def back_to_list():
    """The page's own way (the bridge's openHostList, as its host menu's 「添加主机…」), else 「返回主机列表」 or back."""
    if find(text="扫码添加") is not None:
        return
    try:
        cdp("(() => { window.polyforgeClient?.openHostList?.(); return true; })()")
    except Exception:  # noqa: BLE001 - no page shown (an error screen): the buttons below
        pass
    if wait_for(timeout=5, text="扫码添加") is not None:
        return
    for _ in range(6):
        ns = nodes()
        if find(text="扫码添加", ns=ns) is not None:
            return
        n = find(text="主机列表", ns=ns)
        if n is None:
            n = find(text="返回主机列表", ns=ns)
        if n is not None:
            tap(n)
        else:
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
        time.sleep(1)


def main():
    if not args.skip_web_build or not os.path.isdir(os.path.join(WORK, "web")):
        log("build the host page (client vite web build) into the work dir")
        r = run(["npx", "vite", "build", "--config", "vite.web.config.ts", "--outDir", os.path.join(WORK, "web"), "--emptyOutDir"],
                cwd=os.path.join(V, "client"))
        assert r.returncode == 0, r.stderr[-2000:]
    shutil.rmtree(os.path.join(WORK, "station"), ignore_errors=True)
    station = Station()
    try:
        setup()
        station.start()
        steps(station)
    except Exception as e:  # noqa: BLE001
        check("unexpected", False, f"{type(e).__name__}: {e}")
        shot("zz-failure")
    finally:
        with open(os.path.join(OUT, "logcat.txt"), "w") as f:
            f.write(adb("logcat", "-d", "-s", "PF-SHELL", "AndroidRuntime", "chromium"))
        station.stop()
        run(ADB + ["forward", "--remove", f"tcp:{CDP_PORT}"])
        teardown()
    with open(os.path.join(OUT, "e2e-result.json"), "w") as f:
        json.dump({"passed": sum(r["ok"] for r in results), "failed": sum(not r["ok"] for r in results), "steps": results}, f, indent=2, ensure_ascii=False)
    failed = [r for r in results if not r["ok"]]
    log(f"done: {len(results) - len(failed)} passed, {len(failed)} failed → {OUT}")
    return 1 if failed or not results else 0


if __name__ == "__main__":
    sys.exit(main())
