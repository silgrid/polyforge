#!/usr/bin/env python3
"""AND4 end to end on the local Redroid: what the embedded-node shell does when the network moves under it, when the app
idles in the foreground, goes to the background, when the host's tailnet path breaks, when the host restarts, when the
host answers 503 remote-reconnecting, and the 「后台保持连接」 foreground service. Every scenario measures, from logcat and the page itself:
how many recovery flows ran (old builds: 「重连中」 overlay, `reconnect (…)`; new: `conn: recovery start`), whether the page
was reloaded (a marker set in the page through DevTools survives only if not), and whether the page still works after.

    python3 -I e2e/run_e2e_reconnect.py --work <dir> --s0-work <AND S0 work dir> [--apk <redroid apk>] [--skip-web-build]
        [--scenarios second,lp,flap,eth,idle:20,bg:2,bg:15,outage,restart,unavailable,keepalive,hostlist] [--expect new|baseline]

Network lab (e2e/netlab, test only): a second Ethernet network eth1 on its own Docker network with a DHCP server, kept
up by NetHold (app_process, like a phone keeps cellular up beside Wi-Fi); validation probes pointed at valsrv.py, which
fails eth0's probes on demand, so NetworkMonitor marks eth0 unvalidated and the default network moves to eth1 and back
while both stay connected (the Wi-Fi + 5G flap). Two DOCKER-USER rules let eth1 reach the tailnet test hosts; they are
removed at the end; the second network, its DHCP container and the two rules are set up only when a scenario uses eth1
(second, flap). `--expect baseline` records what an old build does (evidence) without judging it.
The lab is run_e2e.py's (PF_REDROID_PREFIX, PF_REDROID_NET, ADB_PORT); PF_REDROID_NET2 is the second network's /24
(default 172.31.227) and PF_E2E_VALSRV_PORT the probe stub's port (default 30199).
Exit 0 only if every check passed (with --expect new).
"""
import argparse
import json
import os
import re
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
ap.add_argument("--scenarios", default="second,lp,flap,eth,idle:20,bg:2,bg:15,outage,restart,unavailable,keepalive,hostlist")
ap.add_argument("--expect", default="new", choices=["new", "baseline"])
args = ap.parse_args()

sys.argv = [sys.argv[0], "--work", args.work, "--s0-work", args.s0_work, "--apk", args.apk] + (["--skip-web-build"] if args.skip_web_build else [])
sys.path.insert(0, HERE)
import run_e2e_ts as T  # noqa: E402

E = T.E


def _run(cmd, **kw):
    """Every subprocess with a deadline: an adb shell on a network that just went away would otherwise hang forever."""
    to = kw.pop("timeout", 180)
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=to, **kw)
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 124, "", "timeout")


E.run = _run
E.SHOTS = os.path.join(E.OUT, "shots-reconnect")
os.makedirs(E.SHOTS, exist_ok=True)
PKG, adb, check, log, shot = E.PKG, E.adb, E.check, E.log, E.shot
NEW = args.expect == "new"
NET2_BASE = os.environ.get("PF_REDROID_NET2", "172.31.227")
NET2, NET2_SUBNET, DHCP = f"{E.PREFIX}-net2", f"{NET2_BASE}.0/24", f"{E.PREFIX}-dhcp2"
REDROID = E.PREFIX
VALSRV_PORT = int(os.environ.get("PF_E2E_VALSRV_PORT", "30199"))
# the scenarios that bring the second network eth1 up
NET2_SCENARIOS = {"second", "flap"}
BAD = os.path.join(E.WORK, "valsrv-bad")
LAB = os.path.join(HERE, "netlab")
summary = []


def sh(cmd, **kw):
    return _run(cmd, **kw)


def root(cmd):
    return adb("shell", f"su 0 sh -c '{cmd}'")


def adb_back():
    """adb rides on eth0: after a network change, reconnect; if eth0 lost its network (eth1 won), fix it from docker exec."""
    for i in range(3):
        sh(["adb", "disconnect", E.SERIAL]); sh(["adb", "connect", E.SERIAL])
        if adb("shell", "echo", "ok").strip() == "ok":
            return True
        if i == 1:
            sh(["docker", "exec", REDROID, "/system/bin/sh", "-c",
                "ip link set eth1 down; ip link set eth0 down; sleep 2; ip link set eth0 up; sleep 8"], timeout=60)
        time.sleep(3)
    return False


# ---------------------------------------------------------------- logcat with wall-clock time (the buffer may wrap)

def lines_since(t0):
    out = []
    for ln in adb("logcat", "-d", "-v", "epoch", "-s", "PF-SHELL", "PF-S0").splitlines():
        m = re.match(r"\s*(\d+\.\d+)\s", ln)
        if m and float(m.group(1)) >= t0:
            out.append(ln)
    return out


def now_dev():
    return float(adb("shell", "date", "+%s.%N").strip()[:17] or time.time())


# ---------------------------------------------------------------- network lab

class Lab:
    def __init__(self):
        self.valsrv = None
        self.holds = {}
        self.rules = False

    def dex(self):
        out = os.path.join(E.WORK, "netlab")
        os.makedirs(os.path.join(out, "cls"), exist_ok=True)
        jar = os.path.join(os.environ["ANDROID_HOME"], "platforms/android-36/android.jar")
        r = sh(["javac", "--release", "17", "-nowarn", "-cp", jar, "-d", os.path.join(out, "cls"),
                os.path.join(LAB, "NetTool.java"), os.path.join(LAB, "NetHold.java")])
        assert r.returncode == 0, r.stderr[-800:]
        classes = [os.path.join(out, "cls", f) for f in os.listdir(os.path.join(out, "cls"))]
        r = sh(["d8", "--min-api", "30", "--output", out] + classes)
        assert r.returncode == 0, r.stderr[-800:]
        adb("push", os.path.join(out, "classes.dex"), "/data/local/tmp/nettool.dex", check_rc=True)

    def iptables(self, op):
        rules = [f"-s {NET2_SUBNET} -d {E.NET_BASE}.0/24", f"-s {E.NET_BASE}.0/24 -d {NET2_SUBNET}"]
        cmd = "apk add -q iptables >/dev/null 2>&1; " + "; ".join(f"iptables-nft {op} DOCKER-USER {r} -j ACCEPT" for r in rules)
        r = sh(["docker", "run", "--rm", "--privileged", "--net", "host", "alpine", "sh", "-c", cmd])
        return r.returncode == 0

    def up(self, net2):
        """The probe stub and NetTool always; the second network eth1 (its Docker network, DHCP container and the two
        DOCKER-USER rules) only when `net2` (a scenario uses it)."""
        if net2:
            if sh(["docker", "network", "inspect", NET2]).returncode != 0:
                sh(["docker", "network", "create", "--subnet", NET2_SUBNET, NET2])
            if NET2 not in sh(["docker", "inspect", "-f", "{{json .NetworkSettings.Networks}}", REDROID]).stdout:
                sh(["docker", "network", "connect", "--ip", f"{NET2_BASE}.20", NET2, REDROID])
            if sh(["docker", "inspect", DHCP]).returncode != 0:
                sh(["docker", "run", "-d", "--name", DHCP, "--network", NET2, "--ip", f"{NET2_BASE}.2", "--cap-add", "NET_ADMIN",
                    "--cap-add", "NET_RAW", "alpine", "sh", "-c",
                    f"apk add -q dnsmasq && exec dnsmasq --no-daemon --port=0 --dhcp-range={NET2_BASE}.100,{NET2_BASE}.150,255.255.255.0,1h "
                    f"--dhcp-option=3,{NET2_BASE}.1 --dhcp-option=6,8.8.8.8"])
                time.sleep(15)
            self.rules = self.iptables("-I")
        if os.path.exists(BAD):
            os.remove(BAD)
        self.valsrv = subprocess.Popen([sys.executable, os.path.join(LAB, "valsrv.py"), str(VALSRV_PORT), BAD],
                                       stdout=subprocess.DEVNULL, stderr=open(os.path.join(E.OUT, "valsrv.log"), "a"))
        url = f"http://{E.GW}:{VALSRV_PORT}"
        for k, v in (("captive_portal_http_url", "/generate_204"), ("captive_portal_https_url", "/gen_https_204"),
                     ("captive_portal_fallback_url", "/fb"), ("captive_portal_other_fallback_urls", "/fb2")):
            adb("shell", "settings", "put", "global", k, url + v)
        for k, v in (("captive_portal_http_urls", "/generate_204"), ("captive_portal_https_urls", "/gen_https_204")):
            adb("shell", "device_config", "put", "connectivity", k, url + v)
        self.dex()
        # NetworkMonitor reads the probe URLs when a network is created: recreate eth0's network once (before the app
        # runs). eth1 goes down first: two equally scored networks, the one that comes first stays default (and the
        # other is torn down unless held), and adb lives on eth0.
        root("nohup sh -c \"ip link set eth1 down; ip link set eth0 down; sleep 2; ip link set eth0 up\" >/dev/null 2>&1 &")
        time.sleep(12)
        adb_back()
        return self.wait_validated("eth0", 30) and self.wait_default("eth0", 5)

    def networks(self):
        """{iface: (netId, validated)} and the default netId, from dumpsys connectivity."""
        out = adb("shell", "dumpsys", "connectivity")
        nets = {}
        for m in re.finditer(r"NetworkAgentInfo\{network\{(\d+)\}.*?Score\(Policies : ([A-Z_&]*).*?InterfaceName: (\w+)", out):
            nets[m.group(3)] = (int(m.group(1)), "IS_VALIDATED" in m.group(2))
        d = re.search(r"Active default network: (\d+)", out)
        return nets, int(d.group(1)) if d else None

    def wait_validated(self, iface, timeout):
        end = time.time() + timeout
        while time.time() < end:
            n, _ = self.networks()
            if n.get(iface, (0, False))[1]:
                return True
            time.sleep(1)
        return False

    def wait_default(self, iface, timeout):
        end = time.time() + timeout
        while time.time() < end:
            n, d = self.networks()
            if iface in n and n[iface][0] == d:
                return True
            time.sleep(1)
        return False

    def report(self, iface):
        n, _ = self.networks()
        if iface in n:
            root(f"CLASSPATH=/data/local/tmp/nettool.dex app_process / NetTool report {n[iface][0]} false")

    def hold(self, iface):
        """Keeps `iface`'s network up while it is not the default (a phone keeps Wi-Fi and cellular both connected)."""
        p = self.holds.get(iface)
        if iface == "eth1":
            root("ip link set eth1 up")
        if p is None or p.poll() is not None:
            self.holds[iface] = subprocess.Popen(E.ADB + ["shell", f"su 0 sh -c 'CLASSPATH=/data/local/tmp/nettool.dex exec app_process / NetHold {iface}'"],
                                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return self.wait_validated(iface, 60)

    def release(self, iface):
        p = self.holds.pop(iface, None)
        if p is not None:
            root(f"pkill -f \"NetHold {iface}\"")
            p.terminate()
        if iface == "eth1":
            # eth1 only exists during the scenarios that need it: an idle second network could win the default when
            # eth0 is re-evaluated, and adb lives on eth0.
            root("ip link set eth1 down")

    def hold_eth1(self):
        return self.hold("eth1")

    def release_eth1(self):
        self.release("eth1")

    def down(self):
        if not self.wait_default("eth0", 1):
            self.hold("eth0"); self.release("eth1"); time.sleep(5)
        self.release_eth1()
        self.release("eth0")
        if self.valsrv:
            self.valsrv.terminate()
        if os.path.exists(BAD):
            os.remove(BAD)
        for k in ("captive_portal_http_url", "captive_portal_https_url", "captive_portal_fallback_url", "captive_portal_other_fallback_urls"):
            adb("shell", "settings", "delete", "global", k)
        for k in ("captive_portal_http_urls", "captive_portal_https_urls"):
            adb("shell", "device_config", "delete", "connectivity", k)
        if self.rules:
            self.iptables("-D")
        # eth0's NetworkMonitor still holds the stub's URLs: recreate its network with the defaults.
        root("nohup sh -c \"ip link set eth1 down; ip link set eth0 down; sleep 2; ip link set eth0 up\" >/dev/null 2>&1 &")
        time.sleep(12)
        adb_back()


LAB_ = Lab()


# ---------------------------------------------------------------- measuring a scenario

def set_marker(tag):
    E.cdp(f"window.__pfMarker = '{tag}'; 1")


def page_ok(origin, timeout=40):
    st = E.wait_page(origin, timeout)
    return st if st and st.get("authenticated") else None


def measure(name, t0, origin, marker, expect_recoveries=0, allow_more=False, extra=None):
    ls = lines_since(t0)
    old_reconnects = [ln for ln in ls if "reconnect (" in ln]
    recoveries = [ln for ln in ls if re.search(r"conn: .*recovery start", ln)]
    net = [ln.split(": ", 1)[-1] for ln in ls if re.search(r"PF-S0.*network \w+ net=", ln)]
    decisions = [ln.split("PF-SHELL: ", 1)[-1] for ln in ls if "conn: " in ln]
    st = page_ok(origin)
    kept = bool(st) and st.get("marker") == marker
    row = {"scenario": name, "networkEvents": len(net), "realTrue": sum("real=true" in x for x in net),
           "oldReconnectOverlay": len(old_reconnects), "recoveryBar": len(recoveries), "pageKept": kept,
           "pageWorks": bool(st), "net": net[:30], "decisions": decisions[:40]}
    if extra:
        row.update(extra)
    summary.append(row)
    with open(os.path.join(E.OUT, f"scenario-{name}.json"), "w") as f:
        json.dump(row, f, indent=1, ensure_ascii=False)
    shown = len(old_reconnects) + len(recoveries)
    if NEW:
        okrec = shown == expect_recoveries or (allow_more and shown >= expect_recoveries)
        check(f"{name}: page kept (no reload) and working; recoveries {shown} (expected {expect_recoveries}{'+' if allow_more else ''})",
              kept and okrec and not old_reconnects, json.dumps({k: row[k] for k in ("networkEvents", "realTrue", "recoveryBar", "pageKept", "pageWorks")}))
    else:
        log(f"BASELINE {name}: " + json.dumps({k: row[k] for k in ("networkEvents", "realTrue", "oldReconnectOverlay", "pageKept", "pageWorks")}))
    return row


# ---------------------------------------------------------------- scenarios

def sc_second(origin):
    """A second network comes up and goes away while the default stays (Wi-Fi + 5G both up)."""
    LAB_.release_eth1(); time.sleep(40)
    set_marker("second"); t0 = now_dev()
    up = LAB_.hold_eth1(); time.sleep(10)
    LAB_.release_eth1(); time.sleep(40)
    measure("second", t0, origin, "second", extra={"eth1Validated": up})


def sc_lp(origin):
    """LinkProperties only: an IPv6 global address appears and goes (privacy-address rotation), plus an extra IPv4."""
    set_marker("lp"); t0 = now_dev()
    root("ip -6 addr add 2001:db8:5::20/64 dev eth0"); time.sleep(6)
    root("ip -6 addr add 2001:db8:5::21/64 dev eth0; ip -6 addr del 2001:db8:5::20/64 dev eth0"); time.sleep(6)
    root("ip -6 addr del 2001:db8:5::21/64 dev eth0"); time.sleep(6)
    measure("lp", t0, origin, "lp")


def sc_flap(origin):
    """The default network moves eth0 → eth1 → eth0 (eth0 loses and regains validation) while both stay connected."""
    held = LAB_.hold("eth0") and LAB_.hold_eth1()
    time.sleep(5)
    set_marker("flap"); t0 = now_dev()
    # eth0 fails validation → the default moves to eth1 (eth0 stays connected, held)
    open(BAD, "w").write(f"{E.NET_BASE}.20\n")
    LAB_.report("eth0")
    to1 = LAB_.wait_default("eth1", 40)
    adb_back()
    shot("flap-a-on-eth1")
    os.remove(BAD)
    LAB_.report("eth0")
    LAB_.wait_validated("eth0", 30)
    time.sleep(10)
    # eth1 fails validation → back to eth0; then eth1 validates again (both up, eth0 default)
    open(BAD, "w").write(f"{NET2_BASE}.\n")
    LAB_.report("eth1")
    to0 = LAB_.wait_default("eth0", 40)
    adb_back()
    os.remove(BAD)
    LAB_.report("eth1")
    time.sleep(12)
    shot("flap-b-back-on-eth0")
    measure("flap", t0, origin, "flap", extra={"held": held, "movedToEth1": to1, "movedBack": to0})
    LAB_.release_eth1()
    LAB_.release("eth0")


def sc_eth(origin, down_s=4):
    """A real outage: eth0 down for `down_s` seconds (default 4; no other network), as Wi-Fi → nothing → Wi-Fi; the
    page must come back without a tap."""
    name = "eth" if down_s == 4 else f"eth{down_s}"
    LAB_.release_eth1(); time.sleep(3)
    set_marker(name); t0 = now_dev()
    # eth1 down meanwhile, else it becomes the default and eth0 (adb) is torn down when it comes back
    root(f"nohup sh -c \"ip link set eth1 down; sleep 1; ip link set eth0 down; sleep {down_s}; ip link set eth0 up\" >/dev/null 2>&1 &")
    time.sleep(16 + down_s)
    adb_back()
    time.sleep(8)
    measure(name, t0, origin, name, expect_recoveries=0, allow_more=True)


def sc_idle(origin, minutes):
    set_marker(f"idle{minutes}"); t0 = now_dev()
    adb("shell", "svc", "power", "stayon", "true")
    end = time.time() + minutes * 60
    while time.time() < end:
        time.sleep(min(60, max(1, end - time.time())))
        adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    measure(f"idle{minutes}", t0, origin, f"idle{minutes}")


def sc_bg(origin, minutes):
    set_marker(f"bg{minutes}"); t0 = now_dev()
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(minutes * 60)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    time.sleep(0.6)
    shot(f"bg{minutes}-foreground")
    time.sleep(15)
    ls = lines_since(t0)
    closed = any("closing node" in ln for ln in ls)
    exp = 1 if minutes >= 10 else 0
    row = measure(f"bg{minutes}", t0, origin, f"bg{minutes}", expect_recoveries=exp, extra={"nodeClosed": closed})
    if NEW:
        check(f"bg{minutes}: node {'closed after 10 min' if minutes >= 10 else 'kept (< 10 min)'}", closed == (minutes >= 10), str(closed))
    return row


def sc_outage(origin):
    """The tailnet path breaks (forwarder paused 75 s): recovery bar, then the error state with 重试; back after 重试."""
    set_marker("outage"); t0 = now_dev()
    sh(["docker", "pause", T.FWD])
    LAB_.report("eth0")  # any network event: the shell probes, the probe fails
    root("ip -6 addr add 2001:db8:5::30/64 dev eth0")
    time.sleep(17)  # the quiet probe (12 s) fails first, then the bar (after 600 ms)
    shot("outage-a-bar")
    err = E.wait_for(70, desc="web-error")
    shot("outage-b-error")
    sh(["docker", "unpause", T.FWD])
    ok = False
    if err is not None:  # (no network event first: one would retry by itself)
        E.tap_text("重试")
        ok = page_ok(origin, 40) is not None
    root("ip -6 addr del 2001:db8:5::30/64 dev eth0")
    ls = lines_since(t0)
    check("outage: probe fails → 「正在恢复连接」 bar → error state with 重试 → 重试 brings the page back",
          err is not None and ok and any(re.search(r"conn: .*recovery start", ln) for ln in ls) and any(re.search(r"conn: .*→ failed", ln) for ln in ls),
          json.dumps({"error": (err.get("text") or "")[:60] if err is not None else None, "afterRetry": ok}, ensure_ascii=False))
    shot("outage-c-after-retry")


def sc_restart(station, down_s=15):
    """The host restarts: its station process stops for `down_s` seconds and starts again on the same state, key and
    port, while the tailnet path (node, forwarder) stays up — a station crash or a Bundle switch the launcher restarts.
    No network event reaches the shell, so the page reconnects by itself: its own connection bar (ConnectionBar.tsx)
    shows a link to the host down while the host is away (its short requests, or its event stream when one is open)
    and leaves once they answer again; the page is kept (no reload), its device login still good, no error state from
    the shell, working within a minute of the host's return."""
    origin = station.origin
    bar_js = ("(() => { const b = document.querySelector('.connection-bar'); "
              "return b ? { phase: b.dataset.phase, sources: b.dataset.sources } : { phase: 'hidden', sources: '' }; })()")
    set_marker("restart"); t0 = now_dev()
    station.stop()
    time.sleep(down_s)
    shot("restart-a-host-down")
    err_down = E.find(desc="web-error")
    bar_down = E.cdp(bar_js)
    station.start()
    back = time.time()
    st = page_ok(origin, 60)
    bar_back = bar_down
    end = time.time() + 60
    while time.time() < end:
        bar_back = E.cdp(bar_js)
        if bar_back.get("phase") != "down":
            break
        time.sleep(1)
    took = time.time() - back
    shot("restart-b-host-back")
    row = measure("restart", t0, origin, "restart", expect_recoveries=0, allow_more=True,
                  extra={"downSeconds": down_s, "secondsToWork": round(took, 1), "barWhileDown": bar_down, "barAfter": bar_back})
    if NEW:
        check("restart: the page's own bar shows the host down while it is away, and leaves once it is back",
              bar_down.get("phase") == "down" and bar_back.get("phase") != "down",
              json.dumps({"whileDown": bar_down, "after": bar_back}))
        check("restart: no shell error state while the host restarts, the page works again within 60 s of its return",
              err_down is None and st is not None and E.find(desc="web-error") is None,
              json.dumps({"errorWhileDown": err_down is not None, "works": st is not None, "seconds": round(took, 1)}))
    return row


def sc_unavailable(origin):
    """Host answers 503 remote-reconnecting (Retry-After 2) for ~8 s: a device login (re-open) and a main-frame load both
    wait it out under 「正在恢复连接…」 instead of showing the host's sentence."""
    flag = "/state/unavailable"
    sh(["docker", "exec", T.FWD, "touch", flag])
    t0 = now_dev()
    E.hook("--ez", "pf.relogin", "true")
    time.sleep(3)
    shot("unavailable-a-bar")
    time.sleep(6)
    sh(["docker", "exec", T.FWD, "rm", "-f", flag])
    st = page_ok(origin, 60)
    ls = lines_since(t0)
    err = E.find(desc="web-error")
    retries = [ln for ln in ls if "conn: host reconnecting" in ln]
    check("unavailable: 503 remote-reconnecting retried under the bar (Retry-After), page then loads, no error shown",
          st is not None and retries and err is None, json.dumps({"retries": len(retries), "loaded": bool(st)}))
    # The page itself reloads during the window (main frame 503) → the shell reloads after Retry-After.
    sh(["docker", "exec", T.FWD, "touch", flag])
    t1 = now_dev()
    E.cdp("setTimeout(() => location.reload(), 10); 1")
    time.sleep(5)
    sh(["docker", "exec", T.FWD, "rm", "-f", flag])
    st = page_ok(origin, 60)
    ls = lines_since(t1)
    check("unavailable: main-frame 503 → shell reloads after Retry-After, no error text",
          st is not None and any("conn: host reconnecting" in ln for ln in ls) and E.find(desc="web-error") is None, str(bool(st)))
    fl = T.fwd_log(T.FWD)
    check("unavailable: the forwarder really answered 503", "503 unavailable" in fl, str(fl.count("503 unavailable")))


def sc_keepalive(origin, minutes=12):
    T.back_to_list()
    E.tap_text("设置")
    E.wait_for(10, desc="ts-mode-embedded")
    E.tap(E.scroll_to(desc="keep-alive-switch"))
    allow = E.wait_for(4, rid="com.android.permissioncontroller:id/permission_allow_button")
    if allow is not None:  # installed with -g: normally already granted
        E.tap(allow)
    time.sleep(2)
    shot("keepalive-a-settings-on")
    svc = adb("shell", "dumpsys", "activity", "services", PKG)
    notif = adb("shell", "dumpsys", "notification", "--noredact")
    running = "KeepAliveService" in svc and "isForeground=true" in svc
    check("keepalive: switch on → foreground service (specialUse) with a notification", running and PKG in notif,
          json.dumps({"service": "KeepAliveService" in svc, "foreground": "isForeground=true" in svc, "notification": PKG in notif}))
    T.back_to_list()
    E.tap(E.wait_for(desc=f"host-{origin}"))
    page_ok(origin)
    set_marker("keepalive"); t0 = now_dev()
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    time.sleep(minutes * 60)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    time.sleep(12)
    ls = lines_since(t0)
    closed = any("closing node" in ln for ln in ls)
    measure("keepalive-bg", t0, origin, "keepalive", extra={"nodeClosed": closed, "minutes": minutes})
    check(f"keepalive: {minutes} min in the background, node never closed", not closed, str(closed))
    T.back_to_list()
    E.tap_text("设置")
    E.wait_for(10, desc="ts-mode-embedded")
    E.tap(E.scroll_to(desc="keep-alive-switch"))
    time.sleep(3)
    svc = adb("shell", "dumpsys", "activity", "services", PKG)
    check("keepalive: switch off → service stopped", "KeepAliveService" not in svc)
    shot("keepalive-b-settings-off")


STATUS_PREFIXES = ("在线", "离线 · ", "被拒绝 · ", "检查中…")


def row_lines(seconds, until=None):
    """The host row's status line on the host list (one host), each change in order, for `seconds` or until `until`
    (a line) has stood for 3 s."""
    seen, end, since = [], time.time() + seconds, None
    while time.time() < end:
        t = next((n.get("text") for n in E.nodes() if (n.get("text") or "").startswith(STATUS_PREFIXES)), None)
        if t and (not seen or seen[-1] != t):
            seen.append(t)
            since = time.time()
        if until is not None and seen and seen[-1] == until and time.time() - since >= 3:
            break
        time.sleep(0.3)
    return seen


def back_from_background(bg_s, late_s=None):
    """HOME for `bg_s` seconds (the node closes after pf.bgCloseSec), then the app again (the list in front). With
    `late_s`: the host's tailnet path (its forwarder) is paused meanwhile and comes back `late_s` seconds after the node
    is Running again — the path to the host not ready yet when the node turns Running."""
    t0 = now_dev()
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    if late_s is not None:
        sh(["docker", "pause", T.FWD])
    time.sleep(bg_s)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    if late_s is not None:
        end = time.time() + 30
        while time.time() < end and not any("PF-S0" in ln and "state Running" in ln for ln in lines_since(t0)):
            time.sleep(0.3)
        time.sleep(late_s)
        sh(["docker", "unpause", T.FWD])
    lines = row_lines(40, until="在线")
    closed = any("closing node" in ln for ln in lines_since(t0))
    return lines, closed


def sc_hostlist(origin, bg_s=25):
    """ANDSTATUS (owner 12-05): the host list's status of a tailnet host the embedded node carries. On the list after a
    background close (pf.bgCloseSec 5) and the node's restart on return, the row must end 在线 and never say 连不上主机,
    also when the host's path comes back only 5.5 s after the node is Running (the old list probed once, the moment
    the node turned Running, and kept that failure); 「⋯ › 刷新状态」 looks again (检查中… then 在线); a network change
    while the list is shown looks again by itself. `--expect baseline` records what an old build's row shows."""
    E.cdp("window.polyforgeClient.openHostList(); 1")
    listed = E.wait_for(15, text="扫码添加") is not None
    first = row_lines(15, until="在线")
    shot("hostlist-a-list")
    E.hook("--ei", "pf.bgCloseSec", "5")
    after_bg, closed = back_from_background(bg_s)
    shot("hostlist-b-after-background")
    late, closed_late = back_from_background(bg_s, late_s=5.5)
    shot("hostlist-c-after-background-late-path")
    t0 = now_dev()
    row = {"scenario": "hostlist", "listed": listed, "first": first, "afterBackground": after_bg, "nodeClosed": closed,
           "afterBackgroundLatePath": late, "nodeClosedLate": closed_late}
    if NEW:
        check("hostlist: the list shows the tailnet host 在线", listed and bool(first) and first[-1] == "在线", json.dumps(first, ensure_ascii=False))
        for what, lines, cl in (("", after_bg, closed), (", the host's path back 5.5 s after Running", late, closed_late)):
            check(f"hostlist: back from a background close (node closed and restarted){what}: the row ends 在线, never 连不上主机",
                  cl and bool(lines) and lines[-1] == "在线" and not any("连不上主机" in x for x in lines),
                  json.dumps(lines, ensure_ascii=False))
        # 刷新状态 while the host's path is paused: the look shows 检查中… (a probe without an answer is tried again)
        # and ends 在线 once the path is back.
        more = E.find(contains="更多：")
        refreshed = []
        if more is not None:
            sh(["docker", "pause", T.FWD])
            E.tap(more)
            E.tap_text("刷新状态")
            refreshed = row_lines(7)
            shot("hostlist-d-refreshing")
            sh(["docker", "unpause", T.FWD])
            refreshed += row_lines(25, until="在线")
        shot("hostlist-e-refreshed")
        noted = any("host list: 刷新状态" in ln for ln in lines_since(t0))
        row["refresh"] = refreshed
        check("hostlist: ⋯ › 刷新状态 looks again: 检查中… while the host does not answer, then 在线",
              noted and "检查中…" in refreshed and refreshed[-1] == "在线", json.dumps(refreshed, ensure_ascii=False))
        t1 = now_dev()
        root("ip -6 addr add 2001:db8:5::31/64 dev eth0")
        net = row_lines(15, until="在线")
        root("ip -6 addr del 2001:db8:5::31/64 dev eth0")
        relooked = any("host list: network changed" in ln for ln in lines_since(t1))
        row["network"] = net
        check("hostlist: a network change while the list is shown looks at the host again (ends 在线)",
              relooked and bool(net) and net[-1] == "在线", json.dumps(net, ensure_ascii=False))
    else:
        log("BASELINE hostlist: " + json.dumps(row, ensure_ascii=False))
    E.hook("--ei", "pf.bgCloseSec", "0")
    summary.append(row)
    with open(os.path.join(E.OUT, "scenario-hostlist.json"), "w") as f:
        json.dump(row, f, indent=1, ensure_ascii=False)
    E.tap(E.wait_for(10, desc=f"host-{origin}"))
    page_ok(origin, 60)
    return row


# ---------------------------------------------------------------- setup and run

def setup():
    log("fresh install, test CA, login through the debug hook, pair the tailnet station")
    adb("uninstall", PKG)
    adb("install", "-g", args.apk, check_rc=True)
    adb("logcat", "-G", "16M")
    adb("push", f"{args.s0_work}/ca/ca.crt", "/data/local/tmp/s0-ca.pem")
    adb("shell", f"run-as {PKG} sh -c 'mkdir -p files && cp /data/local/tmp/s0-ca.pem files/test-ca.pem'")
    adb("logcat", "-c")
    E.hook("--es", "pf.control", T.CONTROL)
    time.sleep(4)
    t0 = time.time()
    E.hook("--ez", "pf.tsLogin", "true")
    reg = T.register_login(0)
    running = T.wait_lc(r"state Running", 60)
    time.sleep(3)
    adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
    check("setup: logged in to the private Headscale", reg and running is not None, f"{time.time() - t0:.0f} s")


def main():
    if not args.skip_web_build or not os.path.isdir(os.path.join(E.WORK, "web")):
        r = E.run(["npx", "vite", "build", "--config", "vite.web.config.ts", "--outDir", os.path.join(E.WORK, "web"), "--emptyOutDir"],
                  cwd=os.path.join(E.V, "client"))
        assert r.returncode == 0, r.stderr[-2000:]
    os.makedirs(os.path.join(E.WORK, "bin"), exist_ok=True)
    r = E.run(["go", "build", "-trimpath", "-o", os.path.join(E.WORK, "bin", "e2e-forward"), "./cmd/e2e-forward"],
              cwd=os.path.join(ROOT, "tsbridge"), env={**os.environ, "CGO_ENABLED": "0"})
    assert r.returncode == 0, r.stderr[-2000:]
    before_nodes = {n["id"] for n in T.hs_nodes()}
    E.shutil.rmtree(os.path.join(E.WORK, "station-ts"), ignore_errors=True)
    a = T.TailnetStation("ts", 30192, "e2e-key-ts-" + os.urandom(6).hex(), T.TS_ORIGIN)
    a.start()
    try:
        net2 = any(s.partition(":")[0] in NET2_SCENARIOS for s in args.scenarios.split(","))
        check(f"lab: probe stub{', second network, eth1 route' if net2 else ''}", LAB_.up(net2))
        T.start_forwarder(T.FWD, "station", a.port, "-unavailable-file /state/unavailable")
        setup()
        url = a.pairing_url()
        E.feed_qr(E.qr_png(url, "qr-ts.png"))
        E.wait_for(30, text=a.origin)
        time.sleep(1)
        E.tap_text("添加", 40)
        check("setup: paired, tailnet page loaded", page_ok(a.origin, 60) is not None)
        for s in args.scenarios.split(","):
            name, _, n = s.partition(":")
            log(f"scenario {s}")
            simple = {"second": sc_second, "lp": sc_lp, "flap": sc_flap, "outage": sc_outage, "unavailable": sc_unavailable,
                      "hostlist": sc_hostlist}
            try:
                if name in simple:
                    simple[name](a.origin)
                elif name == "idle":
                    sc_idle(a.origin, int(n))
                elif name == "bg":
                    sc_bg(a.origin, int(n))
                elif name == "keepalive":
                    sc_keepalive(a.origin, int(n) if n else 12)
                elif name == "restart":
                    sc_restart(a, int(n) if n else 15)
                elif name == "eth":
                    sc_eth(a.origin, int(n) if n else 4)
                else:
                    raise ValueError(f"unknown scenario {s}")
            except Exception as e:  # noqa: BLE001
                check(f"{s}: unexpected", False, f"{type(e).__name__}: {e}")
                shot(f"zz-{name}-failure")
                adb("shell", "am", "start", "-n", f"{PKG}/.MainActivity")
                E.tap(E.wait_for(10, desc=f"host-{a.origin}")) if E.find(desc=f"host-{a.origin}") is not None else None
                page_ok(a.origin, 30)
    except Exception as e:  # noqa: BLE001
        check("unexpected", False, f"{type(e).__name__}: {e}")
        shot("zz-failure")
    finally:
        with open(os.path.join(E.OUT, "logcat-reconnect.txt"), "w") as f:
            f.write(re.sub(r"AUTHURL \S+", "AUTHURL <redacted>", adb("logcat", "-d", "-v", "epoch", "-s", "PF-SHELL", "PF-S0", "AndroidRuntime")))
        try:
            d = T.diag()
            with open(os.path.join(E.OUT, "diag-reconnect.json"), "w") as f:
                json.dump(d, f, indent=1, ensure_ascii=False)
        except Exception:  # noqa: BLE001
            pass
        with open(os.path.join(E.OUT, f"{T.FWD}.log"), "w") as f:
            f.write(T.fwd_log(T.FWD))
        sh(["docker", "rm", "-f", T.FWD])
        for n in T.hs_nodes():
            if n["id"] not in before_nodes:
                T.hs("nodes", "delete", "--identifier", str(n["id"]), "--force", check_rc=False)
        LAB_.down()
        adb("shell", "svc", "power", "stayon", "false")
        a.stop()
    res = E.results
    with open(os.path.join(E.OUT, "e2e-reconnect-result.json"), "w") as f:
        json.dump({"expect": args.expect, "passed": sum(r["ok"] for r in res), "failed": sum(not r["ok"] for r in res),
                   "steps": res, "scenarios": summary}, f, indent=2, ensure_ascii=False)
    failed = [r for r in res if not r["ok"]]
    log(f"done: {len(res) - len(failed)} passed, {len(failed)} failed → {E.OUT}")
    return 1 if failed or not res else 0


if __name__ == "__main__":
    sys.exit(main())
