#!/usr/bin/env python3
"""Release gate 2 (lib/gates/trust-chain.py): the trust chain of the bytes a release uploads, public data only (no
private key involved).

  python3 -I trust-chain.py --pubkey PEM --key-id ID --channel CH --version V [--mac-zip ZIP] [--install-mac SH ...]
                            [--upload FILES_DIR]

- the Mac app's app.asar: every embedded PEM public key = PEM, key ids only ID; the app carries no host image (no
  Resources/kiri/base/);
- each install script (--install-mac, repeated: install-mac.sh and install-mac-<channel>.sh): exactly one embedded PEM
  public key = PEM, PF_KEY_ID = ID;
- the shared AIHub (--upload: the upload's files/ directory, stage.mjs's layout), for each aihub/<arch>/manifest-V.json
  there: the image archive and the deploy package it names are in the upload with those sha256 and sizes; the
  archive's index.json names one manifest, manifestDigest, and its manifest.json Config is imageId; the image's /aihub
  and the same upload's bundle/linux-<arch> native tar (station/aihub/aihub) both have the payload's aihub.sha256: the
  shared AIHub and the hosts' built-in one are the same bytes. Signatures are envelopes.mjs's (gate 2b); an upload
  without aihub manifests passes this part.
One PASS/FAIL line per check (INFO lines for the record); exit 0 = no FAIL.
"""
import argparse
import base64
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import threading
import zipfile

ap = argparse.ArgumentParser()
ap.add_argument('--pubkey', required=True)
ap.add_argument('--key-id', required=True)
ap.add_argument('--channel', required=True)
ap.add_argument('--version', required=True)
ap.add_argument('--mac-zip')
ap.add_argument('--install-mac', action='append', default=[])
ap.add_argument('--upload')
a = ap.parse_args()

PEM = open(a.pubkey, 'rb').read()
fails = 0


def res(ok, what):
    global fails
    print(('PASS  ' if ok else 'FAIL  ') + what, flush=True)
    fails += 0 if ok else 1


def norm(pem):
    if isinstance(pem, str):
        pem = pem.encode()
    return b''.join(line.strip() for line in pem.replace(b'\\n', b'\n').splitlines() if line.strip() and not line.startswith(b'-----'))


KEY_B64 = norm(PEM)
spki = base64.b64decode(KEY_B64)
res(a.key_id.rpartition('-')[2] == hashlib.sha256(spki).hexdigest()[:16], f'--pubkey has key id {a.key_id}')
PUBRX = re.compile(rb'-----BEGIN PUBLIC KEY-----(?:\\n|\n|\r|\s)*([A-Za-z0-9+/=\s\\n]{40,200}?)(?:\\n|\n|\r|\s)*-----END PUBLIC KEY-----')
KEYID_RX = re.compile(rb'\b(?:dev|stable|test|vector|testkey|msmoke)[a-z0-9]*-[0-9a-f]{16}\b')


def zstd_stream(label, src, consume):
    """Feed SRC (a readable binary object) through zstd -dc into CONSUME(label, stream)."""
    p = subprocess.Popen(['zstd', '-dcq'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def feed():
        try:
            while chunk := src.read(1 << 20):
                p.stdin.write(chunk)
        finally:
            p.stdin.close()
    th = threading.Thread(target=feed)
    th.start()
    try:
        consume(label, p.stdout)
        while p.stdout.read(1 << 20):
            pass
    finally:
        th.join()
        rc = p.wait()
    res(rc == 0, f'{label}: zstd -d exit {rc}')


if a.mac_zip:
    mac = zipfile.ZipFile(a.mac_zip)
    bundled = [n for n in mac.namelist() if n.startswith('Polyforge.app/Contents/Resources/kiri/base/')]
    res(not bundled, f'mac app carries no host image (Resources/kiri/base/): {bundled[:3]}')
    asar = mac.read('Polyforge.app/Contents/Resources/app.asar')
    keys = [norm(k) for k in PUBRX.findall(asar)]
    res(bool(keys) and all(k == KEY_B64 for k in keys), f'mac app.asar: {len(keys)} embedded PEM public key(s), all = --pubkey: {all(k == KEY_B64 for k in keys)}')
    ids = sorted({k.decode() for k in KEYID_RX.findall(asar)})
    res(ids == [a.key_id], f'mac app.asar key ids: {ids}')
    for n in (n for n in mac.namelist() if n.endswith('kiri/release.json')):
        print(f'INFO  {n}: {mac.read(n).decode().strip()[:300]}')

for script in a.install_mac:
    name = os.path.basename(script)
    sh = open(script, 'rb').read()
    keys = [norm(k) for k in PUBRX.findall(sh)]
    res(len(keys) == 1 and keys[0] == KEY_B64, f'{name}: embedded PEM = --pubkey ({len(keys)} key)')
    m = re.search(rb"PF_KEY_ID='?([A-Za-z0-9-]+)", sh)
    res(bool(m) and m.group(1).decode() == a.key_id, f"{name} PF_KEY_ID {m.group(1).decode() if m else None}")

def payload_of(path):
    return json.loads(base64.b64decode(json.loads(open(path, 'rb').read())['payload']))


def file_sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        while chunk := f.read(1 << 20):
            h.update(chunk)
    return h.hexdigest()


def same_file(path, sha, size):
    return os.path.isfile(path) and os.path.getsize(path) == size and file_sha(path) == sha


def aihub_archive(found):
    """A consumer for zstd_stream: index.json's manifest digests, manifest.json's Config, the /aihub sha256s of every layer."""
    def consume(_label, stream):
        with tarfile.open(fileobj=stream, mode='r|') as t:
            for m in t:
                if not m.isfile():
                    continue
                br = io.BufferedReader(t.extractfile(m), 1 << 16)
                if m.name == 'index.json':
                    found['index'] = [x.get('digest') for x in json.loads(br.read()).get('manifests', [])]
                elif m.name == 'manifest.json':
                    found['config'] = [x.get('Config') for x in json.loads(br.read())]
                else:
                    head = br.peek(512)[:512]
                    if head[:2] == b'\x1f\x8b' or head[257:262] == b'ustar':
                        with tarfile.open(fileobj=br, mode='r|*') as layer:
                            for x in layer:
                                if x.isfile() and x.name in ('aihub', './aihub'):
                                    found['aihub'].append(hashlib.sha256(layer.extractfile(x).read()).hexdigest())
    return consume


def aihub_series(root):
    base = os.path.join(root, 'dl', 'channels', a.channel)
    for arch in ('amd64', 'arm64'):
        label = f'aihub/{arch}'
        manifest = os.path.join(base, 'aihub', arch, f'manifest-{a.version}.json')
        if not os.path.isfile(manifest):
            continue
        p = payload_of(manifest)
        want = (p.get('aihub') or {}).get('sha256')
        res(p.get('kind') == 'aihub' and p.get('platform') == f'linux/{arch}' and isinstance(want, str) and len(want) == 64,
            f'{label}: payload kind {p.get("kind")}, platform {p.get("platform")}, aihub.sha256 {want}')
        archive = os.path.join(base, 'aihub', arch, str(p.get('file')))
        res(same_file(archive, p.get('sha256'), p.get('size')), f'{label}: archive {p.get("file")} in the upload with the payload sha256 and size')
        kit = p.get('deploy') or {}
        res(same_file(os.path.join(base, 'aihub', arch, str(kit.get('file'))), kit.get('sha256'), kit.get('size')),
            f'{label}: deploy package {kit.get("file")} in the upload with the payload sha256 and size')
        if os.path.isfile(archive):
            found = {'index': None, 'config': None, 'aihub': []}
            with open(archive, 'rb') as f:
                zstd_stream(f'{label} archive', f, aihub_archive(found))
            res(found['index'] == [p.get('manifestDigest')], f'{label}: index.json {found["index"]} = manifestDigest {p.get("manifestDigest")}')
            image_id = str(p.get('imageId'))
            res(found['config'] == [f'blobs/sha256/{image_id.removeprefix("sha256:")}'], f'{label}: manifest.json Config {found["config"]} = imageId {image_id}')
            res(found['aihub'] == [want], f'{label}: image /aihub sha256 {found["aihub"]} = aihub.sha256')
        host = os.path.join(base, 'bundle', f'linux-{arch}', a.version, f'polyforge-host-{a.version}-linux-{arch}.tar')
        if not os.path.isfile(host):
            res(False, f'{label}: no bundle/linux-{arch} tar {a.version} in this upload (the shared AIHub ships with its Bundle)')
            continue
        with tarfile.open(host) as t:
            names = t.getnames()
            built_in = hashlib.sha256(t.extractfile('station/aihub/aihub').read()).hexdigest() if 'station/aihub/aihub' in names else None
        res(built_in == want, f'{label}: bundle/linux-{arch} station/aihub/aihub sha256 {built_in} = aihub.sha256 {want}')


if a.upload:
    aihub_series(a.upload)

print(f'fails={fails}')
sys.exit(1 if fails else 0)
