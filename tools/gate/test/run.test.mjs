// run.test.mjs: tools/gate/run.sh runs gate.sh directly when the host can create
// namespaces, otherwise in a temporary container copied from the current
// container's image and mounts; arguments and the exit code pass through.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, tempDir } from './helpers.mjs';

const executable = (path, body) => writeFileSync(path, body, { mode: 0o755 });
const SEP = '\x1f';

function fixture(t) {
  const root = tempDir(t);
  const bin = join(root, 'bin');
  mkdirSync(join(root, 'tools', 'gate'), { recursive: true });
  mkdirSync(bin);
  const runSh = join(gateDir, 'run.sh');
  assert.ok(existsSync(runSh), 'tools/gate/run.sh must exist');
  copyFileSync(runSh, join(root, 'tools', 'gate', 'run.sh'));
  chmodSync(join(root, 'tools', 'gate', 'run.sh'), 0o755);
  cpSync(join(gateDir, 'lib'), join(root, 'tools', 'gate', 'lib'), { recursive: true });
  const gateArgs = join(root, 'gate-args');
  executable(join(root, 'tools', 'gate', 'gate.sh'), `#!/bin/sh
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\n'; } >> "$GATE_ARGS"
[ -z "\${GATE_FLAKY:-}" ] || echo "偶发 1 条：$GATE_FLAKY"
exit "\${GATE_RC:-0}"
`);
  const logs = { docker: join(root, 'docker-calls'), unshare: join(root, 'unshare-calls') };
  executable(join(bin, 'unshare'), `#!/bin/sh
printf '%s\\n' "$*" >> "$UNSHARE_LOG"
exit "\${FAKE_UNSHARE_RC:-0}"
`);
  executable(join(bin, 'docker'), `#!/usr/bin/env bash
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\n'; } >> "$DOCKER_LOG"
if [[ \${1:-} == inspect ]]; then
  [[ \${FAKE_INSPECT_RC:-0} == 0 ]] || { echo "Error: No such object" >&2; exit "\${FAKE_INSPECT_RC}"; }
  cat "$FAKE_INSPECT"
  exit 0
fi
if [[ \${1:-} == run ]]; then
  args=("$@")
  for ((i = 0; i < \${#args[@]}; i++)); do
    if [[ \${args[i]} == -c ]]; then
      j=$((i + 2))
      [[ \${args[j]:-} == gate ]] || exit 4
      cd "$FAKE_REPO" || exit 4
      exec bash tools/gate/gate.sh "\${args[@]:j+1}"
    fi
  done
  exit 5
fi
exit 3
`);
  // pf's list has two pages; its writes are logged, and fail when PF_FAILS is set
  executable(join(bin, 'pf'), `#!/usr/bin/env bash
[[ $1 != --json ]] || shift
if [[ $1 == queue ]]; then
  if [[ " $* " == *" --after next "* ]]; then cat "$PF_TICKETS"; else echo '{"items":[],"next_cursor":"next"}'; fi
  exit 0
fi
{ for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$PF_LOG"
[[ -z \${PF_FAILS:-} ]] || { echo 'pf: AUTH-403' >&2; exit 1; }
[[ $2 != create ]] || echo '{"slug":"polyforge#8"}'
`);
  const env = {
    ...process.env,
    PF_WI_ID: '',
    PF_LOG: join(root, 'pf-calls'),
    PF_TICKETS: join(root, 'tickets.json'),
    PATH: `${bin}:${process.env.PATH}`,
    HOME: join(root, 'home'),
    GATE_ARGS: gateArgs,
    DOCKER_LOG: logs.docker,
    UNSHARE_LOG: logs.unshare,
    FAKE_INSPECT: join(root, 'inspect.json'),
    FAKE_REPO: root,
  };
  const run = (args = [], extra = {}) => spawnSync('bash', [join(root, 'tools', 'gate', 'run.sh'), ...args], {
    cwd: root, encoding: 'utf8', env: { ...env, ...extra },
  });
  const records = (file) => existsSync(file)
    ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => line.split(SEP).filter((part) => part.length))
    : [];
  return { root, env, logs, run, records, gateArgs };
}

test('namespaces: run.sh runs gate.sh directly and passes arguments and a failing exit code through', (t) => {
  const f = fixture(t);
  const failed = f.run(['--groups', 'Q', '--no-reuse'], { FAKE_UNSHARE_RC: '0', GATE_RC: '1' });
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(f.records(f.gateArgs).at(-1), ['--groups', 'Q', '--no-reuse']);
  assert.match(readFileSync(f.logs.unshare, 'utf8'), /-n -m true/);
  assert.equal(existsSync(f.logs.docker), false, 'the container path must not run when unshare works');
  const passed = f.run(['--groups', 'Q'], { FAKE_UNSHARE_RC: '0', GATE_RC: '0' });
  assert.equal(passed.status, 0, passed.stderr);
  assert.deepEqual(f.records(f.gateArgs).at(-1), ['--groups', 'Q']);
});

test('no namespaces: run.sh copies the current image and mounts into a removed temporary container', (t) => {
  const f = fixture(t);
  const inspect = [{
    Config: { Image: 'example/current:tag' },
    Image: 'sha256:abc',
    Mounts: [
      { Type: 'bind', Source: '/host/home', Destination: '/root', RW: true },
      { Type: 'bind', Source: '/host/station', Destination: '/var/lib/polyforge/station', RW: false },
      { Type: 'volume', Name: 'cachevol', Source: '/var/lib/docker/volumes/cachevol/_data', Destination: '/cache', RW: true },
      { Type: 'tmpfs', Source: '', Destination: '/run/tmpfs', RW: true },
    ],
  }];
  writeFileSync(f.env.FAKE_INSPECT, JSON.stringify(inspect));
  const r = f.run(['--groups', 'Q'], { FAKE_UNSHARE_RC: '1', GATE_RC: '1' });
  assert.equal(r.status, 1, r.stderr);
  const calls = f.records(f.logs.docker);
  assert.equal(calls.length, 2, 'docker inspect then docker run');
  assert.deepEqual(calls[0], ['inspect', hostname()]);
  const args = calls[1];
  assert.equal(args[0], 'run');
  assert.ok(args.includes('--rm'));
  assert.ok(args.includes('--init'));
  const valuesOf = (flag) => args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []));
  assert.deepEqual(valuesOf('--cap-add'), ['SYS_ADMIN', 'NET_ADMIN']);
  assert.deepEqual(valuesOf('--security-opt'), ['apparmor=unconfined']);
  assert.deepEqual(valuesOf('--shm-size'), ['1g']);
  assert.deepEqual(valuesOf('-v'), ['/host/home:/root:rw', '/host/station:/var/lib/polyforge/station:ro', 'cachevol:/cache:rw']);
  assert.deepEqual(valuesOf('--tmpfs'), ['/run/tmpfs', `${f.env.HOME}/.local/share/pf-antigravity`]);
  const envs = new Map(valuesOf('-e').map((entry) => entry.split(/=(.*)/s).slice(0, 2)));
  assert.equal(envs.get('HOME'), f.env.HOME);
  assert.equal(envs.get('LANG'), 'C.UTF-8');
  assert.equal(envs.get('TZ'), 'UTC');
  assert.equal(envs.get('PATH'), `${f.env.HOME}/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`);
  assert.ok(!envs.get('PATH').includes('/opt/polyforge'));
  const entrypoint = args.indexOf('--entrypoint');
  assert.ok(entrypoint > 0);
  assert.equal(args[entrypoint + 1], 'bash');
  assert.equal(args[entrypoint + 2], 'example/current:tag');
  assert.deepEqual(f.records(f.gateArgs).at(-1), ['--groups', 'Q']);
});

test('no namespaces and no inspectable container: run.sh exits non-zero and says what is missing', (t) => {
  const f = fixture(t);
  writeFileSync(f.env.FAKE_INSPECT, '[]');
  const r = f.run([], { FAKE_UNSHARE_RC: '1', FAKE_INSPECT_RC: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /docker inspect|current container/i);
  assert.equal(f.records(f.logs.docker).some((call) => call[0] === 'run'), false);
});

const flakyTest = '[phone-412-ui-execution] › test/mobile-run-pane.spec.ts › 队列：开聊把话填进会话';
function flakyGate(t, tickets = []) {
  const f = fixture(t);
  writeFileSync(f.env.PF_TICKETS, JSON.stringify({ items: tickets, next_cursor: '' }));
  const list = join(f.root, 'flaky.tsv');
  writeFileSync(list, `G8.test-browser\t${flakyTest}\t${'1'.repeat(40)}\t/logs/test-browser.log\n`);
  const calls = () => existsSync(f.env.PF_LOG)
    ? readFileSync(f.env.PF_LOG, 'utf8').split('\x1e').filter(Boolean).map((call) => call.split(SEP).slice(0, -1)) : [];
  return { ...f, calls, run: (extra = {}) => f.run([], { FAKE_UNSHARE_RC: '0', GATE_FLAKY: list, ...extra }) };
}

test('a flaky test becomes a draft ticket, whatever the gate ended with', (t) => {
  for (const rc of ['0', '1']) {
    const f = flakyGate(t, [{ slug: 'polyforge#7', goal: `门禁偶发：${flakyTest}`, status: 'done' }]);
    const r = f.run({ GATE_RC: rc });
    assert.equal(r.status, Number(rc), r.stderr);
    const calls = f.calls();
    assert.equal(calls.length, 1, r.stdout + r.stderr);
    assert.deepEqual(calls[0].slice(0, 7), ['file', 'create', '--project', 'polyforge', '--goal', `门禁偶发：${flakyTest}`, '--content']);
    assert.equal(calls[0].length, 8, 'no lane: a draft');
    assert.match(calls[0][7], /G8\.test-browser[^]*1{40}[^]*\/logs\/test-browser\.log/);
    assert.match(r.stdout, /polyforge#8/);
  }
});

test('while its ticket is open a flaky test only adds a comment to it', (t) => {
  const f = flakyGate(t, [{ slug: 'polyforge#7', goal: `门禁偶发：${flakyTest}`, status: 'parked' }]);
  assert.equal(f.run().status, 0);
  const calls = f.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 4), ['file', 'comment', 'polyforge#7', '--body']);
  assert.match(calls[0][4], /\/logs\/test-browser\.log/);
});

test('a ticket that cannot be filed is printed and leaves the gate its exit code', (t) => {
  const f = flakyGate(t);
  for (const rc of ['0', '1']) {
    const r = f.run({ PF_FAILS: '1', GATE_RC: rc });
    assert.equal(r.status, Number(rc));
    assert.match(r.stderr, /AUTH-403/);
  }
});

test('inside a workflow step, or without a flaky test, no ticket is filed', (t) => {
  const f = flakyGate(t);
  assert.equal(f.run({ PF_WI_ID: 'wi_1' }).status, 0);
  assert.equal(f.run({ GATE_FLAKY: '' }).status, 0);
  assert.deepEqual(f.calls(), []);
});

test('a signal to run.sh ends the gate, whose own processes can still be interrupted', async (t) => {
  const f = fixture(t);
  executable(join(f.root, 'tools', 'gate', 'gate.sh'), `#!/usr/bin/env bash
trap 'kill "$!"; echo stopped > "$GATE_ARGS"; exit 143' TERM
grep SigIgn /proc/self/status > "$GATE_ARGS.ignored"
sleep 60 & wait
`);
  const child = spawn('bash', [join(f.root, 'tools', 'gate', 'run.sh')], { cwd: f.root, env: f.env, stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.resume();
  const ended = new Promise((resolve) => child.on('exit', resolve));
  for (const until = Date.now() + 20000; !(existsSync(`${f.gateArgs}.ignored`) && readFileSync(`${f.gateArgs}.ignored`, 'utf8'));) {
    assert.ok(Date.now() < until, 'the gate starts');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill('SIGTERM');
  assert.equal(await ended, 143);
  assert.equal(readFileSync(f.gateArgs, 'utf8'), 'stopped\n');
  assert.equal(parseInt(readFileSync(`${f.gateArgs}.ignored`, 'utf8').split(/\s+/)[1], 16) & 2, 0, 'SIGINT is not ignored');
});
