import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveCardStatus } from '@polyforge/contract';
import type { Identity } from '@polyforge/contract/host';
import { configFile } from '@polyforge/settings';
import { createEngine } from '../../src/engine/host.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { headless } from './headless.ts';
import { recordingHub } from '../../../../test/ts/hub.mts';

const T = { timeout: 60_000 };
const user: Identity = { kind: 'user', profile: '' };
const agent = (kind: 'step' | 'task' | 'butler'): Identity =>
  ({ kind, claims: { cell: 'default', project: 'p', wi: 'wi_1', step: 'build', round: 1, spawnN: 1, kind } });

async function station(t: { after(fn: () => Promise<void>): void }, server = 'http://127.0.0.1:9') {
  const dir = await mkdtemp(join(tmpdir(), 'pf-exclusive-'));
  const home = join(dir, 'home'), config = join(dir, 'config.toml'), ws = join(dir, 'ws'), socket = join(dir, 'd.sock');
  await mkdir(home);
  await mkdir(ws);
  const file = configFile(config);
  await file.update({ hub: 'default' }, { server, api_key: 'k' }, file.read({ hub: 'default' }));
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

function caller(t: { after(fn: () => unknown): void }, socket: string, command: string) {
  const body = JSON.stringify({ command });
  const child = spawn(process.execPath, ['-e', 'const c = require("node:net").connect(process.argv[1]); c.write(process.argv[2]); c.resume(); setInterval(() => {}, 1000)',
    socket, `POST /ops/exclusive HTTP/1.1\r\nHost: daemon\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  return child;
}

test('a killed caller gives the gate back, granted or still waiting, and status names each', T, async t => {
  const { gate, socket, until, status } = await station(t);
  assert.equal((await status()).test_gate, undefined);
  const first = caller(t, socket, 'bash tools/gate/run.sh');
  await until([1, 0]);
  const second = caller(t, socket, 'second');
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
  for (const command of ['first', 'second']) caller(t, socket, command);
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
  await writeFile(join(c.root, '.claims', 'wi_2'), JSON.stringify({ session: 'sess_wi_2' }));
  const cards = async () => (await c.cardFacts!()).runs
    .map(run => [run.wi, run.gated, deriveCardStatus({ run: { ...run, butler: undefined } })?.reason]);
  await gate.acquire('gate', { who: 'pf ops exclusive', command: 'gate', exclusive: true });
  const w1 = gate.acquire('step_1', { who: 'wi_1 build', command: 'npm test', exclusive: false, wi: 'wi_1' });
  const opsReason = '排队等机器：pf ops exclusive 正独占';
  assert.deepEqual(await cards(), [['wi_1', opsReason, opsReason], ['wi_2', undefined, undefined]]);
  gate.release('gate');
  await w1;
  gate.release('step_1');

  await gate.acquire('holder_973', { who: 'polyforge#973 verify', command: 'verify', exclusive: true, wi: 'wi_973' });
  const s2w1 = gate.acquire('step_1', { who: 'wi_1 build', command: 'npm test', exclusive: false, wi: 'wi_1' }).catch(() => {});
  const s2w2 = gate.acquire('step_2', { who: 'wi_2 build', command: 'npm test', exclusive: true, wi: 'wi_2' }).catch(() => {});
  const heldTicket = '排队等机器：polyforge#973 的检查正独占';
  assert.deepEqual(await cards(), [['wi_1', heldTicket, heldTicket], ['wi_2', heldTicket, heldTicket]]);
  gate.release('step_2');
  gate.release('step_1');
  await Promise.all([s2w1, s2w2]);
  gate.release('holder_973');

  await gate.acquire('shared_other', { who: 'other build', command: 'npm test', exclusive: false, wi: 'wi_other' });
  const ahead973 = gate.acquire('wait_973', {
    who: 'polyforge#973 verify', command: 'verify', exclusive: true, wi: 'wi_973',
  }).catch(() => {});
  const s3w1 = gate.acquire('step_1', { who: 'wi_1 build', command: 'npm test', exclusive: false, wi: 'wi_1' }).catch(() => {});
  const s3w2 = gate.acquire('step_2', { who: 'wi_2 build', command: 'npm test', exclusive: true, wi: 'wi_2' }).catch(() => {});
  const waitingTicket = '排队等机器：polyforge#973 的检查也在排队等独占';
  assert.deepEqual(await cards(), [['wi_1', waitingTicket, waitingTicket], ['wi_2', waitingTicket, waitingTicket]]);
  gate.release('step_2');
  gate.release('step_1');
  gate.release('wait_973');
  await Promise.all([ahead973, s3w1, s3w2]);

  const headExcl = gate.acquire('step_1', { who: 'wi_1 build', command: 'npm test', exclusive: true, wi: 'wi_1' });
  assert.deepEqual(await cards(), [['wi_1', undefined, undefined], ['wi_2', undefined, undefined]]);
  gate.release('shared_other');
  await headExcl;
  assert.deepEqual(await cards(), [['wi_1', undefined, undefined], ['wi_2', undefined, undefined]]);
  gate.release('step_1');
  assert.deepEqual(await cards(), [['wi_1', undefined, undefined], ['wi_2', undefined, undefined]]);
});

async function queueing(t: Parameters<typeof station>[0] & Parameters<typeof recordingHub>[0]) {
  const lock = { taken: true }, asked = new Set<string>(), withdrawn: string[] = [];
  const hub = await recordingHub(t, ({ uri, body }) => {
    const verb = uri.split('/leases/landing/')[1];
    if (!verb) return { status: 200, body: JSON.stringify(uri.includes('/leases/requests/') ? { key: 'r/main' } : {}) };
    const { request_id } = JSON.parse(body.toString());
    if (verb === 'acquire') asked.add(request_id);
    if (verb === 'release') withdrawn.push(request_id);
    return { status: 200, body: JSON.stringify({ kind: 'landing', key: 'r/main', request_id,
      ...(verb === 'acquire' && lock.taken ? { status: 'queued' } : { status: 'granted', token: 'grant' }) }) };
  });
  const { services, dir } = await station(t, hub.url);
  const remote = join(dir, 'origin'), repo = join(dir, 'clone');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(dir, 'init', '-q', '-b', 'main', remote);
  git(remote, 'commit', '-q', '--allow-empty', '-m', 'first');
  git(dir, 'clone', '-q', remote, repo);
  git(repo, 'checkout', '-q', '-b', 'task');
  const { guard, tools } = services.hub('default');
  const open = (wi: string) => guard.open(wi, { project: 'p', slug: wi, header: { lane: 'demo', steps: [{ id: 'align', run: 'tool:sync' }] },
    repos: [{ name: 'r', dir: repo, branch: 'task', target: 'main', base: git(repo, 'rev-parse', 'HEAD') }] }, {});
  const sync = (wi: string) => tools.call({ kind: 'butler' }, '/run/sync', { wi });
  return { guard, tools, lock, asked, withdrawn, open, sync };
}
const waits = { status: 'waiting', repos: [] };

test('a sync that queues for the landing lock answers at once and the next one after the grant syncs', T, async t => {
  const { guard, lock, asked, open, sync } = await queueing(t);
  await open('wi_1');
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await sync('wi_1'), waits);
    assert.deepEqual([guard.get('wi_1').tool, guard.get('wi_1').awaiting], [undefined, 'butler']);
  }
  assert.equal(asked.size, 1);
  lock.taken = false;
  for (const stop = Date.now() + 20_000; guard.landing.queues('wi_1'); await new Promise(resolve => setTimeout(resolve, 20))) assert.ok(Date.now() < stop, 'the grant did not come');
  assert.equal((await sync('wi_1')).status, 'ff');
  assert.equal(asked.size, 1);
});

test('the owner pauses and cancels a ticket that queues for the landing lock', T, async t => {
  const { guard, tools, asked, withdrawn, open, sync } = await queueing(t);
  for (const wi of ['wi_1', 'wi_2']) {
    await open(wi);
    assert.deepEqual(await sync(wi), waits);
  }
  assert.equal((await tools.pause('wi_1')).status, 'needs_owner');
  assert.deepEqual([withdrawn, guard.landing.queues('wi_1'), guard.landing.queues('wi_2')], [[...asked].slice(0, 1), false, true]);
  assert.equal((await tools.cancel('wi_2')).status, 'fail');
  assert.deepEqual([withdrawn, guard.landing.queues('wi_2')], [[...asked], false]);
});
