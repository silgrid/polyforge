#!/usr/bin/env python3
"""S9 end to end on the local Redroid: the embedded Tailscale node (default 「内置」 mode) against a private Headscale and
a real V station reachable only through the tailnet, plus a direct station. Covers: default mode, App-internal login
(login link → Headscale registration → back to the shell), QR pairing over the tailnet, page load through the local
proxy (ProxyController reverse bypass: only tailnet hosts), a direct host bypassing it, background > 60 s → node closed →
foreground → 「重连中」 probe → reload, a real network change (eth0 down/up) → tunnels closed → reconnect, the D2 refusal
hint, the key-expiry warning, logout and login again, the fallback mode 「使用手机上的 Tailscale App」 and back, the
open-source license page, and no secret in logcat or in clear on disk.

    python3 -I e2e/run_e2e_ts.py --work <dir> --s0-work <AND S0 work dir> [--apk <redroid apk>] [--skip-web-build]

Needs: s0/redroid.sh up (Redroid + Headscale on pf286-d26-redroid-net), the redroid APK built with -Ppf.testCa=<s0 work>/ca/ca.crt,
Node 24, the toolchain env. Starts (and removes) containers pf286-d26-redroid-fwd and pf286-d26-redroid-fwd-d2: tsnet
forwarders standing in for `tailscale serve` (tsbridge/cmd/e2e-forward). Stations listen on 172.31.226.1 only. (These are the
default lab's names; another lab is named as in run_e2e.py.)
Exit 0 only if every step passed. Writes <work>/out/{e2e-ts-result.json,shots-ts/*.png,logcat-ts.txt,...}.
Tickets, credentials, keys, proxy credentials, login links and cookie values are never printed.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--s0-work", required=True, help="AND's S0 work dir (test CA, Headscale)")
ap.add_argument("--apk", default=os.path.join(ROOT, "app/build/outputs/apk/redroid/app-redroid.apk"))
ap.add_argument("--skip-web-build", action="store_true")
args = ap.parse_args()

# The S5/S6 E2E's helpers (adb, uiautomator, DevTools, stations, QR images) with this run's work dir.
sys.argv = [sys.argv[0], "--work", args.work, "--apk", args.apk] + (["--skip-web-build"] if args.skip_web_build else [])
sys.path.insert(0, HERE)
import run_e2e as E  # noqa: E402

E.SHOTS = os.path.join(E.OUT, "shots-ts")
os.makedirs(E.SHOTS, exist_ok=True)
PKG, GW = E.PKG, E.GW
HS = f"{E.PREFIX}-hs"
NET = f"{E.PREFIX}-net"
DOMAIN = "tse2e.test"
CONTROL = f"https://{E.NET_BASE}.10"
TS_ORIGIN = f"http://station.{DOMAIN}"
D2_ORIGIN = f"http://station-d2.{DOMAIN}"
# The forwarder containers' name prefix (PF_E2E_FWD_PREFIX: a lane's own prefix, e.g. pf286-dev28-andload).
_FWD = os.environ.get("PF_E2E_FWD_PREFIX", E.PREFIX)
FWD, FWD_D2 = f"{_FWD}-fwd", f"{_FWD}-fwd-d2"
check, log, adb, shot, find, wait_for, tap, tap_text, back, nodes = E.check, E.log, E.adb, E.shot, E.find, E.wait_for, E.tap, E.tap_text, E.back, E.nodes


def lc_all():
    return adb("logcat", "-d", "-s", "PF-SHELL", "PF-S0")


def wait_lc(pattern, timeout=30, since=0):
    end = time.time() + timeout
    while time.time() < end:
        for ln in lc_all().splitlines()[since:]:
            if re.search(pattern, ln):
                return ln
        time.sleep(0.5)
    return None


def mark():
    return len(lc_all().splitlines())


class TailnetStation(E.Station):
    """A V station whose primary origin is its tailnet name (the forwarder keeps Host); the harness talks to it directly."""

    def __init__(self, name, port, key, origin):
        super().__init__(name, port, key)
        self.origin = origin
        self.direct = f"http://{GW}:{port}"
        self.host = origin.split("://", 1)[1]

    def call(self, method, path, body=None, cookie=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.direct + path, data=data, method=method)
        req.add_header("Host", self.host)
        if data is not None:
            req.add_header("content-type", "application/json")
            req.add_header("origin", self.origin)
        if cookie:
            req.add_header("cookie", cookie)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"{}"), r.headers.get_all("set-cookie") or []
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), []


def hs(*a, check_rc=True):
    r = subprocess.run(["docker", "exec", HS, "headscale", *a], capture_output=True, text=True)
    if check_rc and r.returncode != 0:
        raise RuntimeError(f"headscale {a[0]} {a[1] if len(a) > 1 else ''}: {r.stderr.strip()[:200]}")
    return r.stdout


def hs_nodes():
    return json.loads(hs("nodes", "list", "-o", "json") or "[]")


def owner_id():
    return [u["id"] for u in json.loads(hs("users", "list", "-o", "json")) if u["name"] == "owner"][0]


def start_forwarder(name, hostname, port, extra):
    bin_ = os.path.join(E.WORK, "bin", "e2e-forward")
    key = json.loads(hs("preauthkeys", "create", "--user", str(owner_id()), "--expiration", "2h", "-o", "json"))["key"]
    kf = os.path.join(E.WORK, "secrets", f"{name}.authkey")
    os.makedirs(os.path.dirname(kf), mode=0o700, exist_ok=True)
    with open(os.open(kf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(key)
    del key
    subprocess.run(["docker", "rm", "-f", name], capture_output=True)
    r = subprocess.run(["docker", "run", "-d", "--name", name, "--network", NET, "-v", f"{bin_}:/fwd:ro",
                        "-v", f"{args.s0_work}/ca/bundle.pem:/ca.pem:ro", "-v", f"{kf}:/authkey:ro", "-e", "SSL_CERT_FILE=/ca.pem",
                        "--tmpfs", "/state", "--entrypoint", "sh", "alpine", "-c",
                        f"TS_AUTHKEY=$(cat /authkey) exec /fwd -dir /state -hostname {hostname} -control {CONTROL} -to http://{GW}:{port} {extra}"],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"forwarder {name}: {r.stderr.strip()[:300]}")
    for _ in range(60):
        if "running:" in subprocess.run(["docker", "logs", name], capture_output=True, text=True).stderr:
            return
        time.sleep(0.5)
    raise RuntimeError(f"forwarder {name} did not join the tailnet")


def fwd_log(name):
    return subprocess.run(["docker", "logs", name], capture_output=True, text=True).stderr


def diag():
    adb("shell", f"run-as {PKG} rm -f files/diag.json")
    E.hook("--ez", "pf.diag", "true")
    for _ in range(20):
        out = adb("shell", f"run-as {PKG} cat files/diag.json")
        if out.strip().startswith("{"):
            return json.loads(out)
        time.sleep(0.5)
    return {}


USED_IDS = set()


def register_login(since):
    """The newest login link the redroid build logged (AUTHURL, S0_LOG_AUTH_URL; the node may have it before the tap) is
    registered at Headscale for user owner, as the user's browser step."""
    end = time.time() + 40
    while time.time() < end:
        ids = re.findall(r"AUTHURL https?://\S+/register/([A-Za-z0-9_-]+)", lc_all())
        fresh = [i for i in ids if i not in USED_IDS]
        if fresh:
            USED_IDS.add(fresh[-1])
            hs("auth", "register", "--auth-id", fresh[-1], "--user", "owner")
            return True
        time.sleep(0.5)
    return False


def ts_state():
    n = wait_for(5, desc="ts-state")
    return (n.get("text") or "") if n is not None else ""


def back_to_list():
    """Back to the host list; with one host the first back offers 「主机列表」 (exit hint, 2.5 s) instead of leaving."""
    for _ in range(12):
        ns = nodes()
        if find(text="扫码添加", ns=ns) is not None:
            return
        if PKG not in E.top_activity():
            adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
            time.sleep(1)
            continue
        back()
        hint = find(text="主机列表", ns=nodes())
        if hint is not None:
            tap(hint)
        time.sleep(0.8)


def app_node_ids():
    return [n["id"] for n in hs_nodes() if n.get("given_name", "").startswith("polyforge-") and n["given_name"] != "polyforge-redroid"]


# ================================================================ the run

def main():
    if not args.skip_web_build or not os.path.isdir(os.path.join(E.WORK, "web")):
        log("build the host page (client vite web build) into the work dir")
        r = E.run(["npx", "vite", "build", "--config", "vite.web.config.ts", "--outDir", os.path.join(E.WORK, "web"), "--emptyOutDir"],
                  cwd=os.path.join(E.V, "client"))
        assert r.returncode == 0, r.stderr[-2000:]
    os.makedirs(os.path.join(E.WORK, "bin"), exist_ok=True)
    r = E.run(["go", "build", "-trimpath", "-o", os.path.join(E.WORK, "bin", "e2e-forward"), "./cmd/e2e-forward"],
              cwd=os.path.join(ROOT, "tsbridge"), env={**os.environ, "CGO_ENABLED": "0"})
    assert r.returncode == 0, r.stderr[-2000:]
    before_nodes = {n["id"] for n in hs_nodes()}
    for name in ("station-ts", "station-direct"):
        E.shutil.rmtree(os.path.join(E.WORK, name), ignore_errors=True)
    a = TailnetStation("ts", 30192, "e2e-key-ts-" + os.urandom(6).hex(), TS_ORIGIN)
    b = E.Station("direct", 30193, "e2e-key-direct-" + os.urandom(6).hex())
    a.start(); b.start()
    try:
        start_forwarder(FWD, "station", a.port, "")
        start_forwarder(FWD_D2, "station-d2", a.port, "-allow-login someone-else@example.com")
        steps(a, b)
    except Exception as e:  # noqa: BLE001
        check("unexpected", False, f"{type(e).__name__}: {e}")
        shot("zz-failure")
    finally:
        with open(os.path.join(E.OUT, "logcat-ts.txt"), "w") as f:
            f.write(re.sub(r"AUTHURL \S+", "AUTHURL <redacted>", adb("logcat", "-d", "-s", "PF-SHELL", "PF-S0", "AndroidRuntime")))
        for name in (FWD, FWD_D2):
            with open(os.path.join(E.OUT, f"{name}.log"), "w") as f:
                f.write(fwd_log(name))
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
        for n in hs_nodes():  # the nodes this run registered (forwarders, the app); AND's tshost etc. stay
            if n["id"] not in before_nodes:
                hs("nodes", "delete", "--identifier", str(n["id"]), "--force", check_rc=False)
        a.stop(); b.stop()
        E.run(["adb", "-s", E.SERIAL, "forward", "--remove", f"tcp:{E.CDP_PORT}"])
    res = E.results
    with open(os.path.join(E.OUT, "e2e-ts-result.json"), "w") as f:
        json.dump({"passed": sum(r["ok"] for r in res), "failed": sum(not r["ok"] for r in res), "steps": res}, f, indent=2, ensure_ascii=False)
    failed = [r for r in res if not r["ok"]]
    log(f"done: {len(res) - len(failed)} passed, {len(failed)} failed → {E.OUT}")
    return 1 if failed or not res else 0


def steps(a, b):
    log("fresh install, test CA for the private Headscale")
    adb("uninstall", PKG)
    adb("install", args.apk, check_rc=True)
    adb("push", f"{args.s0_work}/ca/ca.crt", "/data/local/tmp/s0-ca.pem")
    adb("shell", f"run-as {PKG} sh -c 'mkdir -p files && cp /data/local/tmp/s0-ca.pem files/test-ca.pem'")
    adb("logcat", "-c")
    E.hook("--es", "pf.control", CONTROL, "--ei", "pf.bgCloseSec", "60")
    check("T01 fresh install: 内置 Tailscale is the default, card says 未登录", wait_for(text="还没有主机") is not None
          and find(text="内置 Tailscale") is not None and "未登录" in ts_state(), ts_state())
    shot("t01-hosts-default-embedded")
    tap_text("设置")
    sel = wait_for(desc="ts-mode-embedded")
    rb = [n for n in nodes() if n.get("class", "").endswith("RadioButton")]
    check("T02 settings: 「内置（推荐）」 selected, fallback offered", sel is not None and find(text="内置（推荐）") is not None
          and find(text="使用手机上的 Tailscale App") is not None and (not rb or rb[0].get("checked") == "true"),
          json.dumps([n.get("checked") for n in rb]))
    shot("t02-settings-default")
    tap(E.scroll_to(text="开源许可"))
    lst = wait_for(desc="licenses-list")
    shot("t02b-licenses")
    ok = False
    for _ in range(40):
        if find(text="tailscale.com") is not None:
            ok = True
            break
        adb("shell", "input", "swipe", "540", "1900", "540", "500", "300")
    if ok:
        tap_text("tailscale.com")
        ok = wait_for(5, contains="BSD-3-Clause") is not None and find(contains="Redistribution and use") is not None
        shot("t02c-license-text")
        back()
    check("T02b 开源许可 lists tailscale.com with its BSD-3 text", ok)
    back_to_list()

    # -- App-internal login: link → (Custom Tab; Redroid: a browser) → Headscale registration → back in the shell
    m0 = mark()
    tap_text("登录 Tailscale")
    registered = register_login(m0)
    running = wait_lc(r"state Running", 60, m0)
    back_in = wait_lc(r"tailscale login finished: back to the shell", 20, m0)
    time.sleep(2)
    top = E.top_activity()
    st = ts_state()
    check("T03 login link opened, registered, node Running, shell back on top", registered and running and back_in and PKG in top and "已连接" in st,
          json.dumps({"registered": registered, "running": bool(running), "back": bool(back_in), "top": top, "card": st}, ensure_ascii=False))
    shot("t03-logged-in")

    # -- pairing over the tailnet: the QR's origin is the station's tailnet name
    url = a.pairing_url()
    E.feed_qr(E.qr_png(url, "qr-ts.png"))
    ok = wait_for(text=a.origin) is not None
    check("T04 confirm page for the tailnet host, no 明文 note (WireGuard)", ok and find(contains="明文连接：主机密钥") is None)
    shot("t04-confirm-ts")
    m1 = mark()
    tap_text("添加")
    st = E.wait_page(a.origin, 60)
    devs = a.devices()
    check("T05 paired through the tailnet, page loads signed in", st and st.get("authenticated") and st.get("url") == a.origin + "/app/"
          and len(devs) == 1 and st.get("device") == devs[0]["id"], json.dumps({k: (st or {}).get(k) for k in ("url", "authenticated")}))
    fl = fwd_log(FWD)
    check("T05b requests reached the station through the tailnet as the owner (forwarder log)", "POST /api/devices/claim" in fl and "GET /app/" in fl
          and re.search(r"login=owner", fl) is not None)
    applied = wait_lc(r"proxy override applied \(reverse-bypass, 1 hosts", 5, m1)
    d = diag()
    targets = (d.get("status", {}).get("proxy") or {}).get("targets", {})
    check("T05c ProxyController reverse bypass for the tailnet host only; proxy carried it", applied is not None
          and d.get("proxyHosts") == [f"station.{DOMAIN}"] and targets.get(f"station.{DOMAIN}:80", {}).get("plainHttp", 0) > 0,
          json.dumps({"hosts": d.get("proxyHosts"), "mode": d.get("proxyMode"), "targets": list(targets)}))
    shot("t05-page-ts")

    # -- the native client over https through the embedded node (Tsbridge.fetch: TLS verified in-app against the test
    #    CA): 「手动填写」 against the S0 test host (an https tsnet page, not a Polyforge host) must get as far as its reply
    back_to_list()
    seen_before = subprocess.run(["docker", "logs", f"{E.PREFIX}-tshost"], capture_output=True, text=True).stderr.count("tailnet-https GET /api/web-auth")
    tap_text("手动填写")
    tap(wait_for(desc="manual-address")); adb("shell", "input", "text", f"https://tshost.{DOMAIN}")
    tap(wait_for(desc="manual-key")); adb("shell", "input", "text", "not-a-key")
    adb("shell", "input", "keyevent", "KEYCODE_ESCAPE")
    time.sleep(1)
    tap_text("添加")
    n = wait_for(40, contains="不是 Polyforge 主机")
    seen = subprocess.run(["docker", "logs", f"{E.PREFIX}-tshost"], capture_output=True, text=True).stderr.count("tailnet-https GET /api/web-auth")
    d = diag()
    with open(os.path.join(E.OUT, "diag-t05d.json"), "w") as f:
        json.dump(d, f, indent=1, ensure_ascii=False)
    connect407 = [e for e in d.get("proxyEvents", []) if e.get("target") == f"tshost.{DOMAIN}:443"]
    check("T05d native https through the embedded node: TLS verified in-app, the host's own reply reached (not via the proxy)",
          n is not None and "HTTP 200" in (n.get("text") or "") and seen > seen_before and not connect407,
          json.dumps({"reply": (n.get("text") or "")[:40] if n is not None else None, "tshostRequests": seen - seen_before,
                      "proxyEvents": len(connect407)}, ensure_ascii=False))
    shot("t05d-native-https")
    tap_text("取消")
    E.tap(wait_for(desc=f"host-{a.origin}"))
    E.wait_page(a.origin, 40)

    # -- a direct host next to it: not through the proxy
    back_to_list()
    url_b = b.pairing_url()
    E.feed_qr(E.qr_png(url_b, "qr-direct.png"))
    wait_for(text=b.origin)
    tap_text("添加")
    st = E.wait_page(b.origin, 40)
    d = diag()
    targets = (d.get("status", {}).get("proxy") or {}).get("targets", {})
    check("T06 direct http host loads beside it, never through the proxy", st and st.get("authenticated")
          and not any(GW in t for t in targets) and d.get("proxyHosts") == [f"station.{DOMAIN}"], json.dumps(list(targets)))
    back_to_list()
    E.tap(wait_for(desc=f"host-{a.origin}"))
    st = E.wait_page(a.origin, 40)
    check("T07 switch back to the tailnet host: signed in", st and st.get("authenticated"))

    # -- background > 60 s (debug override of the 10 min setting): node closed; foreground: recovery under the bar, the
    #    page is kept (AND4: no reload)
    E.cdp("window.__pfMarker = 'before-bg'; 1")
    m2 = mark()
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    closed = wait_lc(r"background 60s: closing node", 75, m2)
    time.sleep(3)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    time.sleep(0.4)
    shot("t08a-foreground-reconnecting")
    rec = wait_lc(r"conn: recovered: probe ok", 40, m2)
    st = E.wait_page(a.origin, 30)
    check("T08 background 60 s closes the node; foreground restarts it, probes under the bar, the page is kept (no reload)",
          closed and wait_lc(r"conn: node restarted", 1, m2) and rec and st and st.get("authenticated") and st.get("marker") == "before-bg",
          (rec or "").split("PF-SHELL:")[-1].strip())
    shot("t08-after-foreground")

    # -- a real network change: eth0 down/up inside Android → tunnels closed, reconnect, reload
    E.cdp("window.__pfMarker = 'before-net'; 1")
    m3 = mark()
    flip = os.path.join(E.WORK, "netflip.sh")
    with open(flip, "w") as f:
        f.write("ip link set eth0 down\nsleep 4\nip link set eth0 up\n")
    adb("push", flip, "/data/local/tmp/netflip.sh")
    adb("shell", "su 0 sh -c 'nohup sh /data/local/tmp/netflip.sh >/dev/null 2>&1 &'")
    time.sleep(12)
    E.run(["adb", "connect", E.SERIAL])
    real = wait_lc(r"conn: settled .*default network changed", 40, m3) or wait_lc(r"conn: settled: no network", 1, m3)
    rec = wait_lc(r"conn: (probe ok|recovered)", 60, m3)
    st = E.wait_page(a.origin, 40)
    closed_t = wait_lc(r"proxy: closed \d+ tunnels", 1, m3)
    check("T09 network change: real change detected, tunnels closed, probe ok, page kept (no reload) and signed in",
          real and rec and closed_t and st and st.get("authenticated") and st.get("marker") == "before-net",
          json.dumps({"real": bool(real), "closedTunnels": bool(closed_t), "probe": (rec or "").split("PF-SHELL:")[-1].strip()}))
    shot("t09-after-network-change")

    # -- D2: a tailnet host that only lets another Tailscale account in
    back_to_list()
    fake = D2_ORIGIN + "/app/pair#v1." + "A" * 43
    E.feed_qr(E.qr_png(fake, "qr-d2.png"))
    wait_for(text=D2_ORIGIN)
    tap_text("添加")
    n = wait_for(30, contains="对外访问只放行此主机登录的 Tailscale 账号")
    check("T10 D2 refusal (403) explained with the app's Tailscale account and the way out", n is not None
          and "当前登录的账号是 owner" in (n.get("text") or "") and "退出登录" in (n.get("text") or ""), (n.get("text") or "")[:160] if n is not None else "")
    shot("t10-d2-hint")
    tap_text("取消")

    # -- key expiry within 7 days: warning on the host list
    ids = app_node_ids()
    soon = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 3 * 86400 - 3600))
    for i in ids:
        hs("nodes", "expire", "--identifier", str(i), "--expiry", soon)
    back_to_list()
    n = None
    for _ in range(40):
        adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
        n = wait_for(2, contains="天后到期")
        if n is not None:
            break
        time.sleep(1)
    check("T11 key expiry in 3 days → warning with 重新登录", n is not None and "3 天后到期" in (n.get("text") or "") and find(text="重新登录") is not None,
          (n.get("text") or "")[:80] if n is not None else f"nodes {ids}")
    shot("t11-expiry-warning")
    for i in ids:
        hs("nodes", "expire", "--identifier", str(i), "--disable", check_rc=False)

    # -- logout, then login again
    tap_text("设置")
    m4 = mark()
    tap_text("退出登录")
    wait_for(10, text="退出 Tailscale 登录？")
    confirm = [x for x in nodes() if x.get("text") == "退出登录"]
    tap(confirm[-1])  # the dialog's button (drawn after the settings screen's)
    out = wait_lc(r"state NeedsLogin", 30, m4)
    time.sleep(1)
    sn = wait_for(5, desc="ts-settings-state")
    st_text = sn.get("text") if sn is not None else ""
    shot("t12-logged-out")
    check("T12 logout: node back to NeedsLogin, settings say 需要登录", out is not None and "需要登录" in (st_text or ""), st_text or "")
    back_to_list()
    m5 = mark()
    tap_text("登录 Tailscale")
    ok = register_login(m5) and wait_lc(r"state Running", 60, m5) is not None
    time.sleep(2)
    E.tap(wait_for(desc=f"host-{a.origin}"))
    st = E.wait_page(a.origin, 60)
    check("T13 login again → the tailnet host opens", ok and st and st.get("authenticated"))

    # -- fallback: 「使用手机上的 Tailscale App」: node stops, no override; the tailnet host now needs the phone's app
    back_to_list()
    tap_text("设置")
    m6 = mark()
    tap(wait_for(desc="ts-mode-phone-app"))
    closed = wait_lc(r"PF-S0.*closed", 15, m6)
    cleared = wait_lc(r"proxy override cleared", 15, m6)
    shot("t14-fallback-mode")
    back_to_list()
    E.tap(wait_for(desc=f"host-{a.origin}"))
    err = wait_for(30, desc="web-error")
    shot("t14b-fallback-ts-host")
    check("T14 fallback mode: node closed, override cleared, the tailnet name goes to the system network (no Tailscale App here)",
          closed and cleared and err is not None and "连不上主机" in (err.get("text") or ""), (err.get("text") or "")[:80] if err is not None else "")
    back_to_list()
    E.tap(wait_for(desc=f"host-{b.origin}"))
    st = E.wait_page(b.origin, 40)
    check("T15 fallback mode: the direct host still works", st and st.get("authenticated"))
    back_to_list()
    tap_text("设置")
    tap(wait_for(desc="ts-mode-embedded"))
    back_to_list()
    m7 = mark()
    E.tap(wait_for(desc=f"host-{a.origin}"))
    st = E.wait_page(a.origin, 60)
    check("T16 back to 内置: node restarts from its stored state (no login), tailnet host opens", st and st.get("authenticated")
          and wait_lc(r"AUTHURL", 1, m7) is None)
    shot("t16-embedded-again")

    # -- secrets
    text = adb("logcat", "-d")
    text_no_authurl = re.sub(r"AUTHURL \S+", "", text)
    secrets = [url.split("#v1.")[1], url_b.split("#v1.")[1], a.key, b.key]
    files = adb("shell", f"run-as {PKG} sh -c 'cat no_backup/tsstate/* 2>/dev/null | base64'")
    import base64
    raw = base64.b64decode("".join(files.split())) if files.strip() else b""
    check("T17 no ticket, host key, cookie value or login link in logcat; tsnet state sealed (no privkey in clear)",
          not any(x in text_no_authurl for x in secrets) and "pi_web_session=" not in text_no_authurl and "/register/" not in text_no_authurl
          and len(raw) > 0 and b"privkey" not in raw and b"ControlURL" not in raw, f"tsstate {len(raw)} bytes")


if __name__ == "__main__":
    sys.exit(main())
