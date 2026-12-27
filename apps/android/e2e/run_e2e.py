#!/usr/bin/env python3
"""S5/S6 end to end on the local Redroid (x86_64 redroid build) against two real local stations (the V service,
throwaway state, two ports on one IP): QR pairing through the app's ZXing decoder, camera permission states, used
ticket, manual entry with the cleartext confirmation, same-IP/different-port switching without a device login (each
host's own pi_web_session_<port>), back button, a preview (/preview/<port>/ of a dev server beside the station) in the
app's preview screen, re-auth after a lost login (no page reload), revocation, removal on the phone, file chooser, cold
start into the last host.

    python3 -I e2e/run_e2e.py --work <dir> [--apk <redroid apk>] [--skip-web-build]

Needs: s0/redroid.sh up (container pf286-d26-redroid, adb on 127.0.0.1:15555), Node 24, the toolchain env
(~/.local/pf286-android-env.sh) for adb. Stations listen on the Redroid network's gateway 172.31.226.1 only. Another lab
(s0/redroid.sh with REDROID_PREFIX, REDROID_NET and ADB_PORT) is named by the same three variables: PF_REDROID_PREFIX,
PF_REDROID_NET (the /24's first three octets) and ADB_PORT; PF_E2E_CDP_PORT moves the DevTools forward (default 9333).
Exit 0 only if every step passed. Writes <work>/out/{e2e-result.json,shots/*.png,logcat.txt,station-*.log}.
Tickets, credentials, keys and cookie values are never printed.
"""
import argparse
import json
import os
import re
import shutil
import signal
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
# The Redroid lab (s0/redroid.sh): its container name prefix, its /24 and adb's loopback port — the dev.26 lab's by default.
PREFIX = os.environ.get("PF_REDROID_PREFIX", "pf286-d26-redroid")
NET_BASE = os.environ.get("PF_REDROID_NET", "172.31.226")
SERIAL = f"127.0.0.1:{os.environ.get('ADB_PORT', '15555')}"
ADB = ["adb", "-s", SERIAL]
GW = f"{NET_BASE}.1"
CDP_PORT = int(os.environ.get("PF_E2E_CDP_PORT", "9333"))
VERSION = "0.3.0-rc.2"

ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--apk", default=os.path.join(ROOT, "app/build/outputs/apk/redroid/app-redroid.apk"))
ap.add_argument("--skip-web-build", action="store_true")
args = ap.parse_args()
WORK = os.path.abspath(args.work)
OUT = os.path.join(WORK, "out")
SHOTS = os.path.join(OUT, "shots")
os.makedirs(SHOTS, exist_ok=True)
results = []


def log(msg):
    print(f"[e2e] {msg}", file=sys.stderr, flush=True)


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
    """Redroid build only: E2E commands go to the non-exported TestHookActivity, started as root (TESTA/AND4 fix)."""
    if os.environ.get("PF_LEGACY_HOOKS") == "1":  # dev.26 and older APKs (evidence runs): extras on the launcher
        return adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity", *extras)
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


def center(n):
    a, b, c, d = map(int, re.findall(r"\d+", n.get("bounds")))
    return (a + c) // 2, (b + d) // 2


def find(text=None, contains=None, desc=None, rid=None, ns=None):
    for n in ns if ns is not None else nodes():
        if text is not None and n.get("text") != text:
            continue
        if contains is not None and contains not in (n.get("text") or "") + (n.get("content-desc") or ""):
            continue
        if desc is not None and n.get("content-desc") != desc:
            continue
        if rid is not None and n.get("resource-id") != rid:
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
    x, y = center(n)
    adb("shell", "input", "tap", str(x), str(y))


def tap_text(text, timeout=15):
    """A view by its text, or by its label (icon buttons such as the host list's 设置 carry it as content description)."""
    end = time.time() + timeout
    while time.time() < end:
        ns = nodes()
        n = find(text=text, ns=ns)
        if n is None:  # (an ElementTree leaf is falsy: no `or` here)
            n = find(desc=text, ns=ns)
        if n is not None:
            tap(n)
            return
        time.sleep(0.5)
    with open(os.path.join(OUT, "last-ui.xml"), "w") as f:
        f.write(LAST_XML[0])
    raise RuntimeError(f"no view with text {text!r}")


def scroll_to(timeout=6, **kw):
    """Swipes a scrolling page up until a view matches (settings: 关于 is below the fold)."""
    for _ in range(timeout):
        n = find(**kw)
        if n is not None:
            return n
        adb("shell", "input", "swipe", "540", "1800", "540", "700", "300")
        time.sleep(0.6)
    return find(**kw)


def long_press(n):
    x, y = center(n)
    adb("shell", "input", "swipe", str(x), str(y), str(x), str(y), "900")


def back():
    adb("shell", "input", "keyevent", "KEYCODE_BACK")


# ---------------------------------------------------------------- logcat

def lc():
    return adb("logcat", "-d", "-s", "PF-SHELL")


def wait_log(pattern, timeout=30, since=0):
    end = time.time() + timeout
    while time.time() < end:
        lines = lc().splitlines()[since:]
        for ln in lines:
            if re.search(pattern, ln):
                return ln
        time.sleep(0.5)
    return None


def log_mark():
    return len(lc().splitlines())


# ---------------------------------------------------------------- page (DevTools protocol, debuggable build)

def cdp(expr, gesture=False):
    pid = adb("shell", "pidof", PKG).strip()
    if not pid:
        raise RuntimeError("app not running")
    run(["adb", "-s", SERIAL, "forward", f"tcp:{CDP_PORT}", f"localabstract:webview_devtools_remote_{pid}"])
    cmd = ["node", os.path.join(HERE, "cdp.mjs"), str(CDP_PORT), expr] + (["--gesture"] if gesture else [])
    for _ in range(10):
        r = run(cmd)
        if r.returncode == 0:
            return json.loads(r.stdout)
        time.sleep(1)
    raise RuntimeError(f"cdp failed: {r.stderr.strip()[:300]}")


def page_state():
    return cdp("""(async () => {
      const auth = await fetch('/api/web-auth').then(r => r.json());
      return { url: location.origin + location.pathname, shell: document.documentElement.dataset.shell ?? null,
        platform: window.polyforgeClient?.platform ?? null, version: window.polyforgeClient?.version ?? null,
        ua: navigator.userAgent.includes('PolyforgeAndroid/'), authenticated: auth.authenticated, device: auth.device?.id ?? null,
        marker: window.__pfMarker ?? null, rendered: (document.getElementById('root')?.childElementCount ?? 0) > 0,
        text: document.body.innerText.slice(0, 400) };
    })()""")


def wait_page(origin, timeout=40):
    end = time.time() + timeout
    st = None
    while time.time() < end:
        try:
            st = page_state()
            if st["url"] == origin + "/app/" and st["authenticated"] and st["rendered"]:
                return st
        except Exception as e:  # noqa: BLE001 - page still loading
            st = {"error": str(e)[:200]}
        time.sleep(1)
    return st


# ---------------------------------------------------------------- stations (the real V service)

class Station:
    def __init__(self, name, port, key):
        self.name, self.port, self.key = name, port, key
        self.origin = f"http://{GW}:{port}"
        self.dir = os.path.join(WORK, f"station-{name}")
        self.proc = None
        self.cookie = None

    def start(self):
        for d in ("state/home", "work"):
            os.makedirs(os.path.join(self.dir, d), exist_ok=True)
        # HOME inside the state directory, as in the image (station-preflight.ts).
        env = {"PATH": os.environ["PATH"], "HOME": os.path.join(self.dir, "state", "home"), "PF_STATION_PASSWORD": self.key,
               "PF_STATION_HOST": GW, "PF_STATION_PORT": str(self.port), "PF_STATION_ORIGIN": self.origin,
               "PF_STATION_STATE": os.path.join(self.dir, "state"), "PF_STATION_WORKSPACE": os.path.join(self.dir, "work"),
               "PF_STATION_WEB": os.path.join(WORK, "web"), "PF_STATION_PF": os.path.join(WORK, "absent-pf")}
        logf = open(os.path.join(OUT, f"station-{self.name}.log"), "a")
        self.proc = subprocess.Popen(["node", "--disable-warning=ExperimentalWarning", "--conditions=source", os.path.join(V, "station/src/src.ts")],
                                     env=env, stdout=logf, stderr=logf, cwd=self.dir, start_new_session=True)
        for _ in range(60):
            try:
                if self.call("GET", "/api/web-auth")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"station {self.name} did not start")

    def stop(self):
        if self.proc and self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
        self.proc = None

    def call(self, method, path, body=None, cookie=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.origin + path, data=data, method=method)
        if data is not None:
            req.add_header("content-type", "application/json")
        if cookie:
            req.add_header("cookie", cookie)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"{}"), r.headers.get_all("set-cookie") or []
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), []

    def owner(self):
        """The owner's browser session (host key), as the settings page has it."""
        st, _, cookies = self.call("POST", "/api/web-auth", {"password": self.key})
        assert st == 200, st
        self.cookie = cookies[0].split(";")[0]
        return self.cookie

    def pairing_url(self):
        st, body, _ = self.call("POST", "/api/devices/pairing", {}, self.owner())
        assert st == 200, (st, body.get("code"))
        return body["url"]

    def devices(self):
        st, body, _ = self.call("GET", "/api/devices", cookie=self.owner())
        return body.get("devices", [])

    def remove_device(self, dev_id):
        return self.call("DELETE", f"/api/devices/{dev_id}", cookie=self.owner())[0]


def qr_png(url, name):
    path = os.path.join(WORK, name)
    r = subprocess.run(["node", os.path.join(HERE, "qr-png.mjs"), path], input=url, text=True, capture_output=True)
    assert r.returncode == 0, r.stderr
    return path


def feed_qr(png):
    """Redroid has no camera: the QR image goes through the app's ZXing decoder (debug hook, MainActivity.debugHook)."""
    adb("push", png, "/data/local/tmp/pf-qr.png", check_rc=True)
    adb("shell", f"run-as {PKG} sh -c 'cp /data/local/tmp/pf-qr.png files/pf-qr.png'")
    adb("shell", "rm", "/data/local/tmp/pf-qr.png")
    hook("--es", "pf.qrImage", "pf-qr.png")


def top_activity():
    out = adb("shell", "dumpsys", "activity", "activities")
    m = re.search(r"topResumedActivity=.*?\{[^}]*\s(\S+/\S+)", out) or re.search(r"mResumedActivity: .*?\s(\S+/\S+)", out)
    return m.group(1) if m else ""


# ================================================================ the run

def main():
    if not args.skip_web_build or not os.path.isdir(os.path.join(WORK, "web")):
        log("build the host page (client vite web build) into the work dir")
        r = run(["npx", "vite", "build", "--config", "vite.web.config.ts", "--outDir", os.path.join(WORK, "web"), "--emptyOutDir"],
                cwd=os.path.join(V, "desktop"))
        assert r.returncode == 0, r.stderr[-2000:]
    for name in ("station-a", "station-b"):
        shutil.rmtree(os.path.join(WORK, name), ignore_errors=True)
    a = Station("a", 30190, "e2e-key-a-" + os.urandom(6).hex())
    b = Station("b", 30191, "e2e-key-b-" + os.urandom(6).hex())
    a.start(); b.start()
    try:
        steps(a, b)
    except Exception as e:  # noqa: BLE001
        check("unexpected", False, f"{type(e).__name__}: {e}")
        shot("zz-failure")
    finally:
        with open(os.path.join(OUT, "logcat.txt"), "w") as f:
            f.write(adb("logcat", "-d", "-s", "PF-SHELL", "AndroidRuntime", "chromium"))
        a.stop(); b.stop()
        run(["adb", "-s", SERIAL, "forward", "--remove", f"tcp:{CDP_PORT}"])
    with open(os.path.join(OUT, "e2e-result.json"), "w") as f:
        json.dump({"passed": sum(r["ok"] for r in results), "failed": sum(not r["ok"] for r in results), "steps": results}, f, indent=2, ensure_ascii=False)
    failed = [r for r in results if not r["ok"]]
    log(f"done: {len(results) - len(failed)} passed, {len(failed)} failed → {OUT}")
    return 1 if failed or not results else 0


def steps(a, b):
    log("fresh install")
    adb("uninstall", PKG)
    time.sleep(3)  # Android removes the old app's task late, and would kill the new app's first process with it
    adb("install", args.apk, check_rc=True)
    adb("shell", "pm", "grant", PKG, "android.permission.POST_NOTIFICATIONS")  # else its dialog covers the first screen
    adb("logcat", "-c")
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    check("01 empty host list", wait_for(text="还没有主机") is not None)
    shot("01-empty")
    tap_text("设置")
    mode = wait_for(text="使用手机上的 Tailscale App")
    embedded = find(text="内置（推荐）")
    sel = find(desc="ts-mode-embedded")
    check("01b settings: 「内置（推荐）」 is offered as the default, 「使用手机上的 Tailscale App」 as the fallback (A20 = go, S9)",
          mode is not None and embedded is not None and sel is not None and scroll_to(contains=VERSION) is not None)
    shot("01b-settings")
    back()

    # -- camera permission: denied, then granted on a device whose camera does not open
    tap_text("扫码添加")
    deny = wait_for(15, rid="com.android.permissioncontroller:id/permission_deny_button")
    check("02 camera permission asked on 扫码添加", deny is not None)
    shot("02-camera-permission")
    if deny is not None:
        tap(deny)
    check("03 denied state offers image/manual", wait_for(text="没有相机权限") is not None and find(text="从图片识别") is not None)
    shot("03-camera-denied")
    back()
    adb("shell", "pm", "grant", PKG, "android.permission.CAMERA")
    tap_text("扫码添加")
    n = wait_for(15, contains="相机打不开")
    if n is None:
        n = wait_for(2, contains="没有可用的相机")
    check("04 granted, camera unusable on Redroid: says so", n is not None, (n.get("text") if n is not None else ""))
    shot("04-camera-unusable")
    back()

    # -- QR pairing with host A
    url_a = a.pairing_url()
    png_a = qr_png(url_a, "qr-a.png")
    feed_qr(png_a)
    ok = wait_for(text=a.origin) is not None and find(contains="只扫你自己主机设置页里的码") is not None
    check("05 confirm page: origin + own-code warning + cleartext note", ok and find(contains="明文连接：主机密钥") is not None)
    shot("05-confirm-a")
    mark = log_mark()
    tap_text("添加")
    st = wait_page(a.origin)
    check("06 paired: page of A loads signed in", st and st.get("authenticated") and st.get("url") == a.origin + "/app/", json.dumps({k: st.get(k) for k in ("url", "authenticated")}) if st else "")
    check("06b bridge + UA on the page", st and st.get("platform") == "android" and st.get("shell") == "android" and st.get("ua") and st.get("version") == VERSION,
          json.dumps({k: st.get(k) for k in ("platform", "shell", "ua", "version")}) if st else "")
    devs = a.devices()
    check("06c host lists the phone (android) and the page's session is its device", len(devs) == 1 and devs[0]["platform"] == "android" and st and st.get("device") == devs[0]["id"],
          json.dumps([{k: d[k] for k in ("name", "platform")} for d in devs], ensure_ascii=False))
    check("06d page took the back button (AS3 onBack)", wait_log("page took the back button", 15, mark) is not None)
    time.sleep(2)
    shot("06-host-a")
    dev_a = devs[0]["id"] if devs else None

    # -- the same QR again: used ticket
    feed_qr(png_a)
    wait_for(text=a.origin)
    tap_text("添加")
    n = wait_for(20, contains="二维码已失效")
    check("07 used ticket: pairing-invalid sentence", n is not None)
    shot("07-used-ticket")
    tap_text("取消")
    row = wait_for(desc=f"host-{a.origin}")
    check("08 list row with 明文 badge", row is not None and find(desc="badge-明文") is not None)
    shot("08-list-a")

    # -- manual entry for host B (same IP, other port), cleartext confirmation
    tap_text("手动填写")
    tap(wait_for(desc="manual-address")); adb("shell", "input", "text", f"{GW}:{b.port}")
    tap(wait_for(desc="manual-key")); adb("shell", "input", "text", b.key)
    adb("shell", "input", "keyevent", "KEYCODE_ESCAPE")
    time.sleep(1)
    shot("09a-manual")
    tap_text("添加")
    check("09 cleartext confirmation before a http host", wait_for(text="明文连接") is not None and find(contains=b.origin) is not None)
    shot("09b-cleartext-dialog")
    tap_text("继续")
    st = wait_page(b.origin)
    devs_b = b.devices()
    check("10 manual entry paired B and loads it", st and st.get("authenticated") and len(devs_b) == 1 and st.get("device") == devs_b[0]["id"])
    shot("10-host-b")

    # -- back button on B (2 hosts): the page closes its layers first (here its drawer), then the host list
    mark = log_mark()
    cdp("document.querySelector('.shell-mobile-nav').click(); 1", gesture=True)
    time.sleep(1)
    drawer_open = cdp("document.querySelector('.shell-mobile-nav').getAttribute('aria-expanded')") == "true"
    shot("11a-drawer-open")
    back()
    handled = wait_log("back: page handled it", 5, mark)
    time.sleep(0.8)
    drawer_closed = cdp("document.querySelector('.shell-mobile-nav').getAttribute('aria-expanded')") == "false"
    m2 = log_mark()
    back()
    to_list = wait_log("back: host list", 5, m2)
    check("11 back: page closes its drawer first, then the host list", drawer_open and handled and drawer_closed and to_list and wait_for(text="扫码添加") is not None,
          json.dumps({"drawerOpen": drawer_open, "pageHandled": bool(handled), "drawerClosed": drawer_closed, "hostList": bool(to_list)}))
    time.sleep(1)
    shot("11b-back-to-list")

    # -- switching A ↔ B on one IP: each login is also kept under pi_web_session_<port>, the name the host
    #    reads first, so neither host takes the other's login: the switches need no device login at all
    good = True
    mark = log_mark()
    for s in (a, b, a):
        if find(desc=f"host-{s.origin}") is None:
            back(); time.sleep(1)
        tap(wait_for(desc=f"host-{s.origin}"))
        st = wait_page(s.origin)
        dev = [d["id"] for d in s.devices()]
        good &= bool(st and st.get("authenticated") and st.get("device") in dev)
        log(f"switched to {s.name}: authenticated={st and st.get('authenticated')}")
        back_to_list()
    check("12 switch A→B→A on one IP stays signed in", good)
    ls = lc().splitlines()[mark:]
    held = sum("open: the host's own login is still in the WebView" in ln for ln in ls)
    stored = sum("cookie stored for" in ln for ln in ls)
    check("12b A→B→A on one IP: no device login, each host's own login is still in the WebView (B21)", held == 3 and stored == 0,
          json.dumps({"opensWithoutLogin": held, "cookiesStored": stored}))

    # -- cold start: straight into the last opened host (A)
    adb("shell", "am", "force-stop", PKG)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    st = wait_page(a.origin)
    check("13 cold start opens the last host", st and st.get("authenticated"))
    shot("13-cold-start-a")

    # -- a preview: the page's /preview/<port>/ link opens in the app's preview screen with A's login, not in a
    #    Custom Tab; back returns to A's page as it was
    preview_step(a)

    # -- re-auth after a lost login: A restarts without its session file; the page keeps running
    cdp("window.__pfMarker = 'kept'; 1")
    a.stop()
    os.remove(os.path.join(a.dir, "state", "auth-sessions.json"))
    mark = log_mark()
    a.start()
    ln = wait_log("reauth ok", 60, mark)
    st = page_state()
    started = [l for l in lc().splitlines()[mark:] if "page started" in l]
    check("14 401 → bridge reauth → device login, no reload", ln is not None and st.get("authenticated") and st.get("marker") == "kept" and not started,
          json.dumps({"reauth": ln is not None, "authenticated": st.get("authenticated"), "marker": st.get("marker"), "reloads": len(started)}))
    shot("14-after-reauth")

    # -- file chooser (onShowFileChooser): the throwaway station has no harness, so no session composer; inputs like
    #    the composer's (SessionAttachments.tsx: <input type=file multiple>) are clicked with a user gesture. The image
    #    one picks a real photo through the system photo picker; the document one is cancelled.
    pic = qr_png("polyforge upload test", "upload-test.png")
    adb("push", pic, "/sdcard/Pictures/pf-upload-test.png", check_rc=True)
    adb("shell", "content", "call", "--method", "scan_volume", "--uri", "content://media", "--arg", "external_primary")
    add_input = "(() => {{ const i = document.createElement('input'); i.type = 'file'; i.multiple = true; i.accept = '{}'; document.body.append(i); i.click(); return 1; }})()"
    last_files = "(() => { const i = [...document.querySelectorAll('input[type=file]')].pop(); const r = [...(i.files ?? [])].map(f => ({ name: f.name, type: f.type, size: f.size })); i.remove(); return r; })()"
    mark = log_mark()
    cdp(add_input.format("image/*"), gesture=True)
    picker = wait_log("file chooser: Images multiple=true", 10, mark)
    time.sleep(3)
    shot("15a-photo-picker")
    top = top_activity()
    check("15 image input → system photo picker", picker is not None and "photopicker" in top.lower(), f"top={top}")
    ns = nodes()
    item = next((n for n in ns if (n.get("content-desc") or "").lower().startswith(("photo", "image", "media"))), None)
    if item is not None:
        tap(item); time.sleep(1.5)
        shot("15b-photo-selected")
        add = wait_for(8, contains="Add (")
        if add is not None:
            tap(add)
    time.sleep(2)
    files = cdp(last_files)
    check("15b picked photo reaches the page's input", isinstance(files, list) and len(files) == 1 and files[0]["type"].startswith("image/") and files[0]["size"] > 0,
          json.dumps(files))
    mark = log_mark()
    cdp(add_input.format(""), gesture=True)
    picker = wait_log("file chooser: Documents multiple=true", 10, mark)
    time.sleep(3)
    shot("15c-document-picker")
    top = top_activity()
    check("15c other input → document picker", picker is not None and "documentsui" in top, f"top={top}")
    back(); time.sleep(1.5)
    files = cdp(last_files)
    check("15d cancelled picker hands back no file, page shown again", files == [] and PKG in top_activity(), json.dumps(files))
    adb("shell", "rm", "/sdcard/Pictures/pf-upload-test.png")

    # -- revocation: the owner removes the phone on A; the next request's reauth gets device-invalid
    mark = log_mark()
    status = a.remove_device(dev_a)
    ln = wait_log("device revoked by", 60, mark)
    n = wait_for(20, text="已被主机移除")
    check("16 removed on the host → dialog, credential gone", status == 200 and ln is not None and n is not None
          and find(contains="此设备已被主机移除，请重新扫码") is not None)
    shot("16-revoked-dialog")
    creds = adb("shell", f"run-as {PKG} ls no_backup")
    check("16b credential file deleted", "cred-" in creds and creds.count("cred-") == 1, creds.strip().replace("\n", " "))
    tap_text("返回主机列表")
    check("17 list marks A 已被移除", wait_for(desc="badge-已被移除") is not None)
    shot("17-list-revoked")

    # -- remove A on the phone, open B as the only host: back goes to the background
    long_press(wait_for(desc=f"host-{a.origin}"))
    tap_text("移除此主机")
    tap_text("移除")
    check("18 A removed from the phone", wait_for(contains=f"已移除 {a.origin}") is not None and find(desc=f"host-{a.origin}") is None)
    tap(wait_for(desc=f"host-{b.origin}"))
    wait_page(b.origin)
    mark = log_mark()
    back()
    hint = wait_for(5, desc="exit-hint")
    back()  # at once: the second press counts within EXIT_HINT_MS (2.5 s), which a screenshot and a log read here outlasted
    check("19a one host: first back offers 主机列表 (exit hint)", hint is not None and wait_log("back: exit hint", 2, mark) is not None)
    time.sleep(1.5)
    check("19 one host: second back goes to the background", wait_log("back: to background", 3, mark) is not None and PKG not in top_activity())
    shot("19-background")

    # -- 移除此主机 for B tells the host
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    time.sleep(2)
    back()
    tap_text("主机列表")
    long_press(wait_for(desc=f"host-{b.origin}"))
    tap_text("移除此主机")
    tap_text("移除")
    wait_for(contains=f"已移除 {b.origin}")
    check("20 phone-side removal deletes the device on the host", b.devices() == [] and wait_for(text="还没有主机") is not None)
    shot("20-empty-again")

    # -- nothing secret in the app's log
    text = adb("logcat", "-d")
    secrets = [url_a.split("#v1.")[1], a.key, b.key]
    check("21 no ticket, host key or cookie value in logcat", not any(x in text for x in secrets) and "pi_web_session=" not in text)


class DevServer:
    """A dev server inside the host, as an agent would start one (station preview.ts forwards /preview/<port>/ to it):
    loopback only, the e2e's own user (the station's), a free port; records each request's path and whether it carried
    the host's login cookie (the station strips it)."""

    def __init__(self):
        import http.server
        import threading
        seen = self.seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - http.server's name
                seen.append({"path": self.path, "hostCookie": "pi_web_session" in (self.headers.get("cookie") or "")})
                body = b"<!doctype html><title>pf preview</title><h1>pf preview ok</h1>"
                self.send_response(200)
                self.send_header("content-type", "text/html; charset=utf-8")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def preview_step(a):
    dev = DevServer()
    try:
        path = f"/preview/{dev.port}/"
        cdp("window.__pfMarker = 'before-preview'; 1")
        mark = log_mark()
        # PreviewDialog.tsx's link: <a href="/preview/<port>/" target="_blank" rel="noopener noreferrer">
        cdp(f"(() => {{ const l = document.createElement('a'); l.href = '{path}'; l.target = '_blank'; l.rel = 'noopener noreferrer';"
            " document.body.append(l); l.click(); l.remove(); return 1; })()", gesture=True)
        opened = wait_log("preview opened", 15, mark)
        shown = wait_for(20, contains="pf preview ok")
        time.sleep(1)
        shot("13b-preview")
        top = top_activity()
        check("13b preview: opens in the app's preview screen, signed in (the dev server got the page, not the host's cookie), no Custom Tab",
              opened is not None and shown is not None and top.endswith(".PreviewActivity") and dev.seen
              and dev.seen[0]["path"] == path and not any(r["hostCookie"] for r in dev.seen),
              json.dumps({"opened": opened is not None, "shown": shown is not None, "top": top, "requests": dev.seen}))
        back()
        time.sleep(1.5)
        st = page_state()
        check("13c back closes the preview: A's page as it was", PKG + "/.MainActivity" in top_activity() and st.get("authenticated")
              and st.get("marker") == "before-preview", json.dumps({"top": top_activity(), "marker": st.get("marker")}))
        # the app's WebViews share one render process: when it goes with a preview open, the preview closes and the app
        # (with the host page's own recovery) stays
        mark = log_mark()
        cdp(f"(() => {{ const l = document.createElement('a'); l.href = '{path}'; l.target = '_blank'; l.rel = 'noopener noreferrer';"
            " document.body.append(l); l.click(); l.remove(); return 1; })()", gesture=True)
        reopened = wait_log("preview opened", 15, mark) is not None and wait_for(20, contains="pf preview ok") is not None
        pid = adb("shell", "pidof", PKG).strip()
        renderers = [ln.split()[0] for ln in adb("shell", "ps", "-A", "-o", "PID,NAME").splitlines() if "sandboxed_process" in ln]
        for r in renderers:
            adb("shell", "su", "0", "kill", "-9", r)
        closed = wait_log(r"preview: render process gone", 15, mark)
        recovered = wait_log(r"(?<!preview: )render process gone \(crash", 15, mark)  # WebShell's
        st = wait_page(a.origin)
        check("13d the render process gone with a preview open: the preview closes, the app stays, A's page reloads",
              reopened and renderers and closed is not None and recovered is not None and adb("shell", "pidof", PKG).strip() == pid
              and PKG + "/.MainActivity" in top_activity() and st and st.get("authenticated"),
              json.dumps({"reopened": reopened, "renderers": len(renderers), "previewClosed": closed is not None,
                          "pageRecovered": recovered is not None, "samePid": adb("shell", "pidof", PKG).strip() == pid,
                          "top": top_activity(), "authenticated": (st or {}).get("authenticated")}))
    finally:
        dev.close()


def back_to_list():
    for _ in range(12):
        if find(text="扫码添加") is not None:
            return
        back()
        time.sleep(0.8)


if __name__ == "__main__":
    sys.exit(main())
