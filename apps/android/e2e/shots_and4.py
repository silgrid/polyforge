#!/usr/bin/env python3
"""Screenshots of every shell-owned screen (AND4 redesign) on the local Redroid: light and dark, 360 dp and 411 dp
wide. The app is set up for real first (Headscale login, a paired tailnet station whose page is loaded), then each
screen is put into a canned state through the debug hook `pf.preview` (Previews.kt) and captured.

    python3 -I e2e/shots_and4.py --work <dir> --s0-work <AND S0 work dir> --out <dir> [--apk <redroid apk>] [--only a,b]

Writes <out>/<width>dp-<theme>-<screen>.png and <out>/index.json. Restores the display density and night mode.
"""
import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--s0-work", required=True)
ap.add_argument("--out", required=True)
ap.add_argument("--apk", default=os.path.join(ROOT, "app/build/outputs/apk/redroid/app-redroid.apk"))
ap.add_argument("--only", default="")
args = ap.parse_args()
sys.argv = [sys.argv[0], "--work", args.work, "--s0-work", args.s0_work, "--apk", args.apk, "--skip-web-build", "--scenarios", ""]
sys.path.insert(0, HERE)
import run_e2e_reconnect as R  # noqa: E402

E, T, adb = R.E, R.T, R.adb
PKG = E.PKG
SCREENS = ["hosts-empty", "hosts", "hosts-ts-login", "hosts-expiry", "scan", "scan-denied", "scan-nocamera", "scan-error",
           "scan-hosturl", "confirm", "confirm-cleartext", "confirm-error", "manual", "manual-error", "dialog-cleartext",
           "ts-login", "ts-approval", "ts-expired", "ts-failed", "web-loading", "web-loading-start", "web-load-timeout",
           "web-load-fatal", "web-reconnecting", "web-error", "settings",
           "settings-keepalive", "settings-phone-app", "licenses", "dialog-revoked", "dialog-remove", "dialog-logout", "gate", "exit-hint"]
WIDTHS = {360: 480, 411: 420}
SCROLLED = {"settings", "settings-keepalive"}


def capture(path):
    with open(path, "wb") as f:
        f.write(R.subprocess.run(E.ADB + ["exec-out", "screencap", "-p"], capture_output=True).stdout)


def main():
    os.makedirs(args.out, exist_ok=True)
    os.makedirs(os.path.join(E.WORK, "bin"), exist_ok=True)
    r = E.run(["go", "build", "-trimpath", "-o", os.path.join(E.WORK, "bin", "e2e-forward"), "./cmd/e2e-forward"],
              cwd=os.path.join(ROOT, "tsbridge"), env={**os.environ, "CGO_ENABLED": "0"})
    assert r.returncode == 0, r.stderr[-2000:]
    before = {n["id"] for n in T.hs_nodes()}
    E.shutil.rmtree(os.path.join(E.WORK, "station-ts"), ignore_errors=True)
    a = T.TailnetStation("ts", 30192, "e2e-key-ts-" + os.urandom(6).hex(), T.TS_ORIGIN)
    a.start()
    index = []
    try:
        T.start_forwarder(T.FWD, "station", a.port, "")
        R.setup()
        E.feed_qr(E.qr_png(a.pairing_url(), "qr-ts.png"))
        E.wait_for(text=a.origin)
        E.tap_text("添加")
        assert R.page_ok(a.origin, 60), "page did not load"
        only = [s for s in args.only.split(",") if s] or SCREENS
        for width, density in WIDTHS.items():
            adb("shell", "wm", "density", str(density))
            for theme in ("light", "dark"):
                adb("shell", "cmd", "uimode", "night", "yes" if theme == "dark" else "no")
                time.sleep(2)
                for name in only:
                    E.hook("--es", "pf.preview", name, "--es", "pf.theme", theme)
                    time.sleep(2.2 if name in ("web-reconnecting", "licenses") else 1.3)
                    path = os.path.join(args.out, f"{width}dp-{theme}-{name}.png")
                    capture(path)
                    index.append({"file": os.path.basename(path), "screen": name, "width": width, "theme": theme})
                    E.log(f"shot {os.path.basename(path)}")
                    if name in SCROLLED:  # the rest of a long page
                        adb("shell", "input", "swipe", "540", "1800", "540", "500", "400")
                        time.sleep(1.0)
                        path2 = os.path.join(args.out, f"{width}dp-{theme}-{name}-2.png")
                        capture(path2)
                        index.append({"file": os.path.basename(path2), "screen": name + " (scrolled)", "width": width, "theme": theme})
    finally:
        adb("shell", "wm", "density", "reset")
        adb("shell", "cmd", "uimode", "night", "no")
        R.sh(["docker", "rm", "-f", T.FWD])
        for n in T.hs_nodes():
            if n["id"] not in before:
                T.hs("nodes", "delete", "--identifier", str(n["id"]), "--force", check_rc=False)
        a.stop()
        with open(os.path.join(args.out, "index.json"), "w") as f:
            json.dump(index, f, indent=1, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
