#!/usr/bin/env python3
"""TESTA/AND4 security gate on the built APKs (merged manifest + dex): the owner-facing APK (debug build type) has no
exported component but the launcher, no test-hook activity, no pf.* hook extra name and no test-CA path in its code; the
redroid APK (local E2E only) has its hooks but none exported.

    python3 -I e2e/check_apk_hooks.py --owner app/build/outputs/apk/debug/app-debug.apk [--redroid <redroid apk>]

Exit 0 only if every check passes. Needs aapt2 (the toolchain env).
"""
import argparse
import re
import subprocess
import sys
import zipfile

HOOK_STRINGS = [b"pf.control", b"pf.relogin", b"pf.preview", b"pf.keepAlive", b"pf.bgCloseSec", b"pf.tsMode", b"pf.tsLogin",
                b"pf.diag", b"pf.qrImage", b"pf.theme", b"test-ca.pem", b"TestHookActivity", b"RedroidApp"]
ok = True


def check(name, cond, detail=""):
    global ok
    ok &= bool(cond)
    print(f"{'PASS' if cond else 'FAIL'} {name} {detail}".rstrip())


def components(apk):
    out = subprocess.run(["aapt2", "dump", "xmltree", "--file", "AndroidManifest.xml", apk], capture_output=True, text=True, check=True).stdout
    comps, cur = [], None
    for line in out.splitlines():
        m = re.match(r"\s*E: (activity|service|receiver|provider|activity-alias)\b", line)
        if m:
            cur = {"kind": m.group(1), "name": "", "exported": None, "permission": None}
            comps.append(cur)
            continue
        if re.match(r"\s*E: ", line):
            cur = None if not re.match(r"\s*E: (intent-filter|action|category|data|property|meta-data)\b", line) else cur
        if cur is None:
            continue
        n = re.search(r'android:name\(0x[0-9a-f]+\)="([^"]+)"', line)
        if n and not cur["name"]:
            cur["name"] = n.group(1)
        pm = re.search(r'android:permission\(0x[0-9a-f]+\)="([^"]+)"', line)
        if pm and cur["permission"] is None:
            cur["permission"] = pm.group(1)
        e = re.search(r"android:exported\(0x[0-9a-f]+\)=(?:\(type 0x12\)0x(\w+)|(true|false))", line)
        if e:
            cur["exported"] = (e.group(1) != "0") if e.group(1) is not None else e.group(2) == "true"
    return comps


def dex(apk):
    with zipfile.ZipFile(apk) as z:
        return b"".join(z.read(n) for n in z.namelist() if re.match(r"classes\d*\.dex$", n))


ap = argparse.ArgumentParser()
ap.add_argument("--owner", required=True)
ap.add_argument("--redroid")
a = ap.parse_args()

comps = components(a.owner)
# exported without a permission: only the launcher (androidx's ProfileInstallReceiver is exported behind DUMP)
exported = sorted(c["name"] for c in comps if c["exported"] and not c["permission"])
check("owner APK: only the launcher is exported without a permission", exported == ["dev.polyforge.android.MainActivity"],
      str(exported) + " protected: " + str(sorted(f'{c["name"]}({c["permission"]})' for c in comps if c["exported"] and c["permission"])))
s0 = [c for c in comps if c["name"].endswith(".S0Activity")]
check("owner APK: S0Activity not exported", all(c["exported"] is False for c in s0), str(s0))
check("owner APK: no TestHookActivity", not any(c["name"].endswith(".TestHookActivity") for c in comps))
blob = dex(a.owner)
found = [s.decode() for s in HOOK_STRINGS if s in blob]
check("owner APK: no hook extra names / test CA path / redroid classes in the code", not found, str(found))
if a.redroid:
    rc = components(a.redroid)
    rexp = sorted(c["name"] for c in rc if c["exported"] and not c["permission"])
    check("redroid APK: hooks present but nothing exported except the launcher", rexp == ["dev.polyforge.android.MainActivity"]
          and any(c["name"].endswith(".TestHookActivity") for c in rc), str(rexp))
    check("redroid APK: carries the hooks (the E2E needs them)", b"pf.control" in dex(a.redroid))
sys.exit(0 if ok else 1)
