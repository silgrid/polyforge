// `pf ops exclusive -- <command>`: the command starts once the station's answer comes, its exit is the caller's, and
// the connection that holds the gate ends with it, however it ends. `pf ops status` prints who holds and who waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeStation, runPf } from '../helpers.ts';

const T = { timeout: 60_000 };

async function eventually(what: string, holds: () => boolean) {
  for (const stop = Date.now() + 20_000; Date.now() < stop;) {
    if (holds()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(what);
}

/** A station whose held answers go out on `grant`; `open` counts the callers still connected. */
async function holdingStation(t: { after(fn: () => void): void }, granted = false) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-exclusive-')), socket = join(dir, 's.sock');
  const state = { dir, socket, open: 0, bodies: [] as string[], auth: [] as (string | undefined)[], grant() { granted = true; for (const send of waiting.splice(0)) send(); } };
  const waiting: (() => void)[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      state.bodies.push(`${req.method} ${req.url} ${body}`);
      state.auth.push(req.headers.authorization);
      state.open++;
      req.socket.once('close', () => { state.open--; });
      const send = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"granted":true}\n'); };
      if (granted) send(); else waiting.push(send);
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  return state;
}

/** pf in a process of its own, to be signalled. */
function pf(station: { socket: string; dir: string }, command: string[]) {
  const child = spawn(process.execPath, ['--conditions=source', fileURLToPath(new URL('../verbs-workflows/pf-child.ts', import.meta.url)),
    'ops', 'exclusive', '--', ...command], { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: station.dir, XDG_CONFIG_HOME: station.dir, PF_DAEMON_SOCKET: station.socket } });
  return { child, exit: new Promise<[number | null, string | null]>(resolve => child.once('close', (code, signal) => resolve([code, signal]))) };
}

test('the command starts only once the gate is granted, its exit comes back and the gate is given back', T, async t => {
  const st = await holdingStation(t);
  const mark = join(st.dir, 'ran');
  const running = runPf(['ops', 'exclusive', '--', process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "x"); process.exit(7)', mark], { PF_DAEMON_SOCKET: st.socket });
  await eventually('no request', () => st.open === 1);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(existsSync(mark), false, 'started before its turn');
  st.grant();
  assert.equal((await running).code, 7);
  assert.equal(readFileSync(mark, 'utf8'), 'x');
  await eventually('the gate is still held', () => st.open === 0);
  assert.equal(st.bodies.length, 1);
  assert.match(st.bodies[0]!, /^POST \/ops\/exclusive \{"command":".* -e .*\/ran"\}$/);
  assert.equal((await runPf(['ops', 'exclusive', '--', '/nonexistent/program'], { PF_DAEMON_SOCKET: st.socket })).code, 127);
  assert.equal((await runPf(['ops', 'exclusive', '--', process.execPath, '-e', ''], { PF_DAEMON_SOCKET: st.socket })).code, 0);
  await eventually('the gate is still held', () => st.open === 0);
});

test('an open answer that is no grant runs nothing', T, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-exclusive-')), sock = join(dir, 's.sock'), mark = join(dir, 'ran');
  const server = createServer((_req, res) => { res.writeHead(503); res.write('{"code":"DAEMON-503","detail":"not now"}'); });
  await new Promise<void>(resolve => server.listen(sock, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  const r = await runPf(['ops', 'exclusive', '--', 'touch', mark], { PF_DAEMON_SOCKET: sock });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /DAEMON-503: not now/);
  assert.equal(existsSync(mark), false);
});

test('a refused caller runs nothing', T, async t => {
  const st = await fakeStation(() => ({ status: 403, body: '{"code":"DAEMON-403","detail":"not for a step"}' }));
  t.after(() => st.close());
  const mark = st.socket + '.ran';
  const r = await runPf(['ops', 'exclusive', '--', 'touch', mark], { PF_DAEMON_SOCKET: st.socket, PF_WI_ID: 'w', PF_DAEMON_ID: 'm', PF_STEP_TOKEN: 'step-test' });
  assert.deepEqual([r.code, r.stderr], [1, 'pf: DAEMON-403: not for a step\n']);
  assert.equal(st.seen[0]!.headers.authorization, 'Bearer step-test');
  assert.equal(existsSync(mark), false);
  for (const args of [[], ['--'], ['touch', mark]]) {
    assert.match((await runPf(['ops', 'exclusive', ...args], { PF_DAEMON_SOCKET: st.socket })).stderr, /expected -- <command>/);
  }
  assert.equal(st.seen.length, 1);
});

test('an interrupted command gives the gate back once it has ended, a killed pf at once', T, async t => {
  const st = await holdingStation(t, true);
  const ready = join(st.dir, 'ready'), cleaned = join(st.dir, 'cleaned');
  const slow = ['bash', '-c', `trap 'sleep 0.3; touch "$1"; exit 5' TERM; touch "$0"; while :; do sleep 0.05; done`, ready, cleaned];
  const stopped = pf(st, slow);
  await eventually('the command did not start', () => existsSync(ready));
  stopped.child.kill('SIGTERM');
  assert.deepEqual(await stopped.exit, [5, null]);
  assert.equal(existsSync(cleaned), true, 'pf left before the command had ended');
  await eventually('the gate is still held', () => st.open === 0);
  const killed = pf(st, ['bash', '-c', 'sleep 2']);
  await eventually('no request', () => st.open === 1);
  killed.child.kill('SIGKILL');
  await eventually('the gate is still held', () => st.open === 0);
});

test('ops status is the host\'s own and lists the commands that hold the gate and those that wait', T, async t => {
  const since = new Date(Date.now() - 65_000).toISOString();
  const body = JSON.stringify({ machine_id: 'm', jobs: [], test_gate: {
    held: [{ who: 'pf ops exclusive', command: 'bash tools/gate/run.sh', exclusive: true, since }],
    waiting: [{ who: 'p#1 build', command: 'npm test', exclusive: false, since, wi: 'wi_1' }] } });
  let answer = body;
  const st = await fakeStation(() => ({ body: answer }));
  t.after(() => st.close());
  const env = { PF_DAEMON_SOCKET: st.socket, PF_PROFILE: 'blue' };
  const human = await runPf(['ops', 'status'], env);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /^running +exclusive +pf ops exclusive +01:0\d +bash tools\/gate\/run\.sh$/m);
  assert.match(human.stdout, /^waiting +shared +p#1 build +01:0\d +npm test$/m);
  assert.deepEqual(await runPf(['--json', 'ops', 'status'], env), { code: 0, stdout: body + '\n', stderr: '' });
  answer = '{"machine_id":"m","jobs":[]}';
  assert.doesNotMatch((await runPf(['ops', 'status'], env)).stdout, /TESTS/);
  assert.deepEqual(st.seen.map(r => [r.path, r.headers['x-pf-profile']]), Array(3).fill(['/status', undefined]));
});
