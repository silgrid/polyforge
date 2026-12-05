#!/usr/bin/env python3
"""Release gates 2 and 6 (lib/gates/trust-chain.py; from PUBREL/REL6's trust-chain.py): the trust chain of the bytes a
release uploads, public data only (no private key involved).

  python3 -I trust-chain.py --pubkey PEM --key-id ID --channel CH --version V --stage0 N
                            [--linux-image TAR.ZST] [--mac-image TAR.ZST] [--mac-zip ZIP] [--install-mac SH]

- each host image as shipped (--linux-image: the base/amd64 tar.zst; --mac-image: the base/arm64 tar.zst, which the Mac
  app downloads since MACSPLIT, dev.31):
  every polyforge */channel.json names keyId ID, channel CH and publicKeyPem = PEM; no other key id (dev|stable|test|
  vector|testkey|msmoke-<16 hex>) under /opt/polyforge; gate 6: no seed under /opt/polyforge (bootstrap/seed, seed,
  whiteouts of them), /opt/polyforge/bootstrap/base.json stage0 = N and version = V, image label
  ai.silgrid.polyforge.stage0 = N;
- the Mac app's app.asar: every embedded PEM public key = PEM, key ids only ID; the app carries no host image (no
  Resources/kiri/base/);
- install-mac.sh: exactly one embedded PEM public key = PEM, PF_KEY_ID = ID.
One PASS/FAIL line per check (INFO lines for the record); exit 0 = no FAIL.
"""
import argparse
import base64
import hashlib
import io
import json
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
ap.add_argument('--stage0', type=int, required=True)
ap.add_argument('--linux-image')
ap.add_argument('--mac-image')
ap.add_argument('--mac-zip')
ap.add_argument('--install-mac')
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
res(f'{a.channel}-' + hashlib.sha256(spki).hexdigest()[:16] == a.key_id, f'--pubkey has key id {a.key_id}')
PUBRX = re.compile(rb'-----BEGIN PUBLIC KEY-----(?:\\n|\n|\r|\s)*([A-Za-z0-9+/=\s\\n]{40,200}?)(?:\\n|\n|\r|\s)*-----END PUBLIC KEY-----')
KEYID_RX = re.compile(rb'\b(?:dev|stable|test|vector|testkey|msmoke)[a-z0-9]*-[0-9a-f]{16}\b')


def layer_members(label, layer, state):
    for x in layer:
        if x.name.startswith(('opt/polyforge/bootstrap/seed', 'opt/polyforge/seed')) or '/.wh.seed' in x.name:
            state['seeds'].append(x.name)
        polyforge_file = x.name.startswith('opt/polyforge/') and x.size < 4 << 20 and not x.name.endswith(('.so', '.node'))
        if not x.isfile() or not (polyforge_file or (x.name.endswith('channel.json') and 'polyforge' in x.name)):
            continue
        b = layer.extractfile(x).read()   # a stream: each member is read once
        if x.name == 'opt/polyforge/bootstrap/base.json':
            state['basejson'].append(json.loads(b))
        if x.name.endswith('channel.json') and 'polyforge' in x.name:
            c = json.loads(b)
            state['channel'] += 1
            same = norm(c.get('publicKeyPem', '')) == KEY_B64
            res(c.get('keyId') == a.key_id and same and c.get('channel') == a.channel,
                f"{label} {x.name}: keyId {c.get('keyId')}, channel {c.get('channel')}, publicKeyPem = --pubkey: {same}, origins {c.get('origins')}")
        elif polyforge_file:
            for k in KEYID_RX.findall(b):
                state['ids'].add(k.decode())
            for pk in PUBRX.findall(b):
                if norm(pk) != KEY_B64:
                    print(f'INFO  {label} {x.name}: another PEM public key (sha256 {hashlib.sha256(norm(pk)).hexdigest()[:16]})')


def image(label, stream):
    """STREAM: a docker save / OCI layout tar (layers as tar members, plain or gzip)."""
    state = {'channel': 0, 'seeds': [], 'basejson': [], 'labels': [], 'ids': set()}
    with tarfile.open(fileobj=stream, mode='r|') as t:
        for m in t:
            if not m.isfile():
                continue
            br = io.BufferedReader(t.extractfile(m), 1 << 16)
            head = br.peek(512)[:512]
            if head[:2] == b'\x1f\x8b' or head[257:262] == b'ustar':
                with tarfile.open(fileobj=br, mode='r|*') as layer:
                    layer_members(label, layer, state)
            elif head[:1] == b'{' and m.size < 16 << 20:
                try:
                    cfg = json.loads(br.read())
                except ValueError:
                    continue
                if isinstance(cfg, dict) and isinstance(cfg.get('config'), dict):
                    state['labels'].append(cfg['config'].get('Labels') or {})
                    print(f"INFO  {label} config Env: {cfg['config'].get('Env') or []}")
    res(not state['seeds'], f"{label}: gate 6 no seed under /opt/polyforge (entries: {state['seeds'][:5]})")
    bj = state['basejson']
    res(len(bj) >= 1 and all(b.get('stage0') == a.stage0 and b.get('version') == a.version for b in bj),
        f"{label}: gate 6 /opt/polyforge/bootstrap/base.json stage0 {a.stage0}, version {a.version}: {bj}")
    lab = {k: v for labels in state['labels'] for k, v in labels.items() if 'polyforge' in k}
    res(lab.get('ai.silgrid.polyforge.stage0') == str(a.stage0), f"{label}: gate 6 image labels {lab}")
    res(state['channel'] >= 1, f"{label}: {state['channel']} channel.json")
    other = sorted(i for i in state['ids'] if i != a.key_id)
    res(not other, f"{label}: key ids under /opt/polyforge: {sorted(state['ids'])}")


def zstd_stream(label, src):
    """Feed SRC (a readable binary object) through zstd -dc into image()."""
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
        image(label, p.stdout)
        while p.stdout.read(1 << 20):
            pass
    finally:
        th.join()
        rc = p.wait()
    res(rc == 0, f'{label}: zstd -d exit {rc}')


if a.linux_image:
    with open(a.linux_image, 'rb') as f:
        zstd_stream('linux image', f)

if a.mac_image:
    with open(a.mac_image, 'rb') as f:
        zstd_stream('mac image', f)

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

if a.install_mac:
    sh = open(a.install_mac, 'rb').read()
    keys = [norm(k) for k in PUBRX.findall(sh)]
    res(len(keys) == 1 and keys[0] == KEY_B64, f'install-mac.sh: embedded PEM = --pubkey ({len(keys)} key)')
    m = re.search(rb"PF_KEY_ID='?([A-Za-z0-9-]+)", sh)
    res(bool(m) and m.group(1).decode() == a.key_id, f"install-mac.sh PF_KEY_ID {m.group(1).decode() if m else None}")

print(f'fails={fails}')
sys.exit(1 if fails else 0)
