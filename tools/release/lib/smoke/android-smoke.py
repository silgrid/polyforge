#!/usr/bin/env python3
"""android-smoke.py: the release's Android cold-start smoke (lane TESTA, Lody item 1), on a fresh Redroid.

The released APK is arm64-v8a and Redroid is x86_64: natively the released file cannot run there. The pinned Redroid
image does carry an arm64 native bridge (ro.dalvik.vm.native.bridge=libnb.so, abilist x86_64,arm64-v8a; TESTA found
it), so the released bytes do run, but through binary translation, which is not an arm64 phone. The smoke therefore
runs both, each from a fresh install: the x86_64 `redroid` build of the SAME source (native), and the released APK
itself (translated; skipped with a WARN when the device lists no arm64-v8a). `same-source` proves the x86_64 build's
source is the released APK's: the arm64 `debug` build of it must be the released APK (byte for byte, or the same
entries when only the signature block differs), and the x86_64 build must carry the released versionName,
versionCode and signing certificate.

  android-smoke.py same-source --release APK --rebuilt APK --smoke APK
  android-smoke.py same-source-arm64 --release APK --rebuilt APK
  android-smoke.py run --apk SMOKE_APK [--release-apk APK] --station DIR --web DIR --work DIR
                       --prefix pf286-smoke-redroid-<tag> [--deadline EPOCH] [--image REDROID_IMAGE]
  android-smoke.py --self-test

run: a new Redroid container (<prefix>, its own network <prefix>-net and /data volume <prefix>-data, adb on a free
127.0.0.1 port; all removed at the end, nothing else touched), the release's own station and page (the Bundle's
station and web components) on the network's gateway with a throwaway key and fresh state per pass. Steps, for
the x86_64 build and then the released APK (step names say which):
  01 install, notifications granted (the first start would ask), cold start (am start -W after force-stop)
  02 the host list renders (empty state, add buttons)
  03 manual entry (address + host key, cleartext confirm)   04 the host page loads through the shell: signed in,
     data-shell=android, the app shell rendered, no fatal-start marker
  05 the host revokes the device; cold start → the shell clears the credential (dialog, no cred-* file, 已被移除)
  06 no crash/ANR of the app in logcat; the host key never in logcat
Evidence (always): <work>/out/{result.json, shots/<pass>/NN-*.png, logcat-<pass>.txt, logcat-crash-<pass>.txt,
station-<pass>.log}; on a failure also ui-*.xml dumps. Exit 0 only when every step passed within the deadline.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

REDROID_IMAGE = "redroid/redroid:15.0.0_64only-latest@sha256:b51bde9cef80f7bd7581148192f2b2f4d41f23c6344cfe88eceeb8ddd67490ee"
HERE = os.path.dirname(os.path.abspath(__file__))
# The shell's own words and content descriptions (V/android Screens.kt; AND4 owns them). One place to follow a rename.
UI = {
    "empty": ["还没有主机"], "scan": "扫码添加", "manual": "手动填写", "add": "添加", "continue": "继续",
    "cleartext": "明文连接", "revoked": "已被主机移除", "back_to_list": "返回主机列表",
    "manual_address": "manual-address", "manual_key": "manual-key", "badge_revoked": "badge-已被移除",
}
# The page's boot marker (lane TESTB, V/client README「页面启动标记」, src/renderer/boot-guard.js, test/boot-marker.mjs):
# <html data-pf-boot="ready"> once the first screen rendered, or data-pf-fatal="<code>" with window.__pfFatal = {code,
# message, at} and the 「Polyforge 页面无法启动」 screen. A page with the guard (window.__pfBoot) must reach ready with
# no fatal; a page built before TESTB has no guard: then the app-shell elements must be there and the older fatal
# surface (main.standalone[role=alert]) must not. Same reading as test/boot-marker.mjs readBoot(), over CDP.
BOOT_PROBE = """(() => {
  const d = document.documentElement.dataset;
  const f = window.__pfFatal;
  const old = document.querySelector('main.standalone[role=alert]')?.textContent ?? null;
  return { guard: typeof window.__pfBoot === 'object', boot: d.pfBoot ?? null,
    fatal: d.pfFatal ?? (f ? f.code : null) ?? (old ? 'standalone' : null),
    fatalMessage: f ? f.message : old };
})()"""
SHELL_PROBE = """(async () => {
  const auth = await fetch('/api/web-auth').then(r => r.json()).catch(() => ({}));
  return { url: location.origin + location.pathname, shell: document.documentElement.dataset.shell ?? null,
    authenticated: auth.authenticated ?? null, device: auth.device?.id ?? null,
    rendered: (document.getElementById('root')?.childElementCount ?? 0) > 0,
    appShell: !!document.querySelector('.shell-mobile-nav, [class*="shell"]'),
    marker: %s, text: document.body.innerText.slice(0, 300) };
})()""" % BOOT_PROBE


def boot_verdict(marker):
    """(ok, detail) of a BOOT_PROBE result: fatal never; with the guard the page must be ready."""
    if not isinstance(marker, dict):
        return False, "读不到页面状态"
    if marker.get("fatal"):
        return False, f"致命启动标记 {marker['fatal']}：{(marker.get('fatalMessage') or '')[:160]}"
    if marker.get("guard"):
        return (marker.get("boot") == "ready"), f"data-pf-boot={marker.get('boot')}"
    return True, "页面没有启动标记（TESTB 之前构建的页面）：只核对应用外壳与旧的致命画面"


# ---------------------------------------------------------------- pure helpers (self-tested)

def parse_badging(text):
    m = re.search(r"^package: name='([^']*)' versionCode='([^']*)' versionName='([^']*)'", text, re.M)
    abi = re.search(r"^native-code: (.*)$", text, re.M)
    activity = re.search(r"^launchable-activity: name='([^']*)'", text, re.M)
    return {"package": m.group(1), "versionCode": m.group(2), "versionName": m.group(3),
            "activity": activity.group(1) if activity else None,
            "abi": abi.group(1).replace("'", "").split() if abi else [],
            "debuggable": "application-debuggable" in text} if m else None


def launcher_component(facts):
    """The package/activity component am start needs, from aapt2 badging."""
    pkg, activity = facts.get("package"), facts.get("activity")
    return f"{pkg}/{activity}" if pkg and activity else None


def parse_cert(text):
    m = re.search(r"^Signer #1 certificate SHA-256 digest: ([0-9a-f]{64})$", text, re.M)
    return m.group(1) if m else None


def apk_entries(path):
    """{entry: sha256} without the v1 signature files (the v2+ signing block is not an entry)."""
    out = {}
    with zipfile.ZipFile(path) as z:
        for n in z.namelist():
            if re.match(r"META-INF/(?:MANIFEST\.MF|[^/]+\.(?:SF|RSA|DSA|EC))$", n):
                continue
            out[n] = hashlib.sha256(z.read(n)).hexdigest()
    return out


def entry_diff(a, b):
    return sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))


def crash_lines(main_log, crash_log, pkg):
    """The app's crashes in a logcat: the crash buffer, FATAL EXCEPTION blocks, ANRs and native fatal signals."""
    bad = [l for l in crash_log.splitlines() if pkg in l]
    lines = main_log.splitlines()
    for i, l in enumerate(lines):
        if "FATAL EXCEPTION" in l and any(pkg in x for x in lines[i:i + 4]):
            bad.append(l)
        elif re.search(r"ANR in " + re.escape(pkg) + r"\b", l):
            bad.append(l)
        elif "Fatal signal" in l and pkg in l:
            bad.append(l)
    return bad


def station_argv(station, state):
    """The host's command line: the native host tar's station/station.mjs as the station service runs it, the engine's
    Host file and data directory inside this pass's throwaway state. The path is absolute: the station runs in its own
    directory."""
    return ["node", "--disable-warning=ExperimentalWarning", os.path.join(os.path.abspath(station), "station.mjs"),
            "--config", os.path.join(state, "config.toml"), "--data-dir", os.path.join(state, "data")]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_node(nodes, text=None, contains=None, desc=None):
    for n in nodes:
        if text is not None and n.get("text") != text:
            continue
        if contains is not None and contains not in (n.get("text") or "") + (n.get("content-desc") or ""):
            continue
        if desc is not None and n.get("content-desc") != desc:
            continue
        return n
    return None


def center(n):
    a, b, c, d = map(int, re.findall(r"\d+", n.get("bounds")))
    return (a + c) // 2, (b + d) // 2


# ---------------------------------------------------------------- same-source

def tool(name):
    bt = os.environ.get("ANDROID_BUILD_TOOLS")
    if not bt:
        base = os.path.expanduser("~/Android/Sdk/build-tools")
        bt = os.path.join(base, sorted(os.listdir(base), key=lambda v: [int(x) for x in re.findall(r"\d+", v)])[-1])
    return os.path.join(bt, name)


def apk_facts(path):
    b = subprocess.run([tool("aapt2"), "dump", "badging", path], capture_output=True, text=True)
    c = subprocess.run([tool("apksigner"), "verify", "--print-certs", path], capture_output=True, text=True)
    facts = parse_badging(b.stdout) or {}
    facts["cert"] = parse_cert(c.stdout)
    facts["sha256"] = hashlib.sha256(open(path, "rb").read()).hexdigest()
    return facts


def print_release(path, r):
    print(f"INFO 发布的 APK：{path}\n     sha256 {r['sha256']}，包名 {r.get('package')}，ABI {','.join(r.get('abi', []))}，"
          f"versionName {r.get('versionName')} versionCode {r.get('versionCode')}，证书 {r.get('cert')}，"
          f"debuggable={r.get('debuggable')}")


def arm64_matches(release, rebuilt, r, d):
    """(ok) whether the arm64 rebuild is the release APK: same package, byte for byte or entry for entry."""
    ok = True
    if r.get("package") == d.get("package"):
        print(f"PASS 同一源码重建的 arm64 debug APK 包名 = 发布 APK 的包名（{r.get('package')}）")
    else:
        ok = False
        print(f"FAIL 同一源码重建的 arm64 debug APK 包名 {d.get('package')} ≠ 发布 APK 的包名 {r.get('package')}")
    if d["sha256"] == r["sha256"]:
        print(f"PASS 同一源码重建的 arm64 debug APK 与发布 APK 逐字节相同（{d['sha256']}）")
    else:
        diff = entry_diff(apk_entries(release), apk_entries(rebuilt))
        if not diff:
            print("PASS 同一源码重建的 arm64 debug APK 与发布 APK 条目逐个相同（只有签名块不同）")
        else:
            ok = False
            print(f"FAIL 这份源码重建的 arm64 debug APK 不是发布的 APK：{len(diff)} 个条目不同（{', '.join(diff[:8])}）。"
                  "V/android 在 pin 之后变了：用 android-pin.sh 的源码存档，或 ANDROID_SMOKE_SRC=<APK 的源码目录>")
    return ok


def same_source_arm64(release, rebuilt):
    """Only the arm64 rebuild comparison, for dev-publish (which does not run the Redroid smoke)."""
    r, d = apk_facts(release), apk_facts(rebuilt)
    print_release(release, r)
    return 0 if arm64_matches(release, rebuilt, r, d) else 1


def same_source(release, rebuilt, smoke):
    r, d, s = apk_facts(release), apk_facts(rebuilt), apk_facts(smoke)
    print_release(release, r)
    print("INFO 发布的 APK 只含 arm64-v8a，Redroid 是 x86_64：发布文件不能在 Redroid 上原生运行（钉住的 Redroid 镜像带 arm64"
          " 原生桥 libnb.so，只能经二进制翻译跑，不等于真 arm64 手机）。所以冒烟主跑同一源码的 x86_64 redroid 构建（原生），"
          "另经翻译跑一遍发布文件本身；下面先证明这份源码就是发布 APK 的源码。")
    ok = arm64_matches(release, rebuilt, r, d)
    for k in ("package", "versionName", "versionCode", "cert"):
        if r.get(k) and r.get(k) == s.get(k):
            print(f"PASS x86_64 冒烟构建的 {k} = 发布 APK 的 {k}（{r[k]}）")
        else:
            ok = False
            print(f"FAIL x86_64 冒烟构建的 {k} {s.get(k)} ≠ 发布 APK 的 {r.get(k)}")
    if s.get("abi") != ["x86_64"]:
        ok = False
        print(f"FAIL 冒烟构建应只含 x86_64，实际 {s.get('abi')}")
    diff = entry_diff(apk_entries(rebuilt), apk_entries(smoke))
    print(f"INFO x86_64 redroid 构建与 arm64 debug 构建（同一源码）的条目差异 {len(diff)} 个：{', '.join(diff[:12])}"
          "（预期：lib/<abi>/、BuildConfig 所在的 classes*.dex：redroid 构建类型 = debug + x86_64 + S0_LOG_AUTH_URL）")
    return 0 if ok else 1


# ---------------------------------------------------------------- the run

class Smoke:
    def __init__(self, a):
        self.a = a
        self.work = os.path.abspath(a.work)
        self.out = os.path.join(self.work, "out")
        self.pass_name = "x86_64"
        self.pkg = ""
        self.shots = os.path.join(self.out, "shots", self.pass_name)
        os.makedirs(self.shots, exist_ok=True)
        self.results = []
        self.deadline = a.deadline or (time.time() + 600)
        self.port = free_port()
        self.serial = f"127.0.0.1:{self.port}"
        self.cdp_port = free_port()
        self.station = None
        self.key = "smoke-" + os.urandom(8).hex()
        self.gw = None
        self.created = []

    # -- plumbing
    def log(self, msg):
        print(f"[android-smoke {time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)

    def check(self, step, ok, detail=""):
        step = f"[{self.pass_name}] {step}"
        self.results.append({"step": step, "ok": bool(ok), "detail": detail})
        print(f"{'PASS' if ok else 'FAIL'} {step} {detail}".rstrip(), flush=True)
        if not ok:
            self.evidence(step.split()[1])
        return ok

    def left(self):
        return self.deadline - time.time()

    def sh(self, cmd, timeout=120, **kw):
        return subprocess.run(cmd, capture_output=True, text=True, timeout=max(5, min(timeout, self.left() + 30)), **kw)

    def adb(self, *a, timeout=60):
        return self.sh(["adb", "-s", self.serial, *a], timeout=timeout).stdout

    def shot(self, name):
        try:
            png = subprocess.run(["adb", "-s", self.serial, "exec-out", "screencap", "-p"], capture_output=True, timeout=30).stdout
            with open(os.path.join(self.shots, f"{name}.png"), "wb") as f:
                f.write(png)
        except Exception as e:  # noqa: BLE001 - evidence is best effort
            self.log(f"screenshot {name}: {e}")

    def evidence(self, tag):
        self.shot(f"fail-{tag}")
        try:
            self.adb("shell", "uiautomator", "dump", "/data/local/tmp/ui.xml")
            with open(os.path.join(self.out, f"ui-{self.pass_name}-{tag}.xml"), "w") as f:
                f.write(self.adb("shell", "cat", "/data/local/tmp/ui.xml"))
        except Exception as e:  # noqa: BLE001
            self.log(f"ui dump {tag}: {e}")

    def nodes(self):
        for _ in range(3):
            self.adb("shell", "uiautomator", "dump", "/data/local/tmp/ui.xml")
            try:
                return list(ET.fromstring(self.adb("shell", "cat", "/data/local/tmp/ui.xml")).iter("node"))
            except ET.ParseError:
                time.sleep(0.5)
        return []

    def wait_for(self, timeout=20, **kw):
        end = min(time.time() + timeout, self.deadline)
        while time.time() < end:
            n = find_node(self.nodes(), **kw)
            if n is not None:
                return n
            time.sleep(0.5)
        return None

    def tap(self, n):
        x, y = center(n)
        self.adb("shell", "input", "tap", str(x), str(y))

    def tap_text(self, text, timeout=15):
        n = self.wait_for(timeout, text=text)
        if n is None:
            raise RuntimeError(f"界面上没有「{text}」")
        self.tap(n)

    def cdp(self, expr):
        pid = self.adb("shell", "pidof", self.pkg).strip()
        if not pid:
            raise RuntimeError("App 没在运行")
        self.sh(["adb", "-s", self.serial, "forward", f"tcp:{self.cdp_port}", f"localabstract:webview_devtools_remote_{pid}"])
        r = None
        for _ in range(8):
            r = self.sh(["node", os.path.join(HERE, "android-cdp.mjs"), str(self.cdp_port), expr], timeout=30)
            if r.returncode == 0:
                return json.loads(r.stdout)
            time.sleep(1)
        raise RuntimeError(f"cdp: {r.stderr.strip()[:200] if r else ''}")

    def http(self, method, path, body=None, cookie=None):
        req = urllib.request.Request(f"http://{self.gw}:{self.sport}{path}", method=method,
                                     data=None if body is None else json.dumps(body).encode())
        if body is not None:
            req.add_header("content-type", "application/json")
        if cookie:
            req.add_header("cookie", cookie)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read() or b"{}"), r.headers.get_all("set-cookie") or []
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), []

    def owner_cookie(self):
        st, _, cookies = self.http("POST", "/api/web-auth", {"password": self.key})
        if st != 200 or not cookies:
            raise RuntimeError(f"主机密钥登录失败 {st}")
        return cookies[0].split(";")[0]

    # -- the device and the station
    def up(self):
        p = self.a.prefix
        if not re.fullmatch(r"pf286-smoke-redroid-[a-z0-9-]{1,40}", p):
            raise SystemExit(f"拒绝的前缀 {p}（只用 pf286-smoke-redroid-*）")
        mods = open("/proc/modules").read()
        if not re.search(r"^binder_linux ", mods, re.M):
            self.log("加载 binder_linux（与 V/android/s0/redroid.sh 相同：一次性特权容器 modprobe；该模块常驻到重启）")
            r = self.sh(["docker", "run", "--rm", "--privileged", "-v", "/lib/modules:/lib/modules:ro", "alpine", "sh", "-c",
                         "apk add -q kmod zstd >/dev/null && modprobe binder_linux devices=binder,hwbinder,vndbinder"], timeout=180)
            if r.returncode != 0:
                raise RuntimeError(f"binder_linux 加载失败：{r.stderr[-300:]}")
        self.sh(["docker", "network", "create", f"{p}-net"], timeout=60).check_returncode()
        self.created.append(("network", f"{p}-net"))
        net = json.loads(self.sh(["docker", "network", "inspect", f"{p}-net"]).stdout)[0]
        self.gw = net["IPAM"]["Config"][0]["Gateway"]
        self.created.append(("volume", f"{p}-data"))
        r = self.sh(["docker", "run", "-d", "--name", p, "--privileged", "--network", f"{p}-net",
                     "-p", f"127.0.0.1:{self.port}:5555", "-v", f"{p}-data:/data", self.a.image,
                     "androidboot.redroid_width=1080", "androidboot.redroid_height=2340", "androidboot.redroid_dpi=420",
                     "androidboot.redroid_gpu_mode=guest"], timeout=300)
        self.created.append(("container", p))
        r.check_returncode()
        t0 = time.time()
        while self.left() > 0:
            self.sh(["adb", "connect", self.serial], timeout=15)
            if self.adb("shell", "getprop", "sys.boot_completed", timeout=15).strip() == "1":
                break
            time.sleep(2)
        else:
            raise RuntimeError("Redroid 在时间预算内没有启动完成")
        self.log(f"Redroid {p} 启动完成（{time.time() - t0:.0f} s），adb {self.serial}，网关 {self.gw}")

    def start_station(self):
        self.sport = free_port()
        state = os.path.join(self.work, "station-state")
        shutil.rmtree(state, ignore_errors=True)
        for d in ("home", "work"):
            os.makedirs(os.path.join(state, d), exist_ok=True)
        origin = f"http://{self.gw}:{self.sport}"
        env = {"PATH": os.environ["PATH"], "HOME": os.path.join(state, "home"), "PF_STATION_PASSWORD": self.key,
               "PF_STATION_HOST": self.gw, "PF_STATION_PORT": str(self.sport), "PF_STATION_ORIGIN": origin,
               "PF_STATION_STATE": state, "PF_STATION_WORKSPACE": os.path.join(state, "work"),
               "PF_STATION_WEB": os.path.abspath(self.a.web), "PF_STATION_PF": os.path.join(state, "absent-pf")}
        logf = open(os.path.join(self.out, f"station-{self.pass_name}.log"), "a")
        self.station = subprocess.Popen(station_argv(self.a.station, state),
                                        env=env, stdout=logf, stderr=logf, cwd=self.a.station, start_new_session=True)
        for _ in range(60):
            try:
                if self.http("GET", "/api/web-auth")[0] == 200:
                    self.origin = origin
                    self.log(f"主机（发布的 station + web 组件）{origin}")
                    return
            except OSError:
                pass
            time.sleep(0.5)
        raise RuntimeError(f"station 没有启动（见 station-{self.pass_name}.log）")

    def stop_station(self):
        if self.station and self.station.poll() is None:
            os.killpg(self.station.pid, signal.SIGTERM)
            try:
                self.station.wait(10)
            except subprocess.TimeoutExpired:
                os.killpg(self.station.pid, signal.SIGKILL)
        self.station = None
        # The throwaway host's state (its password hash, session tokens) is never evidence: the run's secret scan
        # would flag it, and nothing reads it after the station stops.
        shutil.rmtree(os.path.join(self.work, "station-state"), ignore_errors=True)

    def save_logcat(self):
        try:
            with open(os.path.join(self.out, f"logcat-{self.pass_name}.txt"), "w") as f:
                f.write(self.adb("logcat", "-d", timeout=60))
            with open(os.path.join(self.out, f"logcat-crash-{self.pass_name}.txt"), "w") as f:
                f.write(self.adb("logcat", "-d", "-b", "crash", timeout=60))
        except Exception as e:  # noqa: BLE001
            self.log(f"logcat: {e}")

    def down(self):
        self.stop_station()
        subprocess.run(["adb", "-s", self.serial, "forward", "--remove", f"tcp:{self.cdp_port}"], capture_output=True)
        subprocess.run(["adb", "disconnect", self.serial], capture_output=True)
        for kind, name in reversed(self.created):   # only what this run created
            cmd = {"container": ["docker", "rm", "-fv", name], "network": ["docker", "network", "rm", name],
                   "volume": ["docker", "volume", "rm", name]}[kind]
            subprocess.run(cmd, capture_output=True, timeout=120)
        left = subprocess.run(["docker", "ps", "-a", "--filter", f"name={self.a.prefix}", "--format", "{{.Names}}"],
                              capture_output=True, text=True).stdout.split()
        print(f"{'PASS' if not left else 'FAIL'} cleanup：{self.a.prefix}* 容器、网络、卷已删除 {' '.join(left)}".rstrip(), flush=True)
        if left:
            self.results.append({"step": "cleanup", "ok": False, "detail": " ".join(left)})

    # -- the steps
    def page_state(self, timeout=45):
        end = min(time.time() + timeout, self.deadline)
        st = None
        while time.time() < end:
            try:
                st = self.cdp(SHELL_PROBE)
                m = st.get("marker") or {}
                settled = not m.get("guard") or m.get("boot") == "ready" or m.get("fatal")
                if m.get("fatal") or (st["url"] == self.origin + "/app/" and st["authenticated"] and st["rendered"] and settled):
                    return st
            except Exception as e:  # noqa: BLE001 - still loading
                st = {"error": str(e)[:200]}
            time.sleep(1)
        return st

    def steps(self, apk):
        facts = apk_facts(apk)
        self.pkg = facts.get("package") or ""
        component = launcher_component(facts)
        if not self.pkg or not component:
            raise RuntimeError(f"aapt2 badging 读不出包名/launchable-activity：{apk}")
        pkg = self.pkg
        self.adb("uninstall", pkg)   # a fresh install: no data of an earlier pass
        self.adb("logcat", "-c")
        self.adb("logcat", "-b", "crash", "-c")
        r = self.sh(["adb", "-s", self.serial, "install", apk], timeout=180)
        abi = re.search(r"primaryCpuAbi=(\S+)", self.adb("shell", "pm", "dump", pkg))
        self.check("01a 全新安装", r.returncode == 0, f"{(r.stdout.strip().splitlines() or [''])[-1]} primaryCpuAbi={abi.group(1) if abi else '?'}")
        # A fresh install with alerts on asks for notifications at its first start, a system dialog over the host list:
        # granted beforehand, as a user would.
        g = self.sh(["adb", "-s", self.serial, "shell", "pm", "grant", pkg, "android.permission.POST_NOTIFICATIONS"])
        self.check("01a 通知权限预先授予", g.returncode == 0 and not g.stdout.strip(), (g.stdout + g.stderr).strip()[:200])
        self.adb("shell", "am", "force-stop", pkg)
        out = self.adb("shell", "am", "start", "-W", "-n", component, timeout=60)
        total = re.search(r"TotalTime: (\d+)", out)
        cold = re.search(r"LaunchState: (\w+)", out)
        pid = self.adb("shell", "pidof", pkg).strip()
        self.check("01b 冷启动：进程起来、Activity 前台", bool(pid) and "Status: ok" in out,
                   f"LaunchState={cold.group(1) if cold else '?'} TotalTime={total.group(1) if total else '?'}ms")
        self.shot("01-cold-start")
        empty = self.wait_for(30, text=UI["empty"][0])
        self.check("02 主机列表渲染（空列表 + 扫码添加/手动填写）",
                   empty is not None and self.wait_for(5, text=UI["scan"]) is not None and self.wait_for(5, text=UI["manual"]) is not None)
        self.shot("02-host-list")

        self.tap_text(UI["manual"])
        self.tap(self.need(desc=UI["manual_address"]))
        self.adb("shell", "input", "text", f"{self.gw}:{self.sport}")
        self.tap(self.need(desc=UI["manual_key"]))
        self.adb("shell", "input", "text", self.key)
        self.adb("shell", "input", "keyevent", "KEYCODE_ESCAPE")
        time.sleep(1)
        self.shot("03-manual")
        self.tap_text(UI["add"])
        dlg = self.wait_for(20, text=UI["cleartext"])
        self.check("03 手动填写：明文主机先确认", dlg is not None)
        self.shot("03b-cleartext")
        self.tap_text(UI["continue"])
        st = self.page_state()
        devs = self.http("GET", "/api/devices", cookie=self.owner_cookie())[1].get("devices", [])
        ok = bool(st and st.get("authenticated") and st.get("url") == self.origin + "/app/")
        self.check("04a 主机页面经壳加载并已登录（设备会话）", ok and len(devs) == 1 and st.get("device") == devs[0]["id"],
                   json.dumps({k: (st or {}).get(k) for k in ("url", "authenticated", "rendered")}))
        self.check("04b 页面认出安卓壳、应用外壳已渲染", bool(st and st.get("shell") == "android" and st.get("appShell")),
                   json.dumps({k: (st or {}).get(k) for k in ("shell", "appShell", "rendered")}))
        ok, why = boot_verdict((st or {}).get("marker"))
        self.check("04c 页面启动标记：ready、没有 data-pf-fatal", ok and "error" not in (st or {}), why if "error" not in (st or {}) else st["error"])
        creds = self.adb("shell", f"run-as {pkg} ls no_backup")
        self.check("04d 壳存了设备凭据（no_backup/cred-*）", "cred-" in creds, creds.strip().replace("\n", " "))
        time.sleep(2)
        self.shot("04-host-page")

        dev = devs[0]["id"] if devs else None
        st_del = self.http("DELETE", f"/api/devices/{dev}", cookie=self.owner_cookie())[0] if dev else 0
        self.adb("shell", "am", "force-stop", pkg)
        self.adb("shell", "am", "start", "-W", "-n", component, timeout=60)
        dlg = self.wait_for(30, text=UI["revoked"])
        if dlg is None:   # the shell did not reopen the last host by itself: open it from the list
            row = self.wait_for(10, desc=f"host-{self.origin}")
            if row is not None:
                self.tap(row)
                dlg = self.wait_for(30, text=UI["revoked"])
        self.shot("05-revoked")
        creds = self.adb("shell", f"run-as {pkg} ls no_backup")
        self.check("05a 主机撤销设备 → 冷启动时壳提示「已被主机移除」", st_del == 200 and dlg is not None, f"DELETE={st_del}")
        self.check("05b 壳删除了设备凭据（no_backup 下没有 cred-*）", "cred-" not in creds, creds.strip().replace("\n", " "))
        if dlg is not None:
            n = self.wait_for(5, text=UI["back_to_list"])
            if n is not None:
                self.tap(n)
        self.check("05c 主机列表标「已被移除」", self.wait_for(15, desc=UI["badge_revoked"]) is not None)
        self.shot("05c-list-revoked")

        main = self.adb("logcat", "-d", timeout=60)
        crash = self.adb("logcat", "-d", "-b", "crash", timeout=60)
        bad = crash_lines(main, crash, pkg)
        self.check("06a logcat 没有 App 崩溃/ANR", not bad, " | ".join(bad[:3])[:300])
        self.check("06b logcat 没有主机密钥", self.key not in main)

    def need(self, **kw):   # an ElementTree node is falsy without children: never `wait_for(...) or …`
        n = self.wait_for(**kw)
        if n is None:
            raise RuntimeError(f"界面上没有 {kw}")
        return n

    def one_pass(self, name, apk):
        self.pass_name = name
        self.shots = os.path.join(self.out, "shots", name)
        os.makedirs(self.shots, exist_ok=True)
        try:
            self.start_station()
            self.steps(apk)
        finally:
            self.save_logcat()
            self.stop_station()

    def run(self):
        t0 = time.time()
        try:
            self.up()
            self.one_pass("x86_64", self.a.apk)   # the same-source build, native
            if self.a.release_apk:
                abis = self.adb("shell", "getprop", "ro.product.cpu.abilist").strip()
                bridge = self.adb("shell", "getprop", "ro.dalvik.vm.native.bridge").strip()
                if "arm64-v8a" in abis.split(","):
                    print(f"INFO 发布文件本身：Redroid abilist={abis}，原生桥 {bridge or '?'}（arm64 指令经二进制翻译运行，不等于真 arm64 手机）", flush=True)
                    self.one_pass("arm64-发布文件", self.a.release_apk)
                else:
                    print(f"WARN 发布文件本身没跑：Redroid abilist={abis}，没有 arm64-v8a（无原生桥）", flush=True)
        except (Exception, KeyboardInterrupt) as e:  # noqa: BLE001 - KeyboardInterrupt = timeout(1)'s SIGTERM
            self.check("unexpected", False, f"{type(e).__name__}: {e}")
        finally:
            self.down()
        took = time.time() - t0
        over = time.time() > self.deadline
        if over:
            self.results.append({"step": "budget", "ok": False, "detail": "超出时间预算"})
            print("FAIL 超出时间预算（deadline）", flush=True)
        failed = [r for r in self.results if not r["ok"]]
        with open(os.path.join(self.out, "result.json"), "w") as f:
            json.dump({"passed": len(self.results) - len(failed), "failed": len(failed), "seconds": round(took),
                       "steps": self.results}, f, indent=2, ensure_ascii=False)
        print(f"{'PASS' if not failed else 'FAIL'} 冒烟用时 {took:.0f} s，{len(self.results) - len(failed)} 过 {len(failed)} 败；证据 {self.out}", flush=True)
        return 1 if failed or not self.results else 0


# ---------------------------------------------------------------- self-test

def self_test():
    ok = True

    def expect(name, cond):
        nonlocal ok
        print(("PASS " if cond else "FAIL ") + name)
        ok &= bool(cond)

    b = ("package: name='com.example.dev' versionCode='26122101' versionName='0.3.0-dev.20261221.1' platformBuildVersionName='16'\n"
         "launchable-activity: name='com.example.MainActivity'  label='Polyforge Dev' icon=''\n"
         "application-debuggable\nnative-code: 'x86_64'\n")
    f = parse_badging(b)
    expect("badging: package, version, launchable activity, abi, debuggable",
           f == {"package": "com.example.dev", "versionCode": "26122101", "versionName": "0.3.0-dev.20261221.1",
                 "activity": "com.example.MainActivity", "abi": ["x86_64"], "debuggable": True})
    expect("badging: launcher component is package/activity", launcher_component(f) == "com.example.dev/com.example.MainActivity")
    expect("badging: garbage → None", parse_badging("nope") is None)
    expect("cert", parse_cert("Signer #1 certificate SHA-256 digest: " + "a" * 64 + "\n") == "a" * 64)
    main = ("12-03 04:00:00.000  100  100 E AndroidRuntime: FATAL EXCEPTION: main\n"
            "12-03 04:00:00.000  100  100 E AndroidRuntime: Process: com.example.dev, PID: 100\n"
            "12-03 04:00:01.000  200  200 E ActivityManager: ANR in com.example.dev (com.example.dev/com.example.MainActivity)\n"
            "12-03 04:00:02.000  300  300 E AndroidRuntime: FATAL EXCEPTION: main\n"
            "12-03 04:00:02.000  300  300 E AndroidRuntime: Process: com.other.app, PID: 300\n")
    expect("crash: FATAL EXCEPTION of the app and its ANR, not another app's", len(crash_lines(main, "", "com.example.dev")) == 2)
    expect("crash: crash buffer lines of the app", crash_lines("", "x com.example.dev y\nother\n", "com.example.dev") == ["x com.example.dev y"])
    expect("crash: a clean log", crash_lines("I PF-SHELL: page started\n", "", "com.example.dev") == [])
    with tempfile.TemporaryDirectory() as d:
        def mk(name, entries):
            p = os.path.join(d, name)
            with zipfile.ZipFile(p, "w") as z:
                for k, v in entries.items():
                    z.writestr(k, v)
            return p
        a = mk("a.apk", {"classes.dex": "x", "META-INF/CERT.RSA": "s1", "lib/arm64-v8a/x.so": "y"})
        b2 = mk("b.apk", {"classes.dex": "x", "META-INF/CERT.RSA": "s2", "lib/arm64-v8a/x.so": "y"})
        c = mk("c.apk", {"classes.dex": "z", "lib/x86_64/x.so": "y"})
        expect("entries: only the signature differs → same", entry_diff(apk_entries(a), apk_entries(b2)) == [])
        expect("entries: dex and lib differ", entry_diff(apk_entries(a), apk_entries(c)) == ["classes.dex", "lib/arm64-v8a/x.so", "lib/x86_64/x.so"])
    nodes = [ET.fromstring('<node text="手动填写" content-desc="" bounds="[0,10][100,30]"/>'),
             ET.fromstring('<node text="" content-desc="manual-address" bounds="[0,40][200,80]"/>')]
    expect("ui: find by text and center", center(find_node(nodes, text="手动填写")) == (50, 20))
    expect("ui: find by desc", find_node(nodes, desc="manual-address") is nodes[1])
    expect("ui: missing → None", find_node(nodes, text="添加") is None)
    expect("boot: ready with the guard", boot_verdict({"guard": True, "boot": "ready", "fatal": None})[0])
    expect("boot: guard still pending → not ok", not boot_verdict({"guard": True, "boot": None, "fatal": None})[0])
    expect("boot: data-pf-fatal → not ok", not boot_verdict({"guard": True, "boot": "fatal", "fatal": "asset-load", "fatalMessage": "x"})[0])
    expect("boot: a pre-TESTB page without the guard → ok (app shell checked elsewhere)", boot_verdict({"guard": False, "boot": None, "fatal": None})[0])
    expect("boot: the old standalone alert → not ok", not boot_verdict({"guard": False, "boot": None, "fatal": "standalone"})[0])
    expect("boot: no state → not ok", not boot_verdict(None)[0])
    argv = station_argv("/r/station", "/w/state")
    expect("station: the Bundle's station.mjs, as stage 1 starts it (not the src.ts placeholder)",
           argv[:3] == ["node", "--disable-warning=ExperimentalWarning", "/r/station/station.mjs"] and "src.ts" not in " ".join(argv))
    expect("station: the engine's Host file and data under the pass's state",
           argv[3:] == ["--config", "/w/state/config.toml", "--data-dir", "/w/state/data"])
    p1 = free_port()
    expect("free port in range", 1024 < p1 < 65536)
    return 0 if ok else 1


def main():
    if sys.argv[1:2] == ["--self-test"]:
        return self_test()
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("same-source")
    s.add_argument("--release", required=True)
    s.add_argument("--rebuilt", required=True)
    s.add_argument("--smoke", required=True)
    sa = sub.add_parser("same-source-arm64")
    sa.add_argument("--release", required=True)
    sa.add_argument("--rebuilt", required=True)
    r = sub.add_parser("run")
    r.add_argument("--apk", required=True)
    r.add_argument("--release-apk", default="")
    r.add_argument("--station", required=True)
    r.add_argument("--web", required=True)
    r.add_argument("--work", required=True)
    r.add_argument("--prefix", required=True)
    r.add_argument("--deadline", type=float, default=0)
    r.add_argument("--image", default=REDROID_IMAGE)
    a = ap.parse_args()
    if a.cmd == "same-source":
        return same_source(a.release, a.rebuilt, a.smoke)
    if a.cmd == "same-source-arm64":
        return same_source_arm64(a.release, a.rebuilt)
    # timeout(1) sends SIGTERM at the step's budget: clean up (containers, station) before leaving.
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt("SIGTERM")))
    try:
        return Smoke(a).run()
    except KeyboardInterrupt:
        return 1


if __name__ == "__main__":
    sys.exit(main())
