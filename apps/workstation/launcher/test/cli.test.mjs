// carries: apps/workstation/launcher/{cli,control,settle,supervise}.mjs
// The one-shot entries as stage 0 runs them (PF_BOOT_* environment, CONTRACT §I1.8): cli.mjs against a fake control
// socket and boot-state.json (I4: upgrade's dev.25 answers, revert's §I1.18.3 answers and exit codes), the control
// client's time limits (ported), settle.mjs, and supervise.mjs refusing to run without stage 0.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { ask } from '../control.mjs';
import { directory, fixtureAihub, fixturePf, launcherDir } from './fixtures.mjs';

// A release's pf and the AIHub it hands `pf aihub` to (CONTRACT 附录 D2).
async function writeRelease(dir) {
  await mkdir(join(dir, 'bin'), { recursive: true });
  await writeFile(join(dir, 'bin/pf'), fixturePf('v0.2.4'), { mode: 0o755 });
  await mkdir(join(dir, 'station/aihub'), { recursive: true });
  await writeFile(join(dir, 'station/aihub/aihub'), fixtureAihub, { mode: 0o755 });
}

const current = { version: '0.3.0-dev.2', id: randomUUID() };
const previous = { version: '0.3.0-dev.1', id: randomUUID() };

function bootEnv(state, mode = 'cli', extra = {}) {
  return { PATH: process.env.PATH, PF_STATION_STATE: state, PF_BOOT_ABI: '1', PF_STATION_LAUNCHER: 'm1', PF_BOOT_MODE: mode,
    PF_BOOT_RELEASE: current.id, PF_BOOT_RELEASE_DIR: join(state, 'components/releases', current.id), PF_BOOT_VERSION: current.version,
    PF_BOOT_FOSTER: '0', PF_BOOT_TRANSITION: '', PF_BOOT_BASE_LEVEL: '1', PF_BOOT_STATE_DIR: join(state, 'components'), ...extra };
}

// Runs a launcher entry asynchronously (the fake supervisor in this process must keep answering).
function entry(file, args, env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(launcherDir, file), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => resolve({ code, stdout, json: stdout ? JSON.parse(stdout) : undefined, last: stderr.trimEnd().split('\n').at(-1) }));
  });
}

// A fake supervisor on <c>/control.sock: answers each request with `answer(input)`; records the requests.
async function supervisor(t, state, answer) {
  const c = join(state, 'components');
  await mkdir(c, { recursive: true });
  const requests = [];
  const server = createServer(socket => socket.once('data', chunk => {
    const input = JSON.parse(chunk);
    requests.push(input);
    socket.end(`${JSON.stringify(answer(input))}\n`);
  }));
  await new Promise(resolve => server.listen(join(c, 'control.sock'), resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { requests, c };
}

// Nothing was asked of a supervisor the CLI never reached (no control socket yet, or a stale one): `upgrade` answers
// unchanged, as the supervisor's own refusals do, never recovery-required.
test('an upgrade that cannot reach the supervisor reports the host unchanged', async t => {
  const state = await directory(t);
  await mkdir(join(state, 'components'), { recursive: true });
  for (const prepare of [async () => {}, () => writeFile(join(state, 'components/control.sock'), '')]) {
    await prepare();
    const answer = spawnSync(process.execPath, [join(launcherDir, 'cli.mjs'), 'upgrade', '0.3.0-dev.3'], { encoding: 'utf8', env: bootEnv(state) });
    assert.deepEqual([answer.status, JSON.parse(answer.stdout)],
      [0, { status: 'unchanged', version: '0.3.0-dev.2', reason: 'supervisor-unavailable' }], answer.stderr);
  }
});

// The supervisor bounds an upgrade, a revert and a restore itself (a snapshot and a migration may take 900 s each):
// their CLI waits for the answer however long it takes. Any other command gives up once its connection idles.
test('the CLI waits for an upgrade, a revert, a restore or a delete however long it takes, and gives up on any other command', async t => {
  const root = await directory(t);
  const control = join(root, 'control.sock');
  const server = createServer(socket => socket.once('data', () =>
    setTimeout(() => socket.end('{"value":{"answered":true}}\n'), 300)));
  await new Promise(resolve => server.listen(control, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const input of [{ command: 'upgrade', version: '0.3.0-dev.3' }, { command: 'aihub', action: 'restore', snapshot: 'x' },
    { command: 'aihub', action: 'delete' }, { command: 'revert', expectCurrent: current.id, to: previous.id }]) {
    assert.deepEqual(await ask({ control }, input, 100), { answered: true }, JSON.stringify(input));
  }
  for (const input of [{ command: 'launcher', action: 'status' }, { command: 'aihub', action: 'status' }]) {
    await assert.rejects(ask({ control }, input, 100), /no response/, JSON.stringify(input));
  }
});

// dev.31: `aihub delete` and `aihub purge <name>…` go to the supervisor as their commands; a purge of 20 names of 199
// characters fits the control socket's one request line (the host page sends as many).
test('aihub delete and aihub purge ask the supervisor; twenty long names fit one request', async t => {
  const state = await directory(t);
  const { requests } = await supervisor(t, state, input => ({ value: { state: 'running', action: input.action } }));
  const names = Array.from({ length: 20 }, (_, i) => `20261205T0102${String(i).padStart(2, '0')}Z-${'x'.repeat(181)}`);
  const run = args => new Promise(resolve => {
    const child = spawn(process.execPath, [join(launcherDir, 'cli.mjs'), ...args], { env: bootEnv(state) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => resolve({ code, json: stdout ? JSON.parse(stdout) : undefined, last: stderr.trimEnd().split('\n').at(-1) }));
  });
  assert.deepEqual([(await run(['aihub', 'delete'])).json, (await run(['aihub', 'purge', ...names])).json],
    [{ state: 'running', action: 'delete' }, { state: 'running', action: 'purge' }]);
  assert.deepEqual(requests, [{ command: 'aihub', action: 'delete' }, { command: 'aihub', action: 'purge', names }]);
  for (const args of [['aihub', 'purge'], ['aihub', 'delete', 'x'], ['aihub', 'purge', ...names, 'one-more']]) {
    const refused = await run(args);
    assert.equal(refused.code, 1, args.join(' '));
    assert.match(refused.last, /^usage: /);
  }
  assert.equal(requests.length, 2);
});

for (const [outcome, notes, expected] of [
  ['upgraded', [], { status: 'upgraded', version: '0.3.0-dev.3' }],
  ['rolled-back', [], { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' }],
  ['rolled-back', ['aihub-restore-required'], { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'aihub-restore-required' }],
]) {
  test(`upgrade waits through the switch for boot-state's outcome: ${outcome}${notes.length ? ' with a held hub' : ''}`, async t => {
    const state = await directory(t);
    const transition = randomUUID();
    const to = { version: '0.3.0-dev.3', id: randomUUID() };
    const { requests, c } = await supervisor(t, state, () => ({ value: { status: 'switching', version: current.version, transition, to } }));
    await writeFile(join(c, 'boot-state.json'), JSON.stringify({ state: 'running', running: { id: current.id, ready: true }, lastOutcome: null }));
    const pending = entry('cli.mjs', ['upgrade', '0.3.0-dev.3'], bootEnv(state));
    setTimeout(() => void writeFile(join(c, 'boot-state.json'), JSON.stringify({ state: 'running',
      running: { id: outcome === 'upgraded' ? to.id : current.id, ready: true },
      lastOutcome: { transition, kind: 'upgrade', outcome, from: current, to, reason: outcome === 'upgraded' ? null : 'component-health-failed', notes } })), 600);
    const answer = await pending;
    assert.deepEqual([answer.code, answer.json], [0, expected]);
    assert.deepEqual(requests, [{ command: 'upgrade', version: '0.3.0-dev.3' }]);
  });
}

test('upgrade passes the supervisor\'s own answers through unchanged (dev.25 statuses and base-required)', async t => {
  const state = await directory(t);
  const answers = [{ status: 'unchanged', version: current.version, reason: 'base-required' },
    { status: 'recovery-required', version: current.version, reason: 'daemon-drained-busy' },
    { status: 'rolled-back', version: current.version, reason: 'aihub-integrity-failed' }];
  let at = 0;
  await supervisor(t, state, () => ({ value: answers[at++] }));
  for (const expected of answers) {
    const answer = await entry('cli.mjs', ['upgrade', '0.3.0-dev.3'], bootEnv(state));
    assert.deepEqual([answer.code, answer.json], [0, expected]);
  }
});

test('revert answers in the §I1.18.3 shape with exit codes 0, 3 and 5, and 2 for bad arguments', async t => {
  const state = await directory(t);
  const transitions = [randomUUID(), randomUUID()];
  const replies = [{ value: { status: 'refused', mode: 'online', reason: 'revert-no-snapshot', current } },
    { value: { status: 'switching', mode: 'online', transition: transitions[0], current } },
    { value: { status: 'switching', mode: 'online', transition: transitions[1], current } }];
  let at = 0;
  const { requests, c } = await supervisor(t, state, () => replies[at++]);
  const args = ['revert', '--expect-current', current.id, '--to', previous.id];
  const refused = await entry('cli.mjs', args, bootEnv(state));
  assert.deepEqual([refused.code, refused.json, refused.last], [3,
    { status: 'refused', mode: 'online', reason: 'revert-no-snapshot', current }, 'revert-no-snapshot']);
  await writeFile(join(c, 'boot-state.json'), JSON.stringify({ lastOutcome: { transition: transitions[0], kind: 'revert', outcome: 'reverted',
    from: current, to: previous, reason: null, notes: [] } }));
  const reverted = await entry('cli.mjs', args, bootEnv(state));
  assert.deepEqual([reverted.code, reverted.json], [0, { status: 'reverted', mode: 'online', reason: null, current: previous }]);
  await writeFile(join(c, 'boot-state.json'), JSON.stringify({ running: { id: current.id, ready: true }, lastOutcome: { transition: transitions[1],
    kind: 'revert', outcome: 'rolled-back', from: current, to: previous, reason: 'aihub-restore-required', notes: [] } }));
  const failed = await entry('cli.mjs', args, bootEnv(state));
  assert.deepEqual([failed.code, failed.json, failed.last], [5,
    { status: 'failed', mode: 'online', reason: 'aihub-restore-required', current }, 'aihub-restore-required']);
  assert.deepEqual(requests.map(input => input.command), ['revert', 'revert', 'revert']);
  assert.equal((await entry('cli.mjs', ['revert', '--to', previous.id], bootEnv(state))).code, 2);
  // No supervisor (live lock, socket gone): refused, nothing changed.
  const lonely = await directory(t);
  const unreachable = await entry('cli.mjs', args, bootEnv(lonely));
  assert.deepEqual([unreachable.code, unreachable.json.status, unreachable.last], [3, 'refused', 'supervisor-unavailable']);
});

test('settle restores the snapshot of the revert it settles with its own pf when that pf refuses the store, and fails without its transition', async t => {
  const state = await directory(t);
  const c = join(state, 'components');
  await writeRelease(join(c, 'releases', current.id));
  const hub = join(state, 'aihub');
  const name = '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
  await mkdir(join(hub, 'data'), { recursive: true });
  await mkdir(join(hub, 'snapshots', name), { recursive: true });
  await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: true }));
  await writeFile(join(hub, 'data/aihub.db'), 'store\nmigrated v0.3.1\n');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0', 'v0.3.1'] }));
  await writeFile(join(hub, 'snapshots', name, 'aihub.db'), 'store\n');
  await writeFile(join(hub, 'snapshots', name, 'schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
  await writeFile(join(hub, 'snapshots', name, 'manifest.json'), '{}');
  const from = { version: '0.3.0-dev.3', id: randomUUID() };
  const id = randomUUID();
  const env = { ...bootEnv(state, 'settle', { PF_BOOT_TRANSITION: id }), FIXTURE_LOG: join(state, 'log.jsonl') };
  const missing = await entry('settle.mjs', [], env);
  assert.deepEqual([missing.code, missing.last], [1, 'settle-transition-invalid']);
  await writeFile(join(c, 'transition.json'), JSON.stringify({ schema: 1, id, kind: 'revert', from, to: current, phase: 'trial', reason: null,
    createdAt: 'x', updatedAt: 'x', trialStartedAt: 'x', payload: {} }));
  const settled = await entry('settle.mjs', [], env);
  assert.equal(settled.code, 0, settled.last);
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\n');
  assert.equal((await readdir(join(hub, 'quarantine'))).length, 1);
  assert.equal(settled.last, 'launcher settled');
  assert.deepEqual((await readFile(join(state, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => Object.keys(JSON.parse(line))[2]),
    ['migrate', 'restore']);
  // Settle never deletes the transition (stage 0 does after exit 0) and never writes stdout.
  assert.equal(JSON.parse(await readFile(join(c, 'transition.json'), 'utf8')).phase, 'trial');
  assert.equal(settled.stdout, '');
  await writeFile(join(state, 'fixture.json'), '{"restore":"fail"}');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0', 'v0.3.1'] }));
  const failed = await entry('settle.mjs', [], { ...env, PF_STATION_STATE: state });
  assert.deepEqual([failed.code, failed.last], [1, 'aihub-restore-required']);
});

// 附录 C1: a store the target's pf accepts (no schema change since the upgrade) stays as it is; nothing is restored and
// nothing goes to quarantine, though the snapshot is there.
test('settle keeps the store its own pf accepts and restores nothing', async t => {
  const state = await directory(t);
  const c = join(state, 'components');
  await writeRelease(join(c, 'releases', current.id));
  const hub = join(state, 'aihub');
  const name = '20261202T000000Z-0.3.0-dev.2-to-0.3.0-dev.3';
  await mkdir(join(hub, 'data'), { recursive: true });
  await mkdir(join(hub, 'snapshots', name), { recursive: true });
  await writeFile(join(hub, 'state.json'), JSON.stringify({ enabled: true }));
  await writeFile(join(hub, 'data/aihub.db'), 'store\nwritten under dev.3\n');
  await writeFile(join(hub, 'data/schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
  await writeFile(join(hub, 'snapshots', name, 'aihub.db'), 'store\n');
  await writeFile(join(hub, 'snapshots', name, 'schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
  await writeFile(join(hub, 'snapshots', name, 'manifest.json'), '{}');
  const from = { version: '0.3.0-dev.3', id: randomUUID() };
  const id = randomUUID();
  await writeFile(join(c, 'transition.json'), JSON.stringify({ schema: 1, id, kind: 'revert', from, to: current, phase: 'trial', reason: null,
    createdAt: 'x', updatedAt: 'x', trialStartedAt: 'x', payload: {} }));
  const settled = await entry('settle.mjs', [], { ...bootEnv(state, 'settle', { PF_BOOT_TRANSITION: id }), FIXTURE_LOG: join(state, 'log.jsonl') });
  assert.deepEqual([settled.code, settled.stdout, settled.last], [0, '', 'launcher settled']);
  assert.equal(await readFile(join(hub, 'data/aihub.db'), 'utf8'), 'store\nwritten under dev.3\n');
  assert.deepEqual(await readdir(hub), ['aihub.log', 'data', 'snapshots', 'state.json']);
  // Under stage 1's umask 022 its log stays private (explicit mode).
  assert.equal((await stat(join(hub, 'aihub.log'))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(hub, 'snapshots')), [name]);
  assert.deepEqual((await readFile(join(state, 'log.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).migrate), ['check']);
});

test('supervise.mjs runs only under stage 0', async t => {
  const state = await directory(t);
  const answer = spawnSync(process.execPath, [join(launcherDir, 'supervise.mjs')], { encoding: 'utf8',
    env: { PATH: process.env.PATH, PF_STATION_STATE: state } });
  assert.deepEqual([answer.status, answer.stderr.trim().split('\n').at(-1)], [2, 'stage0-required']);
  assert.deepEqual(await readdir(state), []);
});
