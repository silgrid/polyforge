#!/usr/bin/env python3
"""pin-go-release.py — register a released Go pf as a fixed conformance
binary (polyforge#286 PFTS plan-test R9): conformance/pins/pf-go-<label>.json.

The pin names the release (version, the G commit it was built from), and
per architecture the pf binary's sha256 and where it comes from: the
Bundle's signed manifest on the dev channel and the pf component (a ZIP
whose bin/pf is the binary) as a content-addressed channel blob. fakepi,
the suite's stand-in agent, is rebuilt from the same commit for both
architectures (-trimpath, CGO off: reproducible) and pinned by sha256 too.
The binaries themselves never enter git; --archive copies them (and the
release's BUILD-INFO / SHA256SUMS) into a durable directory, because the
channel keeps only its newest two Bundles.

Inputs are a finished dev-release run directory W (the release kit's
`W/pf-artifact/{BUILD-INFO,SHA256SUMS,<arch>/pf}` and
`W/bundle/<arch>/{manifest,payload}-<version>.json`, `W/bundle/<arch>/
components/pf.zip`) and this repository (for fakepi). Only local files are
read; nothing is fetched.

  python3 -I conformance/scripts/pin-go-release.py --run W --label dev28 \\
      [--archive DIR] [--channel-base https://dl.polyforge.silgrid.ai/channels/dev]

Replay side: conformance/scripts/fetch-pinned.py downloads (or takes from
--archive) and verifies the binaries and prints PF_GO_<LABEL>=<path>.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

ARCHES = ("amd64", "arm64")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_kv(path):
    out = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.rstrip("\n")
            if "=" in line:
                k, v = line.split("=", 1)
                out[k] = v
    return out


def read_sums(path):
    out = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2:
                out[parts[1]] = parts[0]
    return out


def fail(msg):
    print("pin-go-release: " + msg, file=sys.stderr)
    sys.exit(1)


def build_fakepi(repo, commit, arch, out):
    """Build test/fakepi of commit for linux/<arch> into out (from a git
    archive of the commit, so the working tree's state never leaks in)."""
    with tempfile.TemporaryDirectory(prefix="pin-fakepi-") as tmp:
        arc = subprocess.run(["git", "-C", repo, "archive", "--format=tar", commit],
                             check=True, capture_output=True).stdout
        subprocess.run(["tar", "-x", "-C", tmp], input=arc, check=True)
        dist = os.path.join(repo, "webui", "dist")
        if os.path.isdir(dist) and not os.path.exists(os.path.join(tmp, "webui", "dist")):
            shutil.copytree(dist, os.path.join(tmp, "webui", "dist"))  # go:embed of the module, never in git
        env = dict(os.environ, GOWORK="off", CGO_ENABLED="0", GOOS="linux", GOARCH=arch, GOFLAGS="-trimpath")
        subprocess.run(["go", "build", "-o", out, "./test/fakepi"], cwd=tmp, env=env, check=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True, help="the finished dev-release run directory (W)")
    ap.add_argument("--label", required=True, help="the pin label, e.g. dev28 (file pf-go-<label>.json)")
    ap.add_argument("--repo", default=os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")))
    ap.add_argument("--channel-base", default="https://dl.polyforge.silgrid.ai/channels/dev")
    ap.add_argument("--archive", help="copy the pinned binaries into this durable directory")
    ap.add_argument("--out", help="pin file (default conformance/pins/pf-go-<label>.json)")
    a = ap.parse_args()

    art = os.path.join(a.run, "pf-artifact")
    info = read_kv(os.path.join(art, "BUILD-INFO"))
    sums = read_sums(os.path.join(art, "SHA256SUMS"))
    version = info.get("version", "").lstrip("v")
    commit = info.get("commit", "")
    if not version or not commit:
        fail("BUILD-INFO names no version/commit: %s" % info)

    pin = {
        "pin": "pf-go-" + a.label,
        "purpose": "the fixed Go pf of this release: the upgrade/rollback matrices (G5-G7) and any black-box re-recording after the Go source is gone (PF_GO_<LABEL>, test/engine_host_test.go's PF_UNDER_TEST)",
        "version": version,
        "commit": commit,
        "go": info.get("go", ""),
        "built": info.get("built", ""),
        "source_fingerprint": info.get("source-fingerprint", ""),
        "channel_base": a.channel_base,
        "retention": "the channel keeps its newest two Bundles: fetch from the archive once this release is pruned",
        "platforms": {},
        "fakepi": {"commit": commit, "build": "GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=<arch> GOFLAGS=-trimpath go build -o fakepi ./test/fakepi", "sha256": {}},
    }
    archived = {}
    for arch in ARCHES:
        binp = os.path.join(art, arch, "pf")
        if not os.path.exists(binp):
            fail("no %s" % binp)
        bsha = sha256_file(binp)
        if sums.get(arch + "/pf") != bsha:
            fail("%s/pf sha256 %s is not SHA256SUMS' %s" % (arch, bsha, sums.get(arch + "/pf")))
        bdir = os.path.join(a.run, "bundle", arch)
        manifest = os.path.join(bdir, "manifest-%s.json" % version)
        payload = json.load(open(os.path.join(bdir, "payload-%s.json" % version), encoding="utf-8"))
        comp = next((c for c in payload.get("components", []) if c.get("name") == "pf"), None)
        if comp is None:
            fail("the %s Bundle payload has no pf component" % arch)
        zpath = os.path.join(bdir, "components", "pf.zip")
        if sha256_file(zpath) != comp["sha256"]:
            fail("%s pf.zip does not match its payload sha256" % arch)
        with zipfile.ZipFile(zpath) as z:
            if hashlib.sha256(z.read("bin/pf")).hexdigest() != bsha:
                fail("%s pf.zip's bin/pf is not the artifact's pf" % arch)
        pin["platforms"]["linux/" + arch] = {
            "pf_sha256": bsha,
            "pf_size": os.path.getsize(binp),
            "bundle_manifest_sha256": sha256_file(manifest),
            "bundle_manifest_url": "%s/bundle/%s/manifest.json" % (a.channel_base, arch),
            "pf_component": {"sha256": comp["sha256"], "size": comp["size"], "tree": comp.get("tree", ""),
                             "member": "bin/pf", "url": "%s/blobs/sha256/%s" % (a.channel_base, comp["sha256"])},
        }
        with tempfile.TemporaryDirectory(prefix="pin-out-") as tmp:
            fp = os.path.join(tmp, "fakepi")
            build_fakepi(a.repo, commit, arch, fp)
            pin["fakepi"]["sha256"]["linux/" + arch] = sha256_file(fp)
            if a.archive:
                d = os.path.join(a.archive, "pf-go-" + a.label, arch)
                os.makedirs(d, exist_ok=True)
                shutil.copy2(binp, os.path.join(d, "pf"))
                shutil.copy2(fp, os.path.join(d, "fakepi"))
                archived[arch] = d
    if a.archive:
        base = os.path.join(a.archive, "pf-go-" + a.label)
        for f in ("BUILD-INFO", "SHA256SUMS"):
            shutil.copy2(os.path.join(art, f), os.path.join(base, f))
        pin["archive"] = {"layout": "<archive>/pf-go-%s/<arch>/{pf,fakepi}, BUILD-INFO, SHA256SUMS" % a.label}
    out = a.out or os.path.join(a.repo, "conformance", "pins", "pf-go-%s.json" % a.label)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(pin, f, indent=2, sort_keys=True, ensure_ascii=False)
        f.write("\n")
    print("pinned %s %s (%s) -> %s" % (pin["pin"], version, commit[:12], out))
    for arch, d in archived.items():
        print("archived %s -> %s" % (arch, d))


if __name__ == "__main__":
    main()
