// carries: apps/workstation/kiri/compat-probe.sh
// The probe against stand-ins for docker, ps, unshare and python3 on PATH: each item's same/differs/untested line, the
// usage errors, and that everything it made is removed by name, also when a probe breaks.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = join(dirname(fileURLToPath(import.meta.url)), 'compat-probe.sh');
const T = { timeout: 60_000 };

// FAKE=kiri answers as the host's Kiri does, FAKE=docker as Docker does; FAKE_BREAK=network makes network create fail.
const fakeDocker = String.raw`#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_DIR/calls"
case "$1" in
  save)
    out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
    mkdir -p "$FAKE_DIR/tar"; echo '[]' > "$FAKE_DIR/tar/manifest.json"; files=manifest.json
    if [ "$FAKE" = docker ]; then echo '{}' > "$FAKE_DIR/tar/index.json"; files="$files index.json"; fi
    if [ -n "$out" ]; then tar -cf "$out" -C "$FAKE_DIR/tar" $files; else tar -cf - -C "$FAKE_DIR/tar" $files; fi ;;
  network)
    case "$2" in
      create) [ "$FAKE_BREAK" = network ] && { echo 'network create refused' >&2; exit 1; }; echo id ;;
      inspect) echo 192.0.2.1 ;;
    esac ;;
  volume) ;;
  run)
    case "$*" in
      *--init*) [ "$FAKE" = docker ] && echo docker-init || echo kiri-init ;;
      *) echo container-id ;;
    esac ;;
  exec)
    case "$*" in
      *' docker run '*) [ "$FAKE" = docker ] || { echo "Unable to find image 'img:1' locally" >&2; exit 125; } ;;
      *' docker load'*) cat > /dev/null ;;
    esac ;;
  ps) [ "$FAKE" = docker ] || echo buildx_buildkit_kiri-build0 ;;
  rm) ;;
esac
`;

function setup(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-compat-probe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const put = (name, text) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
  put('docker', fakeDocker);
  put('ps', '#!/bin/sh\necho /sbin/init\n[ "$FAKE" = docker ] || echo "/state/containers/bin/0.3.0/kiri daemon"\n');
  put('unshare', '#!/bin/sh\n[ "$FAKE" = docker ] && exit 0\necho "ls: cannot open directory \'x\': Permission denied" >&2\nexit 2\n');
  put('python3', '#!/bin/sh\n[ "$FAKE" = docker ]\n');
  const workspace = join(dir, 'workspace');
  mkdirSync(workspace, { mode: 0o750 });
  const run = (args, extra = {}) => {
    const r = spawnSync('bash', [probe, ...args], { encoding: 'utf8',
      env: { PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_DIR: dir, TMPDIR: dir, ...env, ...extra } });
    const lines = r.stdout.trim() ? r.stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
    return { ...r, lines, results: Object.fromEntries(lines.map(line => [line.id, line.result])) };
  };
  const calls = () => { try { return readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n'); } catch { return []; } };
  return { run, calls, workspace };
}

const items = ['save-oci', 'network-bridge', 'dind-name', 'ps-engine', 'userns-workspace', 'init-pid1', 'build-container'];

test('on Kiri every listed difference shows, one JSON line per item in order', T, t => {
  const s = setup(t, { FAKE: 'kiri' });
  const r = s.run(['--image', 'img:1', '--prefix', 'pf-t-', '--dind-image', 'dind:1', '--workspace', s.workspace]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.lines.map(line => line.id), items);
  assert.deepEqual(Object.values(r.results), items.map(() => 'differs'));
  assert.match(r.lines[2].detail, /Unable to find image/);
  assert.match(r.lines[4].detail, /^unshare --map-root-user cannot list .* \(750 \d+:\d+\)$/);
});

test('on Docker each item is the same; without a BuildKit container that item is untested', T, t => {
  const s = setup(t, { FAKE: 'docker' });
  const r = s.run(['--image', 'img:1', '--dind-image', 'dind:1', '--workspace', s.workspace]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.results, { 'save-oci': 'same', 'network-bridge': 'same', 'dind-name': 'same', 'ps-engine': 'same',
    'userns-workspace': 'same', 'init-pid1': 'same', 'build-container': 'untested' });
});

test('only resources named by the prefix, all removed by name on exit; no --dind-image leaves dind-name untested', T, t => {
  const s = setup(t, { FAKE: 'kiri' });
  const r = s.run(['--image', 'img:1', '--prefix', 'pf-t-', '--workspace', s.workspace]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.results['dind-name'], 'untested');
  const calls = s.calls();
  for (const call of calls.filter(line => /^(network create|volume create|run )/.test(line))) assert.match(call, /pf-t-/, call);
  assert.ok(calls.includes('rm -f pf-t-box pf-t-dind'), calls.join('\n'));
  assert.ok(calls.includes('network rm pf-t-net'));
  assert.ok(calls.includes('volume rm pf-t-dind-docker'));
});

test('a probe that cannot run is untested and the exit is 1; the cleanup still runs', T, t => {
  const s = setup(t, { FAKE: 'kiri', FAKE_BREAK: 'network' });
  const r = s.run(['--image', 'img:1', '--prefix', 'pf-t-', '--workspace', s.workspace]);
  assert.equal(r.status, 1);
  assert.equal(r.results['network-bridge'], 'untested');
  assert.match(r.lines.find(line => line.id === 'network-bridge').detail, /network create refused/);
  assert.equal(r.lines.length, items.length);
  assert.ok(s.calls().includes('volume rm pf-t-dind-docker'));
});

test('usage: --image is required, the prefix is lower case and ends in a dash, unknown options refused', T, t => {
  const s = setup(t, { FAKE: 'kiri' });
  for (const args of [[], ['--image'], ['--image', 'img:1', '--prefix', 'PF-'], ['--image', 'img:1', '--prefix', 'pf'], ['--image', 'img:1', '--x']]) {
    const r = s.run(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /^usage: compat-probe\.sh/);
  }
  assert.deepEqual(s.calls(), []);
});
