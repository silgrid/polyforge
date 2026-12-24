// `pf ops exclusive` against a running station: the gate is held for as long as the caller's connection, whatever
// ends it, only the owner reaches it, and status and the tickets' cards say who holds it and who waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Identity } from '@polyforge/contract/host';
import { configFile } from '@polyforge/settings';
import { createEngine } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { headless } from '../../src/headless.ts';

const T = { timeout: 60_000 };
const user: Identity = { kind: 'user', profile: '' };
const agent = (kind: 'step' | 'task' | 'butler'): Identity =>
  ({ kind, claims: { cell: 'default', project: 'p', wi: 'wi_1', step: 'build', round: 1, spawnN: 1, kind } });

async function station(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-exclusive-'));
  const home = join(dir, 'home'), config = join(dir, 'config.toml'), ws = join(dir, 'ws'), socket = join(dir, 'd.sock');
  await mkdir(home);
  await mkdir(ws);
  const file = configFile(config);
  await file.update({ hub: 'default' }, { server: 'http://127.0.0.1:9', api_key: 'k' }, file.read({ hub: 'default' }));
  await file.update({ workspace: ws }, { name: 'ws', project: { p: { hub: 'default' } } }, file.read({ workspace: ws }));
  const launch = parseEngineArgs(['--socket', socket, '--data-dir', join(dir, 'data'), '--config', config, '--machine-id', 'm',
    '--workflows-dir', join(dir, 'workflows'), '--pi-bin', '/nonexistent/pi', '--claude-bin', '/nonexistent/claude',
    '--heartbeat-every', '0', '--git-remote-base', join(dir, 'remote')]);
  const opts = { env: { HOME: home, PATH: process.env.PATH ?? '' }, home, cwd: dir, log: () => {} };
  const services = headless(launch, opts);
  const engine = await createEngine(launch, opts, services);
  await engine.start();
  t.after(async () => { await engine.shutdown('test'); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const { gate } = services.slots;
  const counts = () => { const { held, waiting } = gate.snapshot(); return [held.length, waiting.length]; };
  return { engine, services, gate, socket, dir,
    async until(want: number[]) {
      for (const stop = Date.now() + 20_000; Date.now() < stop && String(counts()) !== String(want);) await new Promise(r => setTimeout(r, 10));
      assert.deepEqual(counts(), want, 'held, waiting');
    },
    async status() {
      const res = await engine.router.dispatch({ method: 'GET', path: '/status' }, user);
      return JSON.parse(Buffer.from(res.body).toString());
    } };
}

/** A process that asks for the gate and keeps its connection. */
function caller(socket: string, command: string) {
  const body = JSON.stringify({ command });
  return spawn(process.execPath, ['-e', 'const c = require("node:net").connect(process.argv[1]); c.write(process.argv[2]); c.resume(); setInterval(() => {}, 1000)',
    socket, `POST /ops/exclusive HTTP/1.1\r\nHost: daemon\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`], { stdio: 'ignore' });
}

test('a killed caller gives the gate back, granted or still waiting, and status names each', T, async t => {
  const { gate, socket, until, status } = await station(t);
  assert.equal((await status()).test_gate, undefined);
  const first = caller(socket, 'bash tools/gate/run.sh');
  await until([1, 0]);
  const second = caller(socket, 'second');
  await until([1, 1]);
  const shared = gate.acquire('step', { who: 'p#1 build', command: 'npm test', exclusive: false, wi: 'wi_1' });
  await until([1, 2]);
  const listed = (await status()).test_gate;
  assert.deepEqual(listed.held.map((r: any) => [r.who, r.command, r.exclusive]), [['pf ops exclusive', 'bash tools/gate/run.sh', true]]);
  assert.deepEqual(listed.waiting.map((r: any) => [r.who, r.command, r.exclusive, r.wi]),
    [['pf ops exclusive', 'second', true, undefined], ['p#1 build', 'npm test', false, 'wi_1']]);
  second.kill('SIGKILL');
  await until([1, 1]);
  first.kill('SIGKILL');
  await shared;
  await until([1, 0]);
  gate.release('step');
  await until([0, 0]);
});

test('the gate is the owner\'s alone, and a call without a command is refused', T, async t => {
  const { engine, until } = await station(t);
  const call = (id: Identity, body: string) => engine.router.dispatch({ method: 'POST', path: '/ops/exclusive', body: Buffer.from(body) }, id);
  for (const kind of ['step', 'task', 'butler'] as const) assert.equal((await call(agent(kind), '{"command":"x"}')).status, 403, kind);
  for (const body of ['', '{}', '[', '{"command":1}']) assert.equal((await call(user, body)).status, 400, body);
  await until([0, 0]);
});

test('a station that shuts down ends the holding connection and the waiting ones', T, async t => {
  const { engine, socket, until } = await station(t);
  for (const command of ['first', 'second']) {
    const child = caller(socket, command);
    t.after(async () => { child.kill('SIGKILL'); });
  }
  await until([1, 1]);
  await engine.shutdown('restart');
  await until([0, 0]);
});

test('a ticket whose test command waits for the gate says so on its card', T, async t => {
  const { services, gate } = await station(t);
  const c = services.hub('default');
  for (const wi of ['wi_1', 'wi_2']) {
    const run = await c.guard.open(wi, { project: 'p', slug: wi, header: { lane: 'demo', steps: [{ id: 'build', run: 'session' }] } }, {});
    await c.guard.apply(wi, { kind: 'step.started', step: 'build', session: `sess_${wi}` }, run);
  }
  await mkdir(join(c.root, '.claims'), { recursive: true });
  await writeFile(join(c.root, '.claims', 'wi_1'), JSON.stringify({ session: 'sess_wi_1' }));
  const gated = async () => (await c.cardFacts!()).runs.map(run => [run.wi, run.gated]);
  await gate.acquire('gate', { who: 'pf ops exclusive', command: 'gate', exclusive: true });
  const waiting = gate.acquire('step', { who: 'wi_1 build', command: 'npm test', exclusive: false, wi: 'wi_1' });
  assert.deepEqual(await gated(), [['wi_1', true], ['wi_2', undefined]]);
  gate.release('gate');
  await waiting;
  assert.deepEqual(await gated(), [['wi_1', undefined], ['wi_2', undefined]]);
  gate.release('step');
});
