#!/usr/bin/env python3
"""fetch-pinned.py — materialize and verify a pinned Go pf (polyforge#286
PFTS plan-test R9) for the conformance suite: reads
conformance/pins/pf-go-<label>.json, takes pf and fakepi for one
architecture from --archive (the pin script's archive) or downloads the pf
component from the channel, checks every sha256 against the pin, and
prints the environment lines the suite reads:

  PF_GO_<LABEL>=<dir>/pf   (and FAKEPI_BIN=<dir>/fakepi when archived)

  python3 -I conformance/scripts/fetch-pinned.py --label dev28 --dest DIR \\
      [--arch amd64] [--archive DIR]

Run the black-box suite against it with PF_UNDER_TEST="$PF_GO_DEV28"
(test/engine_host_test.go).
"""
import argparse
import hashlib
import io
import json
import os
import shutil
import sys
import urllib.request
import zipfile


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def fail(msg):
    print("fetch-pinned: " + msg, file=sys.stderr)
    sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--label", required=True)
    ap.add_argument("--dest", required=True)
    ap.add_argument("--arch", default="amd64")
    ap.add_argument("--archive", help="the pin script's --archive directory (preferred over the network)")
    ap.add_argument("--pins", default=os.path.join(os.path.dirname(__file__), "..", "pins"))
    a = ap.parse_args()
    pin = json.load(open(os.path.join(a.pins, "pf-go-%s.json" % a.label), encoding="utf-8"))
    plat = pin["platforms"].get("linux/" + a.arch)
    if plat is None:
        fail("the pin has no linux/%s" % a.arch)
    os.makedirs(a.dest, exist_ok=True)
    pf_out = os.path.join(a.dest, "pf")
    fake_out = None
    if a.archive:
        src = os.path.join(a.archive, "pf-go-" + a.label, a.arch)
        pf = open(os.path.join(src, "pf"), "rb").read()
        fp = os.path.join(src, "fakepi")
        if os.path.exists(fp):
            fb = open(fp, "rb").read()
            if sha256_bytes(fb) != pin["fakepi"]["sha256"].get("linux/" + a.arch):
                fail("the archived fakepi does not match the pin")
            fake_out = os.path.join(a.dest, "fakepi")
            with open(fake_out, "wb") as f:
                f.write(fb)
            os.chmod(fake_out, 0o755)
    else:
        comp = plat["pf_component"]
        with urllib.request.urlopen(comp["url"]) as r:
            z = r.read()
        if sha256_bytes(z) != comp["sha256"]:
            fail("the downloaded pf component does not match the pin (%s)" % comp["url"])
        pf = zipfile.ZipFile(io.BytesIO(z)).read(comp["member"])
    if sha256_bytes(pf) != plat["pf_sha256"]:
        fail("pf does not match the pin's sha256")
    with open(pf_out, "wb") as f:
        f.write(pf)
    os.chmod(pf_out, 0o755)
    print("PF_GO_%s=%s" % (a.label.upper(), os.path.abspath(pf_out)))
    if fake_out:
        print("FAKEPI_BIN=%s" % os.path.abspath(fake_out))
    else:
        print("# fakepi: build it from commit %s (%s) and check sha256 %s" % (
            pin["fakepi"]["commit"], pin["fakepi"]["build"], pin["fakepi"]["sha256"].get("linux/" + a.arch)), file=sys.stderr)


if __name__ == "__main__":
    main()
