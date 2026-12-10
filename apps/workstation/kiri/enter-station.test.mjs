// carries: apps/workstation/kiri/enter-station.sh, apps/workstation/kiri/Containerfile
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { needRoot } from '../test-host.mjs';

const script = fileURLToPath(new URL('./enter-station.sh', import.meta.url));
const read = name => readFile(new URL(name, import.meta.url), 'utf8');

// The image's own user is node. Its two long-running starts enter it as root with PF_STATION_USER=0:0, the host user
// (the host runs as root only): the Linux installer's override (`user: "0:0"`) and the Mac's start.mjs (`--user 0:0`).
// A `docker exec` into either is root's: the Mac app's `docker exec ID bootloader check|upgrade`
// (client/src/main/local-workstation.ts), its migration pump (--user 0:0). start.mjs's one-shot stage 0 runs
// (`docker run --user 0:0`, PF_STATION_USER=0:0) are root as well.
test('the image runs as node; the Linux installer and the Mac start enter it as root with PF_STATION_USER', async () => {
  const lines = (await read('./Containerfile')).split('\n').filter(line => /^(USER|ENTRYPOINT|CMD) /.test(line));
  assert.deepEqual(lines.slice(-3), ['USER node', 'ENTRYPOINT ["/opt/polyforge/bootstrap/enter-station.sh"]',
    'CMD ["/opt/polyforge/bootstrap/bootloader", "boot"]']);
  assert.doesNotMatch(await read('../compose.linux.yaml'), /^\s*user:/m);
  assert.match(await read('../install-workstation.sh'), /printf '%s\\n' '    user: "0:0"'/);
  const start = await read('./start.mjs');
  assert.match(start, /'--privileged', '--user', stationUser,/);
  assert.match(start, /const stationUser = '0:0';/);
  assert.match(await read('../install-workstation.sh'), /^target=0:0$/m);
});

// The host runs as root only: as root, any PF_STATION_USER but 0:0 stops the entrypoint before it changes anything
// and before the command runs. It runs isolated, so that a regression cannot reach this machine either: in a private
// mount namespace with /etc under an overlay whose upper layer is a tmpfs of that namespace (a passwd rewrite lands
// there and goes with it; the case reports what was written), and /opt and /run/polyforge empty (no real engine gate
// can start). HOME is root's home in /etc/passwd, so a regression that lets the user through reaches the command
// (status 0, stdout "ran") and fails cleanly. ENTER_STATION_UNDER_TEST names another script (the red run of a mutant).
const underTest = process.env.ENTER_STATION_UNDER_TEST || script;
function isolated(user, scratch) {
  const inner = String.raw`set -u
mount -t tmpfs -o mode=700 pf-scratch "$T" || exit 90
mkdir "$T/up" "$T/work"
mount -t overlay pf-etc -o "lowerdir=/etc,upperdir=$T/up,workdir=$T/work" /etc || exit 91
if [ -d /opt ]; then mount -t tmpfs -o mode=755 pf-opt /opt || exit 92; fi
if [ -d /run/polyforge ]; then mount -t tmpfs -o mode=755 pf-run /run/polyforge || exit 93; fi
home=$(getent passwd 0 | cut -d: -f6)
env -i PATH="$PATH" HOME="$home" PF_STATION_USER="$UNDER_TEST_USER" bash "$SCRIPT" sh -c 'echo ran' > "$OUT/stdout" 2> "$OUT/stderr"
echo $? > "$OUT/status"
ls -A "$T/up" > "$OUT/etc-writes"
`;
  const out = join(scratch, `out-${Buffer.from(user).toString('hex')}`);
  const tmp = join(scratch, `tmp-${Buffer.from(user).toString('hex')}`);
  mkdirSync(out);
  mkdirSync(tmp);
  const run = spawnSync('unshare', ['--mount', '--propagation', 'private', 'sh', '-c', inner], { encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH, T: tmp, OUT: out, SCRIPT: underTest, UNDER_TEST_USER: user } });
  assert.equal(run.status, 0, `isolation for ${JSON.stringify(user)}: ${run.status} ${run.stderr}`);
  const read = name => readFileSync(join(out, name), 'utf8');
  return { status: Number(read('status')), stdout: read('stdout'), stderr: read('stderr'), etcWrites: read('etc-writes') };
}
test('as root, a PF_STATION_USER other than 0:0 is refused before anything changes', { timeout: 60_000 }, async t => {
  needRoot('this case');
  const scratch = mkdtempSync(join(tmpdir(), 'enter-station-refuse-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const passwd = readFileSync('/etc/passwd');
  for (const user of ['1000:1000', '0:1', '1001:0', 'node', ' 0:0']) {
    const result = isolated(user, scratch);
    assert.equal(result.stdout, '', user);
    assert.equal(result.stderr, `enter-station: the host runs as root only: PF_STATION_USER must be 0:0, not '${user}'\n`, user);
    assert.equal(result.status, 1, user);
    assert.equal(result.etcWrites, '', user);
  }
  assert.ok(readFileSync('/etc/passwd').equals(passwd), "this machine's /etc/passwd changed");
});

// The entrypoint replaces itself with the command (tini's child stays the bootstrap). As root with PF_STATION_USER=0:0
// and another HOME than root's it would rewrite this machine's /etc/passwd, so that branch is left to the image smokes.
test('without PF_STATION_USER, or started by another user than root, the command runs unchanged in its place', () => {
  const run = env => spawnSync('bash', [script, 'sh', '-c', 'printf "%s %s %s" "$$" "$(id -u)" "$*"', 'sh', 'a b', 'c'],
    { env: { PATH: process.env.PATH, HOME: '/nonexistent', ...env }, encoding: 'utf8' });
  const cases = [{}];
  if (process.getuid?.() !== 0) cases.push({ PF_STATION_USER: '1001:1001' }, { PF_STATION_USER: 'not-a-user' });
  for (const env of cases) {
    const result = run(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${result.pid} ${process.getuid?.()} a b c`, JSON.stringify(env));
  }
});

// The engine gate (`bootloader engine-gate`) starts from the root branch only, in a privileged container: here inside
// `unshare --mount` as root (holding every capability, as a privileged container's root does), with a tmpfs on /opt
// carrying a stand-in bootloader that records how it was started (it runs this Node, bound to a file outside /opt
// first: on a polyforge host it may live under /opt). HOME is root's home here, as both
// long-running starts set it (/root), so there is no passwd rewrite and it runs on this machine.
test('as root with PF_STATION_USER=0:0 in a privileged container the gate starts in its own session before the command; not privileged, or without PF_STATION_USER, it does not',
  { timeout: 20_000 }, async t => {
    needRoot('this case');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const scratch = await mkdtemp(join(tmpdir(), 'enter-station-gate-'));
    t.after(() => rm(scratch, { recursive: true, force: true }));
    const gate = String.raw`import { renameSync, writeFileSync } from 'node:fs';
const stat = (await import('node:fs')).readFileSync('/proc/self/stat', 'utf8').split(') ')[1].split(' ');
const state = process.argv[process.argv.indexOf('--state') + 1];
writeFileSync(state + '/gate.tmp', JSON.stringify({ argv: process.argv.slice(2), uid: process.getuid(), pid: process.pid,
  pgid: Number(stat[2]), sid: Number(stat[3]), stdin: (await import('node:fs')).readlinkSync('/proc/self/fd/0') }));
renameSync(state + '/gate.tmp', state + '/gate.json');`;
    const inner = String.raw`set -eu
: > "$SCRATCH/node"
mount --bind "$NODE" "$SCRATCH/node"
mount -t tmpfs tmpfs /opt
mkdir -p /opt/polyforge/bootstrap
printf '%s' "$GATE" > /opt/polyforge/bootstrap/gate.mjs
printf '#!/bin/sh\nexec "%s" /opt/polyforge/bootstrap/gate.mjs "$@"\n' "$SCRATCH/node" > /opt/polyforge/bootstrap/bootloader
chmod 0755 /opt/polyforge/bootstrap/bootloader
mkdir -p "$STATE"
run() { env -i PATH="$PATH" HOME="$(getent passwd 0 | cut -d: -f6)" PF_STATION_STATE="$STATE" "$@" bash "$SCRIPT" sh -c 'for i in $(seq 50); do [ -e "$PF_STATION_STATE/gate.json" ] && break; sleep 0.1; done; cat "$PF_STATION_STATE/gate.json" 2>/dev/null || printf none; echo " $$"'; }
run PF_STATION_USER=0:0
rm -f "$STATE/gate.json"
run PF_STATION_USER=0:0 setpriv --bounding-set -sys_admin --
rm -f "$STATE/gate.json"
run
`;
    const state = join(scratch, 'state');
    const result = spawnSync('unshare', ['--mount', 'bash', '-c', inner], { encoding: 'utf8',
      env: { PATH: process.env.PATH, NODE: process.execPath, SCRATCH: scratch, GATE: gate, STATE: state, SCRIPT: script } });
    assert.equal(result.status, 0, result.stderr);
    const [privileged, unprivileged, plain] = result.stdout.trim().split('\n').map(line => {
      const [json, pid] = line.split(' ').length > 1 ? [line.slice(0, line.lastIndexOf(' ')), line.slice(line.lastIndexOf(' ') + 1)] : [line, ''];
      return { gate: json === 'none' ? null : JSON.parse(json), pid: Number(pid) };
    });
    assert.deepEqual(privileged.gate.argv, ['engine-gate', '--state', state, '--owner', '0:0']);
    assert.equal(privileged.gate.uid, 0);
    // setsid -f: its own session and group, apart from the entrypoint's process (now the command, same pid).
    assert.equal(privileged.gate.sid, privileged.gate.pid);
    assert.equal(privileged.gate.pgid, privileged.gate.pid);
    assert.notEqual(privileged.gate.pid, privileged.pid);
    assert.equal(privileged.gate.stdin, '/dev/null');
    assert.equal(unprivileged.gate, null);
    assert.equal(plain.gate, null);
  });
