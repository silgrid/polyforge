#!/usr/bin/env bash
# Gate 2's shared AIHub check (lib/gates/trust-chain.py --upload, polyforge#302) on synthetic uploads: every
# aihub/<arch> manifest of the upload names an image archive and a deploy package the upload carries with those bytes;
# the archive's index.json and manifest.json are the payload's manifestDigest and imageId; the image's aihub executable
# and the same upload's Bundle of that arch (station/aihub/aihub in its station component) are both the payload's
# aihub.sha256 — the shared AIHub and the hosts' built-in one are the same bytes. Envelopes carry a dummy signature:
# envelopes.mjs verifies signatures, this gate checks what they say. No network, no Docker.
set -uo pipefail
HERE=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
LIB=$HERE/../../lib
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
pass=0 fail=0
openssl genpkey -algorithm ed25519 -out "$T/key.pem" 2> /dev/null
openssl pkey -in "$T/key.pem" -pubout -out "$T/pub.pem"
KID=test-$(openssl pkey -pubin -in "$T/pub.pem" -outform DER | sha256sum | cut -c1-16)
# checks NAME WANT TEXT DIR: trust-chain.py --upload DIR exits WANT (0 or 1) and, for 1, prints a FAIL line with TEXT
checks() {
  local name=$1 want=$2 text=$3 dir=$4 rc
  python3 -I "$LIB/gates/trust-chain.py" --pubkey "$T/pub.pem" --key-id "$KID" --channel test --version 0.0.1-dev.1 \
    --stage0 2 --upload "$dir" > "$T/out" 2>&1
  rc=$?
  if [[ $rc == "$want" ]] && { [[ $want == 0 ]] || grep -q "^FAIL .*$text" "$T/out"; }; then
    pass=$((pass + 1)); printf 'ok   %s\n' "$name"
  else
    fail=$((fail + 1)); printf 'FAIL %s（退出码 %s，要 %s）\n' "$name" "$rc" "$want"; sed 's/^/     /' "$T/out" | tail -n 8
  fi
}
# upload DIR [CASE]: an upload with bundle/amd64 + aihub/amd64 (and an arm64 pair), as stage.mjs lays it out; CASE
# tampers with one thing
upload() {
  python3 -I - "$@" <<'PY'
import base64, hashlib, io, json, os, subprocess, sys, tarfile, zipfile
out, case = sys.argv[1], (sys.argv[2] if len(sys.argv) > 2 else '')
V, C = '0.0.1-dev.1', f'{sys.argv[1]}/dl/channels/test'
sha = lambda b: hashlib.sha256(b).hexdigest()
def put(rel, data):
    path = f'{C}/{rel}'
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, 'wb').write(data)
def envelope(payload):
    return (json.dumps({'key': 'test-0123456789abcdef', 'payload': base64.b64encode(json.dumps(payload).encode()).decode(),
                        'signature': base64.b64encode(b'\0' * 64).decode()}) + '\n').encode()
def tar_add(t, name, data):
    ti = tarfile.TarInfo(name); ti.size = len(data); t.addfile(ti, io.BytesIO(data))
for arch in ('amd64', 'arm64'):
    aihub = f'aihub executable {arch} {V}'.encode()
    built_in = b'another build' if case == 'bundle-differs' and arch == 'arm64' else aihub
    station = io.BytesIO()
    with zipfile.ZipFile(station, 'w') as z:
        z.writestr('station/aihub/aihub', built_in)
        z.writestr('station/station.mjs', b'')
    station = station.getvalue()
    comps = [{'name': n, 'sha256': sha(b), 'size': len(b), 'expanded': 1}
             for n, b in (('pf', b'pf'), ('station', station), ('web', b'web'), ('workflows', b'wf'))]
    for comp, b in zip(comps, (b'pf', station, b'web', b'wf')):
        if not (case == 'no-station-blob' and comp['name'] == 'station'):
            put(f'blobs/sha256/{comp["sha256"]}', b)
    if not (case == 'no-bundle' and arch == 'amd64'):
        m = envelope({'schema': 2, 'kind': 'bundle', 'channel': 'test', 'version': V, 'platform': f'linux/{arch}',
                      'published': '2026-12-02T00:00:00Z', 'components': comps})
        put(f'bundle/{arch}/manifest-{V}.json', m)
        put(f'bundle/{arch}/manifest.json', m)
    layer = io.BytesIO()
    with tarfile.open(fileobj=layer, mode='w') as l:
        tar_add(l, 'usr/bin/git', b'git')
        tar_add(l, 'aihub', b'tampered' if case == 'image-differs' and arch == 'amd64' else aihub)
    layer = layer.getvalue()
    config = json.dumps({'config': {'Entrypoint': ['/aihub'], 'Labels': {}}}).encode()
    manifest = json.dumps({'schemaVersion': 2, 'config': {'digest': f'sha256:{sha(config)}'},
                           'layers': [{'digest': f'sha256:{sha(layer)}'}]}).encode()
    img = io.BytesIO()
    with tarfile.open(fileobj=img, mode='w') as t:
        tar_add(t, f'blobs/sha256/{sha(layer)}', layer)
        tar_add(t, f'blobs/sha256/{sha(config)}', config)
        tar_add(t, f'blobs/sha256/{sha(manifest)}', manifest)
        tar_add(t, 'manifest.json', json.dumps([{'Config': f'blobs/sha256/{sha(config)}', 'Layers': [f'blobs/sha256/{sha(layer)}']}]).encode())
        tar_add(t, 'index.json', json.dumps({'schemaVersion': 2, 'manifests': [{'digest': f'sha256:{sha(manifest)}'}]}).encode())
        tar_add(t, 'oci-layout', b'{"imageLayoutVersion":"1.0.0"}')
    archive = subprocess.run(['zstd', '-q', '-c'], input=img.getvalue(), stdout=subprocess.PIPE, check=True).stdout
    kit = b'deploy kit ' + V.encode()
    name, kit_name = f'polyforge-aihub-{V}-{arch}.tar.zst', f'polyforge-aihub-deploy-{V}.tar.gz'
    put(f'aihub/{arch}/{name}', archive)
    if not (case == 'no-kit' and arch == 'arm64'):
        put(f'aihub/{arch}/{kit_name}', kit)
    payload = {'schema': 2, 'kind': 'aihub', 'channel': 'test', 'version': V, 'published': '2026-12-02T00:00:00Z',
               'platform': f'linux/{arch}', 'imageId': f'sha256:{sha(config)}', 'manifestDigest': f'sha256:{sha(manifest)}',
               'aihub': {'sha256': sha(aihub)}, 'file': name, 'size': len(archive), 'sha256': sha(archive),
               'deploy': {'file': kit_name, 'size': len(kit), 'sha256': sha(kit)}}
    if case == 'image-id' and arch == 'amd64':
        payload['imageId'] = 'sha256:' + 'f' * 64
    if case == 'manifest-digest' and arch == 'arm64':
        payload['manifestDigest'] = 'sha256:' + 'e' * 64
    if case == 'archive-sha' and arch == 'amd64':
        payload['sha256'] = 'd' * 64
    m = envelope(payload)
    put(f'aihub/{arch}/manifest-{V}.json', m)
    put(f'aihub/{arch}/manifest.json', m)
PY
}
upload "$T/good"
checks 'aihub：两个架构的存档、部署包、镜像 ID、manifest digest、aihub 与同次 Bundle 内置的一致 → 0' 0 '' "$T/good"
upload "$T/bundle-differs" bundle-differs
checks 'aihub：Bundle 里内置的 aihub 是另一份字节 → 失败（不同源）' 1 'aihub/arm64.*station/aihub/aihub' "$T/bundle-differs"
upload "$T/image-differs" image-differs
checks 'aihub：镜像里的 /aihub 不是信封说的那份 → 失败' 1 'aihub/amd64.*image /aihub' "$T/image-differs"
upload "$T/no-bundle" no-bundle
checks 'aihub：同一次上传没有同架构的 Bundle → 失败' 1 'aihub/amd64.*no bundle/amd64' "$T/no-bundle"
upload "$T/no-station-blob" no-station-blob
checks 'aihub：Bundle 的 station 组件不在上传里 → 失败' 1 'station component' "$T/no-station-blob"
upload "$T/no-kit" no-kit
checks 'aihub：部署包不在上传里 → 失败' 1 'aihub/arm64.*deploy package' "$T/no-kit"
upload "$T/image-id" image-id
checks 'aihub：imageId 不是存档的 Config → 失败' 1 'aihub/amd64.*imageId' "$T/image-id"
upload "$T/manifest-digest" manifest-digest
checks 'aihub：manifestDigest 不是存档 index.json 的 → 失败' 1 'aihub/arm64.*manifestDigest' "$T/manifest-digest"
upload "$T/archive-sha" archive-sha
checks 'aihub：存档的 sha256 与信封不符 → 失败' 1 'aihub/amd64.*archive' "$T/archive-sha"
mkdir -p "$T/none/dl/channels/test/mac"
checks 'aihub：上传里没有 aihub 系列 → 0（这一项不适用）' 0 '' "$T/none"
printf 'aihub-trust-test：通过 %s，失败 %s\n' "$pass" "$fail"
[[ $fail == 0 ]]
