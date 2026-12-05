#!/usr/bin/env python3
"""ANDLOAD end to end on the local Redroid: opening a host page over a slow phone link (the owner's phone, 2026-12-03:
12–25 KB/s, about 3 minutes of white screen, then a false 「主机页面版本较旧」 banner). The tailnet host is a real V station
behind an https tsnet forwarder (tsbridge/cmd/e2e-forward -tls-cert, like `tailscale serve` on a ts.net name, so the
WebView goes through the app's CONNECT tunnels as on the phone) whose response bodies share one slow link (-rate-file).

    python3 -I e2e/run_e2e_slow.py --work <dir> --s0-work <AND S0 work dir> [--apk <redroid apk>] [--skip-web-build]
        [--scenarios first,bg,stall,cache,fatal,old] [--rate 16384] [--old-web <a dev.26 web dir>] [--expect new|baseline]

Scenarios (each from a cold app start with the WebView's HTTP cache emptied, except `cache`; without `first` the pairing
loads at full speed and is not judged):
  first  QR pairing, then the page at --rate: the native loading screen from the tap to the page's first screen (steps,
         seconds waited, bytes received), never a blank page meanwhile, no banner afterwards, no reload.
  bg     the app goes to the background for 35 s in the middle of the download (Android 15 blocks a background app's
         network) and comes back: the download goes on, no 「blank after resume」 reload, no banner.
  stall  the link stops (rate 0) in the middle of the download: after 60 s without a byte the reason, 「重试」 and
         「返回主机列表」; 「重试」 at full speed then loads the page.
  cache  cold start again without emptying the cache: the page's hashed assets come from the WebView's HTTP cache (bytes
         through the tunnel, seconds to the first screen) — the evidence for not registering a service worker in the app.
  u503   the host answers 503 remote-reconnecting (a version switch) at the device login: the login step says it waits,
         the open goes on by itself once the host answers again; no error.
  fatal  a direct host whose page script is missing: the boot guard's fatal `asset-load` becomes the native error with
         its code, 「重试」 and 「返回主机列表」.
  old    a direct host serving a dev.26 page (no boot marker): the loading screen ends at the page's load event; no banner.
`--expect baseline` records what an older build does (white screen seconds, reloads, banner) without judging it.
Containers: pf286-dev28-andload-fwd only (removed at the end). Stations listen on 172.31.226.1 only. Exit 0 only if every
check passed (with --expect new). Writes <work>/out/{e2e-slow-result.json,shots-slow/*.png,samples-*.json,logcat-slow.txt}.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--s0-work", required=True)
ap.add_argument("--apk", default=os.path.join(ROOT, "app/build/outputs/apk/redroid/app-redroid.apk"))
ap.add_argument("--skip-web-build", action="store_true")
ap.add_argument("--scenarios", default="first,bg,stall,cache,u503,fatal,old")
ap.add_argument("--rate", type=int, default=16384, help="bytes per second of the slow link")
ap.add_argument("--compress", action="store_true", help="let the station compress (dev.28); default: uncompressed, as the owner's dev.27 host")
ap.add_argument("--old-web", default="", help="a dev.26 Bundle's web/ directory (no boot marker) for `old`")
ap.add_argument("--expect", default="new", choices=["new", "baseline"])
args = ap.parse_args()

sys.argv = [sys.argv[0], "--work", args.work, "--s0-work", args.s0_work, "--apk", args.apk] + (["--skip-web-build"] if args.skip_web_build else [])
sys.path.insert(0, HERE)
import run_e2e_ts as T  # noqa: E402

E = T.E
E.SHOTS = os.path.join(E.OUT, "shots-slow")
os.makedirs(E.SHOTS, exist_ok=True)
PKG, GW, adb, check, log, shot, find, nodes, tap, tap_text, wait_for = E.PKG, E.GW, E.adb, E.check, E.log, E.shot, E.find, E.nodes, E.tap, E.tap_text, E.wait_for
NEW = args.expect == "new"
FWD = "pf286-dev28-andload-fwd"
SLOW_HOST = f"station-slow.{T.DOMAIN}"
SLOW_ORIGIN = f"https://{SLOW_HOST}"
TARGET = f"{SLOW_HOST}:443"
CTL = os.path.join(E.WORK, "ctl")
RATE_FILE = os.path.join(CTL, "rate")
STALL_S = 60  # PageLoad.Config.stallMs
summary = {}

BOOT = """(() => { const d = document.documentElement.dataset; const r = document.getElementById('root');
  return { boot: d.pfBoot ?? null, fatal: d.pfFatal ?? null, guard: typeof window.__pfBoot === 'object',
    rendered: (r?.childElementCount ?? 0) > 0, url: location.origin + location.pathname, rs: document.readyState }; })()"""


def rate(n):
    """The slow link: n bytes/s, 0 = stalled, None = full speed."""
    os.makedirs(CTL, exist_ok=True)
    if n is None:
        if os.path.exists(RATE_FILE):
            os.remove(RATE_FILE)
    else:
        with open(RATE_FILE + ".tmp", "w") as f:
            f.write(str(n))
        os.replace(RATE_FILE + ".tmp", RATE_FILE)


def tls_cert():
    """A certificate for the slow host from the S0 test CA (the redroid build trusts it); the key stays in the work dir."""
    d = os.path.join(E.WORK, "secrets", "fwd-tls")
    os.makedirs(d, mode=0o700, exist_ok=True)
    key, csr, crt, ext = (os.path.join(d, n) for n in ("tls.key", "tls.csr", "tls.crt", "tls.ext"))
    if os.path.exists(crt):
        return d
    with open(ext, "w") as f:
        f.write(f"subjectAltName=DNS:{SLOW_HOST}\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n")
    r1 = E.run(["openssl", "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", csr, "-subj", f"/CN={SLOW_HOST}"])
    r2 = E.run(["openssl", "x509", "-req", "-in", csr, "-CA", f"{args.s0_work}/ca/ca.crt", "-CAkey", f"{args.s0_work}/secrets/ca.key",
                "-set_serial", "0x" + os.urandom(8).hex(), "-out", crt, "-days", "5", "-extfile", ext])
    assert r1.returncode == 0 and r2.returncode == 0, "certificate for the slow host"
    os.chmod(key, 0o644)  # read by the forwarder container (test-only key, never leaves the work dir)
    return d


def start_forwarder(port):
    bin_ = os.path.join(E.WORK, "bin", "e2e-forward")
    key = json.loads(T.hs("preauthkeys", "create", "--user", str(T.owner_id()), "--expiration", "2h", "-o", "json"))["key"]
    kf = os.path.join(E.WORK, "secrets", f"{FWD}.authkey")
    os.makedirs(os.path.dirname(kf), mode=0o700, exist_ok=True)
    with open(os.open(kf, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(key)
    del key
    subprocess.run(["docker", "rm", "-f", FWD], capture_output=True)
    r = subprocess.run(["docker", "run", "-d", "--name", FWD, "--network", T.NET, "-v", f"{bin_}:/fwd:ro",
                        "-v", f"{args.s0_work}/ca/bundle.pem:/ca.pem:ro", "-v", f"{kf}:/authkey:ro", "-v", f"{tls_cert()}:/tls:ro",
                        "-v", f"{CTL}:/ctl:ro", "-e", "SSL_CERT_FILE=/ca.pem", "--tmpfs", "/state", "--entrypoint", "sh", "alpine", "-c",
                        f"TS_AUTHKEY=$(cat /authkey) exec /fwd -dir /state -hostname station-slow -control {T.CONTROL} -to http://{GW}:{port}"
                        " -tls-cert /tls/tls.crt -tls-key /tls/tls.key -rate-file /ctl/rate -unavailable-file /ctl/unavailable"
                        + ("" if args.compress else " -identity")],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"forwarder: {r.stderr.strip()[:300]}")
    for _ in range(60):
        if "running:" in T.fwd_log(FWD):
            return
        time.sleep(0.5)
    raise RuntimeError("forwarder did not join the tailnet")


class WebStation(E.Station):
    """A direct V station serving a given web directory (a broken page, a dev.26 page)."""

    def __init__(self, name, port, key, web):
        super().__init__(name, port, key)
        self.web = web

    def start(self):
        for d in ("state/home", "work"):
            os.makedirs(os.path.join(self.dir, d), exist_ok=True)
        env = {"PATH": os.environ["PATH"], "HOME": os.path.join(self.dir, "state", "home"), "PF_STATION_PASSWORD": self.key,
               "PF_STATION_HOST": GW, "PF_STATION_PORT": str(self.port), "PF_STATION_ORIGIN": self.origin,
               "PF_STATION_STATE": os.path.join(self.dir, "state"), "PF_STATION_WORKSPACE": os.path.join(self.dir, "work"),
               "PF_STATION_WEB": self.web, "PF_STATION_PF": os.path.join(E.WORK, "absent-pf")}
        logf = open(os.path.join(E.OUT, f"station-{self.name}.log"), "a")
        self.proc = subprocess.Popen(["node", "--disable-warning=ExperimentalWarning", "--conditions=source", os.path.join(E.V, "workstation/service/src.ts")],
                                     env=env, stdout=logf, stderr=logf, cwd=self.dir, start_new_session=True)
        for _ in range(60):
            try:
                if self.call("GET", "/api/web-auth")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"station {self.name} did not start")


# ---------------------------------------------------------------- what the screen shows

def page():
    try:
        return E.cdp(BOOT)
    except Exception as e:  # noqa: BLE001 - no WebView page yet
        return {"error": str(e)[:80]}


def overlay(ns):
    """The native loading screen as uiautomator sees it (None when absent)."""
    if find(desc="page-loading", ns=ns) is None:
        return None
    steps = {}
    for n in ns:
        m = re.fullmatch(r"load-step:(\w+):(\w+)", n.get("content-desc") or "")
        if m:
            steps[m.group(1)] = m.group(2)
    el = find(desc="load-elapsed", ns=ns)
    detail = [n.get("text") for n in ns if (n.get("text") or "").startswith("已收到")]
    m = re.fullmatch(r"已等待 (?:(\d+) 分 )?(\d+) 秒", (el.get("text") or "") if el is not None else "")
    secs = int(m.group(1) or 0) * 60 + int(m.group(2)) if m else None
    return {"steps": steps, "elapsed": secs, "bytesText": detail[0] if detail else None}


def sample(t0):
    ns = nodes()
    ov = overlay(ns)
    busy = find(desc="web-busy", ns=ns) is not None  # the dev.27 shell's login spinner (baseline runs)
    err = find(desc="web-error", ns=ns)
    p = page()
    s = {"t": round(time.time() - t0, 1), "overlay": ov, "busy": busy, "error": (err.get("text") or "")[:120] if err is not None else None,
         "banner": find(desc="web-banner", ns=ns) is not None, "boot": p.get("boot"), "fatal": p.get("fatal"),
         "rendered": p.get("rendered"), "rs": p.get("rs"), "url": p.get("url")}
    # A blank page: neither a native screen nor the page's first screen (the white WebView the owner saw).
    s["blank"] = ov is None and not busy and err is None and not s["rendered"]
    return s


def watch_load(name, t0, timeout, origin, shots=(), stop_ready=True, after_ready=7):
    """Samples the screen until the page is ready (plus `after_ready` s for a late banner) or `timeout`."""
    out, taken, ready_at = [], set(), None
    end = t0 + timeout
    while time.time() < end:
        s = sample(t0)
        out.append(s)
        for at in shots:
            if at not in taken and s["t"] >= at:
                taken.add(at)
                shot(f"{name}-{int(at):03d}s")
        ready = s["url"] == origin + "/app/" and (s["boot"] == "ready" or (s["rendered"] and s["rs"] == "complete")) and s["overlay"] is None and not s["busy"]
        if ready and ready_at is None:
            ready_at = s["t"]
            shot(f"{name}-ready")
        if s["error"] is not None and not stop_ready:
            break
        if ready_at is not None and s["t"] - ready_at >= after_ready:
            break
        time.sleep(1.5)
    with open(os.path.join(E.OUT, f"samples-{name}.json"), "w") as f:
        json.dump(out, f, indent=1, ensure_ascii=False)
    return out, ready_at


def blank_seconds(samples):
    """Seconds the screen was blank: between consecutive samples where the first one was blank."""
    total = 0.0
    for a, b in zip(samples, samples[1:]):
        if a["blank"]:
            total += b["t"] - a["t"]
    return round(total, 1)


def nav():
    return T.diag().get("nav", [])


def bytes_down():
    d = T.diag()
    return ((d.get("status", {}).get("proxy") or {}).get("targets", {}).get(TARGET, {}) or {}).get("bytesDown")


def cold_start(clear_cache=True):
    adb("shell", "am", "force-stop", PKG)
    if clear_cache:
        adb("shell", f"run-as {PKG} sh -c 'rm -rf cache/WebView'")
        left = adb("shell", f"run-as {PKG} sh -c 'ls cache'").split()
        assert "WebView" not in left, "the WebView's HTTP cache is still there"
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    return time.time()


def wait_bytes_shown(t0, minimum, timeout=90):
    """(new build) the loading screen shows the download with at least `minimum` bytes; (baseline) just waits 20 s."""
    if not NEW:
        time.sleep(max(0, 20 - (time.time() - t0)))
        return True
    end = time.time() + timeout
    while time.time() < end:
        ov = overlay(nodes())
        if ov and ov["steps"].get("download") == "active" and ov["bytesText"]:
            m = re.search(r"([\d.]+) (KB|MB)", ov["bytesText"])
            if m and float(m.group(1)) * (1024 if m.group(2) == "KB" else 1024 * 1024) >= minimum:
                return True
        time.sleep(1)
    return False


def no_reload(lines):
    return [ln for ln in lines if " reload " in f" {ln} " or "blank-check" in ln]


# ================================================================ scenarios

def first(a, measure=True):
    """Fresh install, login, QR pairing; with `measure` the page loads over the slow link and is judged, else at full speed."""
    log("fresh install, test CA, private Headscale, login")
    adb("uninstall", PKG)
    adb("install", args.apk, check_rc=True)
    adb("push", f"{args.s0_work}/ca/ca.crt", "/data/local/tmp/s0-ca.pem")
    adb("shell", f"run-as {PKG} sh -c 'mkdir -p files && cp /data/local/tmp/s0-ca.pem files/test-ca.pem'")
    adb("logcat", "-c")
    E.hook("--es", "pf.control", T.CONTROL)
    wait_for(text="还没有主机")
    m0 = T.mark()
    tap_text("登录 Tailscale")
    ok = T.register_login(m0) and T.wait_lc(r"state Running", 60, m0) is not None
    T.wait_lc(r"tailscale login finished: back to the shell", 20, m0)
    check("L00 setup: node logged in to the private tailnet", ok)
    rate(args.rate if measure else None)
    E.feed_qr(E.qr_png(a.pairing_url(), "qr-slow.png"))
    check("L00b confirm page for the slow https host", wait_for(text=a.origin) is not None)
    tap_text("添加")
    t0 = time.time()
    if not measure:
        _, ready = watch_load("setup", t0, 120, a.origin, after_ready=1)
        check("L00c setup: paired, page ready at full speed", ready is not None)
        return
    samples, ready = watch_load("first", t0, 300, a.origin, shots=(1, 15, 45, 90))
    blank = blank_seconds(samples)
    shown = [s for s in samples if s["overlay"]]
    banner = any(s["banner"] for s in samples)
    reloads = no_reload(nav())
    summary["first"] = {"readyAfterS": ready, "blankS": blank, "samples": len(samples), "overlaySamples": len(shown), "banner": banner,
                        "reloads": reloads, "bytesDown": bytes_down()}
    log(f"first: {json.dumps(summary['first'], ensure_ascii=False)}")
    if not NEW:
        return
    check("L01 the page became ready over the slow link", ready is not None, f"{ready} s")
    check("L02 the native loading screen from the start (first sample ≤ 4 s after 添加)", bool(samples) and samples[0]["t"] <= 4
          and (samples[0]["overlay"] is not None or samples[0]["busy"]), json.dumps(samples[0] if samples else {}, ensure_ascii=False)[:200])
    check("L03 never a blank page while loading", blank == 0, f"blank {blank} s")
    el = [s["overlay"]["elapsed"] for s in shown if s["overlay"]["elapsed"] is not None]
    check("L04 seconds waited count up", len(el) >= 3 and el[-1] > el[0], str(el[:3] + el[-2:]))
    by = [s["overlay"]["bytesText"] for s in shown if s["overlay"]["bytesText"]]
    check("L05 bytes received are shown and grow", len(set(by)) >= 3, str(by[:2] + by[-2:]))
    st = [s["overlay"]["steps"] for s in shown]
    check("L06 steps: Tailscale and login done, download active", any(x.get("download") == "active" and x.get("tailnet", "done") == "done"
          and x.get("login", "done") == "done" for x in st), json.dumps(st[len(st) // 2] if st else {}))
    check("L07 no 「主机页面版本较旧」 banner after the page is ready", not banner)
    check("L08 no reload while loading", not reloads, str(reloads[:3]))


def bg(a):
    rate(args.rate)
    t0 = cold_start()
    ok = wait_bytes_shown(t0, 150_000)
    shot("bg-before")
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(35)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    t1 = time.time()
    samples, ready = watch_load("bg", t1, 300, a.origin, shots=(2, 20))
    lc = E.lc()
    reloads = no_reload(nav())
    banner = any(s["banner"] for s in samples)
    summary["bg"] = {"readyAfterResumeS": ready, "blankS": blank_seconds(samples), "reloads": reloads, "banner": banner,
                     "blankReloadLog": "blank page after resume" in lc}
    log(f"bg: {json.dumps(summary['bg'], ensure_ascii=False)}")
    if not NEW:
        return
    check("L10 download under way before going to the background", ok)
    check("L11 back in the foreground: no 「blank after resume」 reload of the loading page", not reloads and "blank page after resume" not in lc, str(reloads[:3]))
    check("L12 the loading screen is back, the page becomes ready, never blank", ready is not None and blank_seconds(samples) == 0
          and samples[0]["overlay"] is not None, f"ready {ready} s")
    check("L13 no banner", not banner)


def stall(a):
    rate(args.rate)
    t0 = cold_start()
    ok = wait_bytes_shown(t0, 60_000)
    rate(0)
    t1 = time.time()
    log("link stalled")
    end = t1 + STALL_S + 45
    err = None
    while time.time() < end:
        ns = nodes()
        e = find(desc="web-error", ns=ns)
        if e is not None:
            err = (e.get("text") or "", time.time() - t1, find(text="重试", ns=ns) is not None, find(text="返回主机列表", ns=ns) is not None)
            break
        time.sleep(2)
    shot("stall-error")
    summary["stall"] = {"errorAfterS": round(err[1], 1) if err else None, "text": err[0] if err else None}
    if not NEW:
        rate(None)
        return
    check("L20 download under way before the link stops", ok)
    check(f"L21 after ~{STALL_S} s without a byte: the reason, 「重试」 and 「返回主机列表」", err is not None and STALL_S - 5 <= err[1] <= STALL_S + 30
          and "秒没有收到" in err[0] and err[2] and err[3], json.dumps(err, ensure_ascii=False) if err else "no error shown")
    rate(None)
    tap_text("重试")
    samples, ready = watch_load("stall-retry", time.time(), 120, a.origin)
    check("L22 「重试」 at full speed loads the page", ready is not None, f"{ready} s")


def cache(a):
    rate(args.rate)
    t0 = cold_start(clear_cache=False)
    samples, ready = watch_load("cache", t0, 300, a.origin, after_ready=2)
    b = bytes_down()
    # Where each piece came from (Resource Timing): transferSize 0 = the HTTP cache; the document's own status (304 when
    # the host revalidated index.html, 200 when it sent it again).
    try:
        timing = E.cdp("""(() => { const n = performance.getEntriesByType('navigation')[0];
          const r = performance.getEntriesByType('resource').filter(e => e.name.includes('/app/assets/'));
          return { document: { status: n.responseStatus ?? null, transferSize: n.transferSize },
            assets: r.length, fromCache: r.filter(e => e.transferSize === 0).length,
            assetBytes: r.reduce((a, e) => a + e.transferSize, 0) }; })()""")
    except Exception as e:  # noqa: BLE001
        timing = {"error": str(e)[:120]}
    summary["cache"] = {"readyAfterS": ready, "bytesDown": b, "blankS": blank_seconds(samples), "timing": timing}
    log(f"cache: {json.dumps(summary['cache'])}")
    if NEW:
        check("L30 second cold start: page from the HTTP cache (< 300 KB through the tunnel, ready < 45 s at the slow rate)",
              ready is not None and ready < 45 and b is not None and b < 300_000, f"{ready} s, {b} bytes")


def u503(a):
    rate(None)
    flag = os.path.join(CTL, "unavailable")
    open(flag, "w").close()
    t0 = cold_start()
    seen, note = None, False
    end = t0 + 40
    while time.time() < end:
        ns = nodes()
        ov = overlay(ns)
        if ov and ov["steps"].get("login") == "active" and find(contains="主机正在重新连接", ns=ns) is not None:
            seen, note = time.time() - t0, True
            shot("u503-login-waits")
            break
        time.sleep(1)
    time.sleep(6)
    os.remove(flag)
    samples, ready = watch_load("u503", time.time(), 90, a.origin, after_ready=2)
    errs = [s["error"] for s in samples if s["error"]]
    summary["u503"] = {"noteAfterS": round(seen, 1) if seen else None, "readyAfterFlagS": ready, "errors": errs}
    if NEW:
        check("L35 503 at the device login: the login step says the host is reconnecting, then the page loads, no error",
              note and ready is not None and not errs, json.dumps(summary["u503"], ensure_ascii=False))


def pair_direct(st, name):
    T.back_to_list()
    E.feed_qr(E.qr_png(st.pairing_url(), f"qr-{name}.png"))
    wait_for(text=st.origin)
    tap_text("添加")
    return time.time()


def fatal(b):
    t0 = pair_direct(b, "fatal")
    end = t0 + 60
    err = None
    while time.time() < end:
        ns = nodes()
        e = find(desc="web-error", ns=ns)
        if e is not None:
            err = (e.get("text") or "", find(text="重试", ns=ns) is not None, find(text="返回主机列表", ns=ns) is not None)
            break
        time.sleep(1.5)
    time.sleep(1)
    shot("fatal-error")
    p = page()
    summary["fatal"] = {"error": err[0] if err else None, "pageFatal": p.get("fatal")}
    if NEW:
        check("L40 the page's fatal boot marker → native error with its code, 「重试」, 「返回主机列表」",
              err is not None and "asset-load" in err[0] and err[1] and err[2] and p.get("fatal") == "asset-load", json.dumps(err, ensure_ascii=False))


def old(c):
    t0 = pair_direct(c, "old")
    samples, ready = watch_load("old", t0, 90, c.origin)
    p = page()
    banner = any(s["banner"] for s in samples)
    summary["old"] = {"readyAfterS": ready, "guard": p.get("guard"), "banner": banner, "blankS": blank_seconds(samples)}
    if NEW:
        check("L50 a dev.26 page (no boot marker): the loading screen ends at its load event, page shown, no banner",
              ready is not None and p.get("guard") is False and not banner and blank_seconds(samples) == 0, json.dumps(summary["old"]))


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
    # The broken page: its entry script is gone (404), the boot guard reports asset-load.
    broken = os.path.join(E.WORK, "web-broken")
    shutil.rmtree(broken, ignore_errors=True)
    shutil.copytree(os.path.join(E.WORK, "web"), broken)
    for f in os.listdir(os.path.join(broken, "assets")):
        if re.fullmatch(r"index-[\w-]+\.js", f):
            os.remove(os.path.join(broken, "assets", f))
    scen = args.scenarios.split(",")
    before_nodes = {n["id"] for n in T.hs_nodes()}
    for name in ("station-slow", "station-broken", "station-old"):
        shutil.rmtree(os.path.join(E.WORK, name), ignore_errors=True)
    a = T.TailnetStation("slow", 30194, "e2e-key-slow-" + os.urandom(6).hex(), SLOW_ORIGIN)
    b = WebStation("broken", 30195, "e2e-key-broken-" + os.urandom(6).hex(), broken)
    c = WebStation("old", 30196, "e2e-key-old-" + os.urandom(6).hex(), args.old_web) if args.old_web else None
    rate(None)
    stations = [x for x in (a, b, c) if x is not None]
    for s in stations:
        s.start()
    try:
        start_forwarder(a.port)
        first(a, "first" in scen)
        if "bg" in scen:
            bg(a)
        if "stall" in scen:
            stall(a)
        if "cache" in scen:
            cache(a)
        if "u503" in scen:
            u503(a)
        if "fatal" in scen:
            fatal(b)
        if "old" in scen and c is not None:
            old(c)
    except Exception as e:  # noqa: BLE001
        check("unexpected", False, f"{type(e).__name__}: {e}")
        shot("zz-failure")
    finally:
        rate(None)
        if os.path.exists(os.path.join(CTL, "unavailable")):
            os.remove(os.path.join(CTL, "unavailable"))
        with open(os.path.join(E.OUT, "logcat-slow.txt"), "w") as f:
            f.write(re.sub(r"AUTHURL \S+", "AUTHURL <redacted>", adb("logcat", "-d", "-s", "PF-SHELL", "AndroidRuntime", "chromium")))
        with open(os.path.join(E.OUT, f"{FWD}.log"), "w") as f:
            f.write(T.fwd_log(FWD))
        subprocess.run(["docker", "rm", "-f", FWD], capture_output=True)
        for n in T.hs_nodes():  # the nodes this run registered (forwarder, the app); AND's tshost etc. stay
            if n["id"] not in before_nodes:
                T.hs("nodes", "delete", "--identifier", str(n["id"]), "--force", check_rc=False)
        for s in stations:
            s.stop()
        E.run(["adb", "-s", E.SERIAL, "forward", "--remove", f"tcp:{E.CDP_PORT}"])
    res = E.results
    with open(os.path.join(E.OUT, "e2e-slow-result.json"), "w") as f:
        json.dump({"expect": args.expect, "rate": args.rate, "compress": args.compress, "summary": summary, "passed": sum(r["ok"] for r in res),
                   "failed": sum(not r["ok"] for r in res), "steps": res}, f, indent=2, ensure_ascii=False)
    failed = [r for r in res if not r["ok"]]
    log(f"done: {len(res) - len(failed)} passed, {len(failed)} failed → {E.OUT}")
    return 1 if failed or not res else 0


if __name__ == "__main__":
    sys.exit(main())
