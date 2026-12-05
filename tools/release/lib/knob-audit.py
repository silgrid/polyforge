#!/usr/bin/env python3
"""knob-audit.py: the release's test-knob audit (lane TESTA, Lody item 6). Every test-only switch of the product is
listed in lib/knobs.tsv (name, kind, class, reach, where, note); this tool proves the list is complete and that the
release artefacts leave every knob inert.

  knob-audit.py inventory --registry knobs.tsv ROOT=DIR...   scan the product sources (tests, fixtures, builds and
        vendored modules skipped) for test knobs: env reads with a test-ish name, Android intent extras, test-only
        markers (comments, BuildConfig.DEBUG, #if DEBUG). FAIL: a knob or a marked file the registry does not cover.
        WARN: a registry env knob no longer read anywhere (stale row).
  knob-audit.py env --registry R --label L FILE              FILE: NAME=VALUE lines (an image's Config.Env). FAIL: a
        registered knob or a test-ish name is set.
  knob-audit.py image-inspect --registry R --label L JSON    docker image inspect output: Env, Cmd and Entrypoint.
  knob-audit.py image-tar --registry R --label L TAR.ZST     a docker-save/OCI tar (zstd): its config's Env/Cmd/Entrypoint.
  knob-audit.py launch --registry R --label L FILE [--own PATH]  a shipped launch file (compose, Caddyfile, start.mjs,
        boot-station.sh, enter-station.sh, install-workstation.sh). FAIL: it names a knob, except the knobs whose
        registry `where` is PATH (the file's own knobs, read only: never passed on with --env/-e/environment).
  knob-audit.py apk --registry R APK                         the release APK: debuggable, signing, ABI, exported
        components, network security config trust anchors, embedded CAs, debug hooks in the dex. FAIL only when a
        knob that bypasses a signature/sha256/TLS-trust check is reachable by another app or a remote party (class
        bypass, reach intent), or the APK itself trusts extra CAs (user, embedded, debug-overrides of a debuggable APK)
        or is a Redroid build. Prints the debug status either way.
  knob-audit.py bundle --registry R --label L DIR|ZIP...     shipped JS (page, station, pf's bin/pf, Electron out/): no
        test file, no harness name (registry kind `hook` rows and the harness markers below), no test-ish env name
        except registered runtime knobs (which `env`/`launch` prove unset). Scripts are the JS/TS/HTML/JSON/Python files
        and the node scripts without an extension (a `#!` first line naming node, like bin/pf).
  knob-audit.py --self-test

Output: one line per finding, `PASS|WARN|FAIL <what>`; exit 1 when any FAIL, 2 on usage errors.
"""
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import zipfile

TESTISH = re.compile(r"(?:^|_)(?:TEST|TESTS|TESTING|SMOKE|FIXTURE|FIXTURES|STUB|FAKE|E2E|MOCK|INSECURE|BYPASS|NO_VERIFY|"
                     r"SKIP_VERIFY|SKIP_SIG|DEBUG)(?:_|$)")
ENV_READ = [
    re.compile(r"process\.env\.([A-Z][A-Z0-9_]+)"),
    re.compile(r"process\.env\[['\"]([A-Z][A-Z0-9_]+)['\"]\]"),
    re.compile(r"\b[A-Za-z_]*[eE]nv\??\.([A-Z][A-Z0-9_]+)\b"),
    re.compile(r"\b[A-Za-z_]*[eE]nv\[['\"]([A-Z][A-Z0-9_]+)['\"]\]"),
    re.compile(r"\$\{([A-Z][A-Z0-9_]+)(?::?[-=+?][^}]*)?\}"),
    re.compile(r"\$([A-Z][A-Z0-9_]+)\b"),
    re.compile(r"(?:getenv|Getenv|LookupEnv)\(\"([A-Z][A-Z0-9_]+)\"\)"),
    re.compile(r"environ(?:\.get)?[\[(]['\"]([A-Z][A-Z0-9_]+)['\"]"),
    re.compile(r"environment\[\"([A-Z][A-Z0-9_]+)\"\]"),
]
EXTRA = re.compile(r"(?:get(?:String|Int|Boolean|Long)Extra|hasExtra)\(\"([A-Za-z][A-Za-z0-9_.]*)\"")
MARKER = re.compile(r"(?i)(?:\btest[- ]only\b|\btests only\b|\bonly (?:in|for) tests\b|\btest knobs?\b|\btest hooks?\b|"
                    r"\bdebug hooks?\b|\bdebuggable builds only\b)|BuildConfig\.DEBUG\b|#if DEBUG\b")
SKIP_DIRS = {"node_modules", "test", "tests", "__tests__", "fixtures", "__fixtures__", "out", "build", "release", "dist",
             ".gradle", ".kotlin", ".cache", "test-results", "testDebug", "vectors", "__pycache__", "e2e", "netlab",
             "cmd", "tools", "Tests", "playwright-report"}
# Test files and test harness entry points (smoke-*.sh, playwright.config.ts): never shipped, their knobs are theirs.
SKIP_FILE = re.compile(r"(?:\.test\.|\.spec\.|_test\.go$|^test-|^mutate\.mjs$|^smoke-|^playwright\.config\.)")
SRC_EXT = re.compile(r"\.(?:ts|tsx|mjs|cjs|js|sh|kt|kts|swift|go|py|yaml|yml|xml)$|^Containerfile")
# Names only test harnesses use: never inside a shipped bundle.
HARNESS = ["CLIENT_SMOKE_", "KIRI_FIXTURE", "PI_TEST_CLAUDE_STUB", "PF_TEST_", "MCP_TEST_", "__PLAYWRIGHT", "PLAYWRIGHT_",
           "SEGFETCH_TEST_", "LAUNCHER_TEST_NETNS", "PF_BOOT_TEST_BOOTLOADER", "WORKSTATION_TEST_"]
RUNTIME_CLASSES = {"bypass", "trust", "test"}

findings = []
QUIET = False


def out(level, what):
    findings.append((level, what))
    if not QUIET:
        print(f"{level} {what}", flush=True)


def load_registry(path):
    rows = []
    with open(path, encoding="utf-8") as f:
        for n, line in enumerate(f, 1):
            line = line.rstrip("\n")
            if not line or line.startswith("#"):
                continue
            cols = line.split("\t")
            if len(cols) != 6:
                raise SystemExit(f"{path}:{n}: want 6 tab-separated columns (name kind class reach where note), got {len(cols)}")
            name, kind, klass, reach, where, note = cols
            if kind not in {"env", "build-env", "android-extra", "android-file", "android-component", "ios", "hook", "marker"}:
                raise SystemExit(f"{path}:{n}: unknown kind {kind}")
            if klass not in {"bypass", "trust", "test", "debug", "build"}:
                raise SystemExit(f"{path}:{n}: unknown class {klass}")
            if reach not in {"env", "intent", "run-as", "build", "none"}:
                raise SystemExit(f"{path}:{n}: unknown reach {reach}")
            rows.append({"name": name, "kind": kind, "class": klass, "reach": reach,
                         "where": [w for w in where.split(",") if w], "note": note})
    return rows


# ---------------------------------------------------------------- inventory

def product_files(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for fn in sorted(filenames):
            if SRC_EXT.search(fn) and not SKIP_FILE.search(fn):
                yield os.path.join(dirpath, fn)


def scan_text(text):
    """(env knob names, intent extras, marker line numbers) of one source file."""
    envs, extras, markers = set(), set(), []
    for n, line in enumerate(text.splitlines(), 1):
        for rx in ENV_READ:
            for m in rx.finditer(line):
                if TESTISH.search(m.group(1)):
                    envs.add(m.group(1))
        for m in EXTRA.finditer(line):
            extras.add(m.group(1))
        if MARKER.search(line):
            markers.append(n)
    return envs, extras, markers


def inventory(registry, roots):
    reg = {r["name"]: r for r in registry}
    covered = {w for r in registry for w in r["where"]}
    seen_env = set()
    reg_env = {r["name"] for r in registry if r["kind"] in {"env", "build-env"}}
    bad = 0
    for label, root in roots:
        if not os.path.isdir(root):
            out("WARN", f"inventory: {label}={root} 不存在，跳过")
            continue
        for path in product_files(root):
            rel = f"{label}/{os.path.relpath(path, root)}"
            try:
                text = open(path, encoding="utf-8", errors="replace").read()
            except OSError:
                continue
            envs, extras, markers = scan_text(text)
            seen_env.update(n for n in reg_env if n in text)
            for name in sorted(envs):
                seen_env.add(name)
                if name not in reg:
                    out("FAIL", f"inventory: {rel} 读未登记的测试开关 {name}（登记到 lib/knobs.tsv，写明 class/reach）")
                    bad += 1
                elif rel not in reg[name]["where"]:
                    out("FAIL", f"inventory: {rel} 读 {name}，但 knobs.tsv 的 where 没有这个文件")
                    bad += 1
            for name in sorted(extras):
                r = reg.get(name)
                if r is None or r["kind"] != "android-extra":
                    out("FAIL", f"inventory: {rel} 读未登记的 intent extra {name}")
                    bad += 1
            if markers and rel not in covered:
                out("FAIL", f"inventory: {rel}:{markers[0]} 有测试专用标记（test-only/BuildConfig.DEBUG/#if DEBUG），knobs.tsv 没有覆盖这个文件")
                bad += 1
    for r in registry:
        if r["kind"] in {"env", "build-env"} and r["name"] not in seen_env:
            out("WARN", f"inventory: knobs.tsv 的 {r['name']} 已无代码读取（可删该行）")
    if not bad:
        out("PASS", f"inventory: 产品源码里的测试开关全部登记（{len(registry)} 行）")
    return bad


# ---------------------------------------------------------------- release artefacts: env, images, launch files

def knob_names(registry, classes=RUNTIME_CLASSES):
    return {r["name"] for r in registry if r["kind"] in {"env", "build-env"} and r["class"] in classes}


def env_check(registry, label, pairs):
    names = knob_names(registry, RUNTIME_CLASSES | {"build"})
    bad = [k for k, _ in pairs if k in names or TESTISH.search(k)]
    for k in bad:
        out("FAIL", f"{label}: 设置了测试开关 {k}")
    if not bad:
        out("PASS", f"{label}: {len(pairs)} 个环境变量，没有测试开关")
    return len(bad)


def args_check(registry, label, args):
    names = knob_names(registry, RUNTIME_CLASSES | {"build"})
    text = " ".join(args or [])
    bad = sorted(n for n in names if n in text) + sorted(set(m.group(0) for m in re.finditer(r"[A-Z][A-Z0-9_]{3,}", text) if TESTISH.search(m.group(0))) - names)
    for k in bad:
        out("FAIL", f"{label}: 启动参数里有测试开关 {k}")
    if not bad:
        out("PASS", f"{label}: 启动参数 {json.dumps(args or [])} 没有测试开关")
    return len(bad)


def split_env(lines):
    pairs = []
    for line in lines:
        if "=" in line:
            k, v = line.split("=", 1)
            pairs.append((k, v))
    return pairs


def config_check(registry, label, cfg):
    cfg = cfg or {}
    bad = env_check(registry, f"{label} Env", split_env(cfg.get("Env") or []))
    bad += args_check(registry, f"{label} Entrypoint+Cmd", (cfg.get("Entrypoint") or []) + (cfg.get("Cmd") or []))
    return bad


def image_inspect(registry, label, path):
    data = json.load(open(path))
    if isinstance(data, list):
        data = data[0]
    return config_check(registry, label, data.get("Config"))


def image_tar(registry, label, path):
    """The image config of a zstd docker-save or OCI tar, read in one streaming pass (configs are small JSON)."""
    p = subprocess.Popen(["zstd", "-dc", path], stdout=subprocess.PIPE)
    small = {}
    with tarfile.open(fileobj=p.stdout, mode="r|") as t:
        for m in t:
            if m.isfile() and m.size < 4 << 20:
                small[m.name.lstrip("./")] = t.extractfile(m).read()
    p.stdout.close()
    if p.wait() != 0:
        out("FAIL", f"{label}: zstd 解不开 {path}")
        return 1
    cfg_blob = None
    if "manifest.json" in small:   # docker save
        man = json.loads(small["manifest.json"])
        cfg_blob = small.get(man[0]["Config"].lstrip("./"))
    elif "index.json" in small:    # OCI layout
        idx = json.loads(small["index.json"])
        d = idx["manifests"][0]["digest"].split(":", 1)[1]
        man = json.loads(small[f"blobs/sha256/{d}"])
        if "manifests" in man:   # an index inside
            d = man["manifests"][0]["digest"].split(":", 1)[1]
            man = json.loads(small[f"blobs/sha256/{d}"])
        cfg_blob = small.get(f"blobs/sha256/{man['config']['digest'].split(':', 1)[1]}")
    if cfg_blob is None:
        out("FAIL", f"{label}: {path} 里找不到镜像 config")
        return 1
    return config_check(registry, label, json.loads(cfg_blob).get("config"))


PASS_ON = re.compile(r"(--env\b|(?<![\w-])-e\s|^\s*environment\s*:|^\s+-?\s*[A-Z][A-Z0-9_]+\s*[:=])")


def launch(registry, label, path, own):
    names = knob_names(registry, RUNTIME_CLASSES | {"build"})
    mine = {r["name"] for r in registry if own and own in r["where"]}
    text = open(path, encoding="utf-8", errors="replace").read()
    bad = 0
    for n, line in enumerate(text.splitlines(), 1):
        hits = {k for k in names if re.search(rf"\b{re.escape(k)}\b", line)}
        hits |= {m.group(0) for m in re.finditer(r"\b[A-Z][A-Z0-9_]{3,}\b", line) if TESTISH.search(m.group(0))}
        for k in sorted(hits):
            if k in mine and not PASS_ON.search(line):
                continue
            out("FAIL", f"{label}:{n}: 启动文件里出现测试开关 {k}：{line.strip()[:160]}")
            bad += 1
    if not bad:
        out("PASS", f"{label}: 没有设置或传递测试开关" + (f"（自己读取的 {', '.join(sorted(mine))} 只读不传）" if mine else ""))
    return bad


# ---------------------------------------------------------------- shipped JS bundles

def bundle_files(target):
    if os.path.isdir(target):
        for dirpath, _, filenames in os.walk(target):
            for fn in filenames:
                p = os.path.join(dirpath, fn)
                yield os.path.relpath(p, target), (lambda p=p: open(p, "rb").read())
    else:
        z = zipfile.ZipFile(target)
        for info in z.infolist():
            if not info.is_dir():
                yield info.filename, (lambda n=info.filename: z.read(n))


def bundle(registry, label, targets):
    runtime = knob_names(registry)
    hooks = [r["name"] for r in registry if r["kind"] == "hook"]
    bad = files = 0
    for target in targets:
        for rel, read in bundle_files(target):
            parts = rel.split("/")
            if any(p in {"test", "tests", "__tests__", "fixtures", "__fixtures__"} for p in parts[:-1]) or SKIP_FILE.search(parts[-1]):
                out("FAIL", f"{label}: 发布包里有测试文件 {rel}")
                bad += 1
                continue
            data = None
            if not re.search(r"\.(?:m?js|cjs|ts|tsx|html|json|py)$", rel):
                data = read()
                if not (data.startswith(b"#!") and b"node" in data.split(b"\n", 1)[0]):
                    continue
            files += 1
            text = (data if data is not None else read()).decode("utf-8", errors="replace")
            for h in HARNESS + hooks:
                if h in text:
                    out("FAIL", f"{label}: {rel} 含测试挂钩 {h}")
                    bad += 1
            for m in set(re.findall(r"\b(?:PF|PI|POLYFORGE|CLIENT|KIRI|SEGFETCH|STATION)_[A-Z0-9_]+\b", text)):
                if TESTISH.search(m) and m not in runtime:
                    out("FAIL", f"{label}: {rel} 含未登记的测试开关名 {m}")
                    bad += 1
    if not bad:
        out("PASS", f"{label}: {files} 个脚本文件，没有测试文件、测试挂钩或未登记的开关（登记的运行时开关由 env/launch 证明未设置）")
    return bad


# ---------------------------------------------------------------- the APK

def build_tools():
    bt = os.environ.get("ANDROID_BUILD_TOOLS")
    if not bt:
        base = os.path.expanduser("~/Android/Sdk/build-tools")
        vs = sorted(os.listdir(base), key=lambda v: [int(x) if x.isdigit() else x for x in re.split(r"[.-]", v)]) if os.path.isdir(base) else []
        bt = os.path.join(base, vs[-1]) if vs else ""
    return bt


def aapt2(*a):
    r = subprocess.run([os.path.join(build_tools(), "aapt2"), *a], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else ""


def xml_attrs(tree, element):
    """[(depth, {attr: value})] of every ELEMENT in an `aapt2 dump xmltree` listing."""
    res, cur = [], None
    for line in tree.splitlines():
        m = re.match(r"(\s*)E: (\S+)", line)
        if m:
            cur = {} if m.group(2) == element else None
            if cur is not None:
                res.append((len(m.group(1)), cur))
            continue
        m = re.match(r"\s*A: (?:http://schemas.android.com/apk/res/android:)?([\w:]+)(?:\(0x[0-9a-f]+\))?=(?:@0x[0-9a-f]+ )?\"?([^\"]*)\"?(?: \(Raw: \"([^\"]*)\"\))?", line)
        if m and cur is not None:
            cur[m.group(1)] = m.group(3) if m.group(3) is not None else m.group(2)
    return res


def nsc_findings(tree, debuggable):
    """(bypass reasons) of a network security config xmltree: user/embedded trust anchors; debug-overrides count only
    in a debuggable APK."""
    reasons, section = [], None
    for line in tree.splitlines():
        m = re.match(r"\s*E: (\S+)", line)
        if m and m.group(1) in {"base-config", "domain-config", "debug-overrides"}:
            section = m.group(1)
        m = re.search(r"src(?:\(0x[0-9a-f]+\))?=(?:@(0x[0-9a-f]+)\s*)?\"?([^\" ]*)", line)
        if m and ("A: src" in line or ":src" in line):
            src = m.group(2) or ("@" + m.group(1) if m.group(1) else "")
            if src == "system":
                continue
            if section == "debug-overrides" and not debuggable:
                continue
            reasons.append(f"{section} 信任 {src or '内嵌证书'}")
    return reasons


def dex_strings_present(apk_zip, names):
    blob = b"".join(apk_zip.read(n) for n in apk_zip.namelist() if re.match(r"classes\d*\.dex$", n))
    return {n for n in names if n.encode() in blob}


def apk(registry, path):
    bad = 0
    z = zipfile.ZipFile(path)
    names = z.namelist()
    badging = aapt2("dump", "badging", path)
    if not badging:
        out("FAIL", f"apk: aapt2 读不了 {path}（ANDROID_BUILD_TOOLS={build_tools()}）")
        return 1
    debuggable = "application-debuggable" in badging
    abis = sorted({n.split("/")[1] for n in names if n.startswith("lib/") and n.count("/") >= 2})
    signing = "?"
    r = subprocess.run([os.path.join(build_tools(), "apksigner"), "verify", "--print-certs", path], capture_output=True, text=True)
    if r.returncode == 0:
        signing = "debug（Android Debug 证书）" if "CN=Android Debug" in r.stdout else "release"
    vn = re.search(r"versionName='([^']*)'", badging)
    vc = re.search(r"versionCode='([^']*)'", badging)
    out("PASS" if not debuggable else "WARN",
        f"apk: 调试状态 debuggable={'是' if debuggable else '否'}，签名 {signing}，ABI {','.join(abis) or '无'}，"
        f"versionName {vn.group(1) if vn else '?'} versionCode {vc.group(1) if vc else '?'}"
        + ("（当前发布的是 debug 构建：BuildConfig.DEBUG 下的测试挂钩都在包里，见下面逐项可达性）" if debuggable else "（release 构建：BuildConfig.DEBUG 挂钩是死代码）"))
    if abis != ["arm64-v8a"]:
        out("FAIL", f"apk: 发布 APK 只应含 arm64-v8a，实际 {abis}（Redroid/x86_64 构建不得发布）")
        bad += 1
    raw = [n for n in names if n.startswith("res/raw/") and re.search(r"(?i)(ca|cert|pem|crt)", n)]
    for n in raw:
        out("FAIL", f"apk: 内嵌证书资源 {n}（Redroid 测试 CA 不得进发布 APK）")
        bad += 1
    nsc = [n for n in names if re.match(r"res/xml/network_security_config\.xml$", n)]
    if nsc:
        reasons = nsc_findings(aapt2("dump", "xmltree", "--file", nsc[0], path), debuggable)
        for why in reasons:
            out("FAIL", f"apk: network security config {why}（绕过 TLS 信任链）")
            bad += 1
        if not reasons:
            out("PASS", "apk: network security config 只信任 system CA" + ("（debug-overrides 在 debuggable 构建生效，也只有 system）" if debuggable else ""))
    manifest = aapt2("dump", "xmltree", "--file", "AndroidManifest.xml", path)
    exported, declared = [], []
    for kind in ("activity", "activity-alias", "service", "receiver", "provider"):
        for _, a in xml_attrs(manifest, kind):
            declared.append(a.get("name", "?"))
            if a.get("exported") in {"true", "0xffffffff", "-1"}:
                exported.append(a.get("name", "?"))
    out("PASS", f"apk: exported 组件 {', '.join(exported) or '无'}")
    reg_android = [r for r in registry if any(w.startswith("android/app/") for w in r["where"])]
    comps = {r["name"]: r for r in reg_android if r["kind"] == "android-component"}
    present = dex_strings_present(z, [r["name"] for r in reg_android if r["kind"] in {"android-extra", "android-file"} and "." in r["name"]])
    present |= {n for n in comps if any(e.endswith("." + n) for e in exported)}
    # A bare extra name ("url") is everywhere in a dex: it is there when its component (same file) is.
    present |= {r["name"] for r in reg_android if r["kind"] == "android-extra" and "." not in r["name"]
                and any(c in present and set(comps[c]["where"]) & set(r["where"]) for c in comps)}
    if debuggable:   # code paths gated by BuildConfig.DEBUG (no name of their own) are live in a debuggable APK
        present |= {r["name"] for r in reg_android if r["kind"] == "marker"}
    # A component the manifest declares without exporting it is in the package, but no other app can start it, nor
    # reach the bare extras it reads (same file): `hidden` maps each such name to that component.
    hidden = {n: n for n in comps if n not in present and any(d.endswith("." + n) for d in declared)}
    hidden.update({r["name"]: c for r in reg_android if r["kind"] == "android-extra" and "." not in r["name"]
                   and r["name"] not in present for c in hidden if set(comps[c]["where"]) & set(r["where"])})
    main_exported = any(e.endswith(".MainActivity") for e in exported)
    how_of = {"intent": "其他 App 可经 exported 组件的 intent 触发", "run-as": "只能经 adb（机主开 USB 调试：run-as/devtools）",
              "none": "无外部入口"}
    for r in reg_android:
        if r["name"] in hidden:
            where = "未导出（exported=false）" if hidden[r["name"]] == r["name"] else f"只经未导出的组件 {hidden[r['name']]} 读取"
            risky = r["class"] in {"bypass", "trust"}
            out("WARN" if risky else "PASS", f"apk: {r['name']}（{r['class']}）在包里，{where}：其他 App 不能经 intent 触发"
                + (f"，{how_of.get(r['reach'], r['reach'])}：{r['note']}" if risky else ""))
            continue
        if r["name"] not in present:
            out("PASS", f"apk: {r['name']}（{r['class']}）不在包里" + ("" if debuggable or r["kind"] != "marker" else "或不可达（release 构建）"))
            continue
        if not debuggable and r["class"] in {"debug", "bypass", "trust"} and r["kind"] != "android-component":
            out("PASS", f"apk: {r['name']} 的字符串在包里，但 release 构建 BuildConfig.DEBUG=false：不可达")
            continue
        reachable_by_others = r["reach"] == "intent" and (main_exported or r["kind"] == "android-component")
        if r["class"] == "bypass" and reachable_by_others:
            out("FAIL", f"apk: 绕过校验的挂钩 {r['name']} 可被其他 App 经 exported 组件触发：{r['note']}")
            bad += 1
        elif r["class"] in {"bypass", "trust"} or reachable_by_others:
            how = how_of.get(r["reach"], r["reach"])
            out("WARN", f"apk: {r['name']}（{r['class']}）在包里，{how}：{r['note']}")
        else:
            out("PASS", f"apk: {r['name']}（{r['class']}，{r['reach']}）在 debug 包里，不绕过签名/sha/TLS 校验：{r['note']}")
    return bad


# ---------------------------------------------------------------- self-test (pure functions)

def self_test():
    ok = True

    def expect(name, cond):
        nonlocal ok
        print(("PASS " if cond else "FAIL ") + name)
        ok &= bool(cond)

    envs, extras, markers = scan_text(
        "const a = process.env.PF_BOOT_TEST_SCALE;\nconst b = env.PF_STATION_ORIGIN;\n"
        "x=${PF_INSTALL_TEST_GATE:-}\n// Test only: knob\nval q = i.getStringExtra(\"pf.qrImage\")\nif (BuildConfig.DEBUG) {}\n"
        "os.Getenv(\"TS_DEBUG_X\")\n")
    expect("scan: test-ish env reads only", envs == {"PF_BOOT_TEST_SCALE", "PF_INSTALL_TEST_GATE", "TS_DEBUG_X"})
    expect("scan: intent extras", extras == {"pf.qrImage"})
    expect("scan: markers (comment, BuildConfig.DEBUG)", markers == [4, 6])
    expect("testish: SEGFETCH_BACKOFF is not test-ish (registered by hand)", not TESTISH.search("SEGFETCH_BACKOFF"))
    expect("testish: PF_LAUNCHER_TEST_BOOTSTRAP", bool(TESTISH.search("PF_LAUNCHER_TEST_BOOTSTRAP")))
    expect("testish: CONTEST is not TEST", not TESTISH.search("CONTEST_X"))
    tree = ('N: android=http://schemas.android.com/apk/res/android\n  E: network-security-config (line=2)\n'
            '    E: base-config (line=3)\n      A: cleartextTrafficPermitted=true\n      E: trust-anchors (line=4)\n'
            '        E: certificates (line=5)\n          A: src="system" (Raw: "system")\n'
            '    E: debug-overrides (line=8)\n      E: trust-anchors (line=9)\n        E: certificates (line=10)\n'
            '          A: src=@0x7f100000\n')
    expect("nsc: debug-overrides with an embedded CA counts in a debuggable APK", nsc_findings(tree, True) == ["debug-overrides 信任 @0x7f100000"])
    expect("nsc: … and not in a release APK", nsc_findings(tree, False) == [])
    expect("nsc: user CAs in base-config", nsc_findings('E: base-config\n E: certificates\n  A: src="user" (Raw: "user")\n', False) == ["base-config 信任 user"])
    man = ('E: manifest\n  E: application\n    E: activity (line=5)\n      A: http://schemas.android.com/apk/res/android:name(0x01010003)="dev.polyforge.android.MainActivity" (Raw: "dev.polyforge.android.MainActivity")\n'
           '      A: http://schemas.android.com/apk/res/android:exported(0x01010010)=true\n'
           '    E: activity (line=9)\n      A: http://schemas.android.com/apk/res/android:name(0x01010003)="x.Hidden" (Raw: "x.Hidden")\n'
           '      A: http://schemas.android.com/apk/res/android:exported(0x01010010)=false\n')
    acts = xml_attrs(man, "activity")
    expect("manifest: exported attribute parsed", [a.get("exported") for _, a in acts] == ["true", "false"])
    expect("manifest: names parsed", [a.get("name") for _, a in acts] == ["dev.polyforge.android.MainActivity", "x.Hidden"])
    reg = [{"name": "PF_BOOT_TEST_SCALE", "kind": "env", "class": "test", "reach": "env", "where": ["w/b.mjs"], "note": ""},
           {"name": "PF_INSTALL_TEST_GATE", "kind": "env", "class": "test", "reach": "env", "where": ["installer/install-workstation.sh"], "note": ""}]
    global findings, QUIET
    saved, findings, QUIET = findings, [], True
    expect("env: clean image Env passes", env_check(reg, "t", [("PATH", "/bin"), ("NODE_ENV", "production")]) == 0)
    expect("env: a registered knob fails", env_check(reg, "t", [("PF_BOOT_TEST_SCALE", "0.1")]) == 1)
    expect("env: an unregistered test-ish name fails too", env_check(reg, "t", [("PF_NEW_TEST_KNOB", "1")]) == 1)
    expect("args: knob in Cmd fails", args_check(reg, "t", ["/x.sh", "PF_BOOT_TEST_SCALE=1"]) == 1)
    with tempfile.TemporaryDirectory() as d:
        f = os.path.join(d, "install-workstation.sh")
        open(f, "w").write('gate=${PF_INSTALL_TEST_GATE:-}\nunset PF_INSTALL_TEST_GATE\n')
        expect("launch: the file's own knob, read only, passes", launch(reg, "t", f, "installer/install-workstation.sh") == 0)
        open(f, "w").write('docker run --env PF_INSTALL_TEST_GATE img\n')
        expect("launch: its own knob passed on with --env fails", launch(reg, "t", f, "installer/install-workstation.sh") == 1)
        c = os.path.join(d, "compose.yaml")
        open(c, "w").write('services:\n  s:\n    environment:\n      PF_STATION_ORIGIN: x\n      PF_BOOT_TEST_SCALE: "0.1"\n')
        expect("launch: compose environment with a knob fails", launch(reg, "t", c, None) == 1)
        zp = os.path.join(d, "web.zip")
        with zipfile.ZipFile(zp, "w") as zz:
            zz.writestr("web/assets/index.js", "const a=1;")
        expect("bundle: clean bundle passes", bundle(reg, "t", [zp]) == 0)
        with zipfile.ZipFile(zp, "w") as zz:
            zz.writestr("web/assets/index.js", "if(process.env.CLIENT_SMOKE_APP_DIR){}")
            zz.writestr("station/test/x.test.ts", "")
        expect("bundle: harness name and test file fail", bundle(reg, "t", [zp]) == 3)
        pz = os.path.join(d, "pf.zip")
        with zipfile.ZipFile(pz, "w") as zz:
            zz.writestr("bin/pf", "#!/opt/polyforge/node/bin/node\nconst k = process.env.PF_NEW_TEST_KNOB;\n")
            zz.writestr("bin/README", "PF_OTHER_TEST_KNOB in a text file\n")
        expect("bundle: an extensionless node script (bin/pf) is scanned, other extensionless files are not",
               bundle(reg, "t", [pz]) == 1 and any("bin/pf" in w and "PF_NEW_TEST_KNOB" in w for _, w in findings))
    findings, QUIET = saved, False
    return 0 if ok else 1


# ---------------------------------------------------------------- CLI

def main(argv):
    if argv[:1] == ["--self-test"]:
        return self_test()
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, rest = argv[0], argv[1:]
    opts, pos = {}, []
    i = 0
    while i < len(rest):
        if rest[i] in {"--registry", "--label", "--own"}:
            opts[rest[i][2:]] = rest[i + 1]
            i += 2
        else:
            pos.append(rest[i])
            i += 1
    if "registry" not in opts:
        print("--registry 必须给出", file=sys.stderr)
        return 2
    registry = load_registry(opts["registry"])
    label = opts.get("label", cmd)
    if cmd == "inventory":
        roots = [p.split("=", 1) for p in pos]
        if not roots or any(len(r) != 2 for r in roots):
            print("inventory 要 LABEL=DIR 参数", file=sys.stderr)
            return 2
        bad = inventory(registry, roots)
    elif cmd == "env" and len(pos) == 1:
        bad = env_check(registry, label, split_env(open(pos[0]).read().splitlines()))
    elif cmd == "image-inspect" and len(pos) == 1:
        bad = image_inspect(registry, label, pos[0])
    elif cmd == "image-tar" and len(pos) == 1:
        bad = image_tar(registry, label, pos[0])
    elif cmd == "launch" and len(pos) == 1:
        bad = launch(registry, label, pos[0], opts.get("own"))
    elif cmd == "apk" and len(pos) == 1:
        bad = apk(registry, pos[0])
    elif cmd == "bundle" and pos:
        bad = bundle(registry, label, pos)
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
