import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { harnessFacts, type Catalog, type HarnessFacts } from '@polyforge/contract';
import { Guard } from '@polyforge/execution';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import { TokenRegistry } from '@polyforge/identity';
import { PfError } from '@polyforge/kernel';
import { readConfig, saveHandoverSettings } from '@polyforge/settings/host';
import { createPiAdapter, type Adapter } from '@polyforge/session/host';
import { workflow } from '@polyforge/workflow/host';
import { projectDrivers, ticketStarts } from '@polyforge/execution';
import { stationServices } from '../../src/services.ts';
import { createStation } from '../../src/station.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';

const manuals = ['通用手册', '票管家手册', '票管家专属手册'];
const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };

async function setup(t: TestContext, models: string[], ready = false, butler: { auto_run: boolean; ticket?: { models: string[] } } = { auto_run: true },
  extra?: { facts?: Readonly<Record<string, HarnessFacts>>; claudeAvailable?: boolean; viaCreateStation?: boolean;
    beforeSettle?: (text: string, count: number) => Promise<void> | void; failStart?: () => boolean; echoUser?: boolean;
    beforeSettings?: () => Promise<void> | void;
    piAvailable?: boolean; antigravityAvailable?: boolean;
    antigravityCatalog?: Catalog | null | (() => Promise<Catalog | null>); codexCatalog?: Catalog;
    reply?: (text: string) => string | undefined; failWrite?: (text: string, count: number) => boolean;
    handbook?: () => { text: string } | undefined; usedTokens?: number;
    ticket?: false;
    ownerBox?: string; queue?: () => unknown[]; submitted?: string[] }) {
  const root = mkdtempSync(join(tmpdir(), 'projects-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  mkdirSync(join(root, '_butler'));
  writeFileSync(join(root, '_butler', 'common.md'), '通用手册');
  writeFileSync(join(root, '_butler', 'ticket.md'), '票管家手册');
  const ownerBox = join(root, 'mailbox', encodeURIComponent('user:owner@localhost') + '.jsonl');
  if (extra?.ownerBox) {
    mkdirSync(join(root, 'mailbox'));
    copyFileSync(extra.ownerBox, ownerBox);
  }
  const prompts: string[] = [], children: ChildProcess[] = [], turns: string[] = [];
  const mapping = { cwd, broken: false, record: 'first', disabled: false };
  const bin = join(root, 'catalog.cjs');
  writeFileSync(bin, `#!/usr/bin/env node
require('node:fs').appendFileSync('probes', process.cwd() + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { type: command, id } = JSON.parse(line);
  const data = command === 'get_available_models' ? { models: [{ provider: 'local', id: 'small' }, { provider: 'local', id: 'other' }] } : {};
  console.log(JSON.stringify({ type: 'response', command, id, success: true, data }));
});`, { mode: 0o700 });
  const old = process.env.PF_STATION_PI;
  process.env.PF_STATION_PI = bin;
  t.after(() => { if (old === undefined) delete process.env.PF_STATION_PI; else process.env.PF_STATION_PI = old; });
  const pi: Adapter = {
    async available() { return extra?.piAvailable !== false; },
    catalog: createPiAdapter(() => bin).catalog,
    async start(input) {
      if (extra?.failStart?.()) throw new Error('fixture start failure');
      const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: input.cwd, env: {} });
      children.push(child);
      child.on('exit', () => input.onExit());
      await once(child, 'spawn');
      return {
        async prompt(text) {
          prompts.push(text);
          turns.push(input.cwd);
          if (extra?.failWrite?.(text, prompts.length)) throw new Error('write failed');
          input.onEvent({ type: 'agent_start' });
          if (extra?.echoUser) input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          await extra?.beforeSettle?.(text, prompts.length);
          const reply = extra?.reply?.(text);
          if (reply !== undefined) input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: reply }] } });
          if (prompts.length === 1) input.onEvent({ type: 'context_usage', usedTokens: extra?.usedTokens ?? 900, contextWindow: 1000 });
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() {}, async close() {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = once(child, 'exit');
          child.kill();
          await exited;
        },
      };
    },
  };
  const logs: string[] = [];
  const antigravityCatalog = extra?.antigravityCatalog;
  const adapters = { pi, claude: { ...pi, available: async () => extra?.claudeAvailable === true },
    antigravity: { ...pi, available: async () => extra?.antigravityAvailable === true,
      ...(antigravityCatalog !== undefined ? { catalog: async (): Promise<Catalog | null> =>
        typeof antigravityCatalog === 'function' ? await antigravityCatalog() : antigravityCatalog } : {}) },
    ...(extra?.codexCatalog && { codex: { ...pi, catalog: async () => extra.codexCatalog! } }) };
  let served: ReturnType<typeof createStation> | undefined;
  const station = extra?.viaCreateStation
    ? (served = createStation({ config: readConfig({
      PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'https://host.test', PF_STATION_STATE: join(root, 'station-state'),
      PF_STATION_WORKSPACE: cwd, PF_STATION_PF: join(root, 'absent-pf'),
    }), adapters }), served.services)
    : stationServices({ state: root, workspace: cwd, adapters,
      ...(extra?.facts ? { facts: extra.facts } : {}) }, undefined, line => logs.push(line));
  const guard = new Guard({ root, hub: 'local', bus: station.bus, slots: station.slots, stepTimeoutMs: 60_000,
    async stop() {}, pendingwrites: { async enqueue() {} } });
  const { open } = guard;
  t.mock.method(guard, 'open', (wi: string, ...rest: never[]) => {
    mkdirSync(join(root, wi, 'lane'), { recursive: true });
    writeFileSync(join(root, wi, 'lane', 'LANE.md'), '---\nlane: lane\n---\n车道正文');
    return (open as (wi: string, ...rest: never[]) => unknown).call(guard, wi, ...rest);
  });
  const c = { profile: 'local', live: { getDefaultModels: () => [...models] },
    cfg: { machineID: 'here', socketPath: join(root, 's') },
    hub: { searchMemories: async () => Buffer.from(JSON.stringify({ items: extra?.handbook && !extra.handbook() ? [] : [{ id: 'mem_b' }] })),
      getMemoryContent: async () => Buffer.from(extra?.handbook?.()?.text ?? '票管家专属手册'),
      readyItems: async () => extra?.queue ? extra.queue() : ready ? [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
      claim: { heldBy: '', capabilities: [] } }] : [] },
    capabilities: { facts: () => ({ declared: new Set(), have: null }) }, executionDisabled: () => false,
    plan: () => ({ projects: () => ['demo'], workspaceFor: () => mapping.cwd }) } as unknown as HubEngine;
  const settings = async () => {
    if (extra?.beforeSettings) await extra.beforeSettings();
    if (mapping.broken) throw new PfError('DAEMON-414', 'broken workspace');
    if (mapping.disabled) throw new PfError('DAEMON-412', 'unmapped');
    return { memory_policy: { record: [mapping.record] }, butler: structuredClone(butler) };
  };
  const tokens = new TokenRegistry();
  const opened: string[] = [];
  const starts = ticketStarts({ root, log: line => logs.push(line), waitingForSlot: () => false, stopping: () => false, admission() {}, changed() {}, gone() {},
    claims: { sessionID: () => undefined, projectOf: () => undefined, pending: () => [] },
    open: async wi => { opened.push(wi); await guard.open(wi, lane, {}); }, opened: wi => guard.list().some(run => run.wi === wi), ticket: async () => ({ status: 'ready' }) });
  for (const wi of extra?.submitted ?? []) starts.submit(wi, { project: 'demo', slug: '', at: new Date().toISOString() });
  const parked: string[] = [];
  const projects = projectDrivers(c, station, guard, tokens, root,
    workflow({ factory: root, custom: join(root, 'custom-workflows') }).handbook, settings,
    { repos: async () => [], starts, taking: () => false, park: async (run, why) => { parked.push(`${run.wi} ${why}`); } });
  guard.onChange(event => projects.syncTicket(event));
  station.hubs.set('local', { root, guard, projects, claims: { sessionID: () => undefined }, machine: 'here', projectOf: () => 'demo' } as never);
  t.after(async () => {
    await projects.stop();
    await guard.close();
    if (served) await served.close();
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    rmSync(root, { force: true, recursive: true });
  });
  if (extra?.ticket !== false) {
    await guard.open('wi_t', lane, {});
    await guard.apply('wi_t', { kind: 'step.started', step: 'work', session: 'step-session' });
  }
  await projects.reconcile();
  const row = projects.rowFor('demo', 'wi_t')!;
  await row?.attach().catch(() => {});
  const wake = () => station.bus.publish('run/local/wi_t', 'step.stalled', { wi: 'wi_t', step: 'work' });
  return { row, program: projects.rows.get('demo')!, starts, opened, parked, wake, projects, station, guard, children, prompts, cwd, root, client: c.hub, logs, mapping, settings, turns, tokens, ownerBox };
}

for (const repair of [true, false]) {
  test(repair ? 'a submission made while a remapped workspace is broken starts once it is repaired' :
    'a submission follows its project to a remapped workspace', async t => {
    const { mapping, projects, settings, starts, opened, cwd, client } = await setup(t, [], false, { auto_run: false }, { ticket: false });
    const next = join(cwd, 'next');
    mkdirSync(next);
    t.mock.method(client, 'readyItems', async () => [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
      claim: { heldBy: '', capabilities: [] } }]);
    mapping.cwd = next;
    if (repair) {
      mapping.broken = true;
      await projects.reconcile();
      assert.equal(projects.rows.get('demo'), undefined);
    }
    starts.submit('ticket', { project: 'demo', slug: 'demo#1', at: new Date().toISOString() });
    if (repair) {
      mapping.broken = false;
      await projects.ensure('demo', mapping.cwd, await settings());
    } else await projects.reconcile();
    assert.equal(projects.rows.get('demo')!.pair.workspace, next);
    assert.deepEqual(opened, ['ticket']);
    await projects.reconcile();
    assert.deepEqual(opened, ['ticket']);
  });
}

const filledOwnerBox = join(import.meta.dirname, '../../../../packages/messaging/test/testdata/owner-box.jsonl');

const reminders = async ({ station }: { station: ReturnType<typeof stationServices> }) =>
  (await station.mailbox.local({ kind: 'user' }).inbox()).filter(m => m.id.startsWith('ready-wait:'));
const held = (n: number) => ({ item: { id: `wi_${n}`, slug: `demo#${n}`, project: 'demo', bundle_name: 'lane', priority: 'normal' },
  claim: { heldBy: 'held', capabilities: [] } });

test('the reminders of tickets still asked for stay, the others and those of a project this host lost go', async t => {
  const start = (extra: object = {}) => setup(t, [], false, { auto_run: false },
    { ticket: false, ownerBox: filledOwnerBox, queue: () => [1, 2, 9].map(held), submitted: ['wi_1', 'wi_9'], ...extra });
  const left = async (x: Awaited<ReturnType<typeof start>>) => (await reminders(x)).map(m => m.id.replace(/:2026.*T/, ' '));
  const x = await start();
  assert.deepEqual(await left(x), ['local:wi_1 08:00:00.000Z', 'local:wi_9 08:10:00.000Z', 'other:wi_30 08:12:00.000Z'].map(id => `ready-wait:${id}`));
  assert.deepEqual((await x.station.mailbox.local({ kind: 'user' }).inbox()).slice(-2).map(m => m.id), ['letter-1', 'failure:sent-1']);
  const unread = await start({ beforeSettings() { throw new PfError('DAEMON-414', 'offline'); } });
  assert.equal((await left(unread)).length, 10, 'settings nobody could read take back only what no project here answers for');
});

test('a reminder names the ticket and the reason apart, is not sent again after a restart, and goes once the ticket runs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 24) });
  const options = { ticket: false as const, queue: () => [held(7)], submitted: ['wi_7'] };
  const first = await setup(t, [], false, { auto_run: false }, options);
  t.mock.timers.tick(31 * 60_000);
  await first.program.driver.refresh();
  const [notice, ...more] = await reminders(first);
  assert.equal(more.length, 0);
  assert.deepEqual([notice!.ref, notice!.slug, notice!.reason, notice!.read], [{ wi: 'wi_7' }, 'demo#7', 'held', false]);
  assert.equal(notice!.text, `demo#7 就绪超过 30 分钟还没开跑：${notice!.reason}`);
  const second = await setup(t, [], false, { auto_run: false }, { ...options, ownerBox: first.ownerBox });
  t.mock.timers.tick(31 * 60_000);
  await second.program.driver.refresh();
  assert.deepEqual(await reminders(second), [notice]);
  await second.guard.open('wi_7', lane, {});
  await second.program.driver.refresh();
  assert.deepEqual(await reminders(second), []);
});

test('a ticket whose row goes while the words left for it are handed over starts no butler', async t => {
  const { projects, station, guard } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false });
  const handed = Promise.withResolvers<void>();
  t.mock.method(station.mailbox, 'handOver', () => handed.promise);
  const subscribe = t.mock.method(station.bus, 'subscribe');
  await guard.open('wi_gone', lane, {});
  assert.ok(projects.rowFor('demo', 'wi_gone'));
  await projects.stop();
  handed.resolve();
  await setImmediate();
  assert.deepEqual(subscribe.mock.calls.map(call => call.arguments[0]), []);
});

for (const code of ['AUTH-401', 'AUTH-403', 'PROJECT-404']) {
  test(`ready discovery reports ${code} once and goes on when access comes back, without stopping a ticket butler or losing a submission`, async t => {
    const { row, program, starts, opened, projects, station, client, logs, children } = await setup(t, ['pi:local/small'], false, { auto_run: true });
    starts.submit('kept', { project: 'demo', slug: 'demo#9', at: '2026-01-01T00:00:00Z' });
    const before = row.view();
    assert.equal(projects.autoStart(), true);
    const events: unknown[] = [];
    t.after(station.bus.subscribe(['hub/local'], { epoch: station.bus.epoch, seq: 0 }, event => {
      if ('kind' in event) events.push([event.kind, event.data]);
    }));
    let denied = true;
    const free = { item: { id: 'free', project: 'demo', bundle_name: 'lane', priority: 'normal' }, claim: { heldBy: '', capabilities: [] } };
    const kept = { item: { ...free.item, id: 'kept' }, claim: { heldBy: 'held', capabilities: [] } };
    const read = t.mock.method(client, 'readyItems', async () => {
      if (denied) throw new AihubError(code, 'denied');
      return [kept, free];
    });
    await program.driver.refresh();
    await projects.reconcile();
    await program.driver.refresh();
    assert.deepEqual(events, [['queue_fetch_denied', { project: 'demo', class: 'authorization' }]]);
    assert.equal(logs.filter(line => line.includes('queue_fetch_denied')).length, 1);
    assert.equal(read.mock.callCount(), 3);
    assert.ok(starts.submission('kept'));
    assert.match(starts.reason('kept')!, /没有权限/);
    assert.match(program.driver.queue().unread!, /没有权限/);
    assert.deepEqual(row.view(), before);
    assert.equal(projects.autoStart(), true);
    assert.equal(children.length, 1);
    denied = false;
    await program.driver.refresh();
    assert.deepEqual(opened, ['free']);
    assert.ok(starts.submission('kept'));
    assert.equal(starts.reason('kept'), 'held');
    assert.equal(program.driver.queue().unread, undefined);
    denied = true;
    await program.driver.refresh();
    await program.driver.refresh();
    assert.equal(events.length, 2);
    assert.equal(logs.filter(line => line.includes('queue_fetch_denied')).length, 2);
  });
}

test('reconcile rereads the row after awaiting settings and keeps a row ensured meanwhile', async t => {
  const hooks: { beforeSettings?: () => Promise<void> | void } = {};
  const { mapping, projects, settings, cwd } = await setup(t, ['pi:local/small'], false, { auto_run: false }, hooks);
  const next = join(cwd, 'next');
  mkdirSync(next);
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  hooks.beforeSettings = async () => { entered.resolve(); await gate.promise; };
  mapping.cwd = next;
  const reconciling = projects.reconcile();
  await entered.promise;
  hooks.beforeSettings = undefined;
  const config = await settings();
  await projects.ensure('demo', next, config);
  const swapped = projects.rows.get('demo')!;
  gate.resolve();
  await reconciling;
  assert.equal(swapped.pair.workspace, next);
  assert.equal(projects.rows.get('demo'), swapped);
});

test('reconcile keeps the row when only workspace settings are broken and its directory is unchanged', async t => {
  const { mapping, projects, program } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  mapping.broken = true;
  await projects.reconcile();
  assert.equal(projects.rows.get('demo'), program);
});

test('a memory policy edit preserves the program and the ticket session; removing the mapping stops both', async t => {
  const { mapping, row, program, projects, children } = await setup(t, ['pi:local/small']);
  const before = row.view();
  mapping.record = 'second';
  await projects.reconcile();
  assert.equal(projects.rows.get('demo'), program);
  assert.equal(projects.rowFor('demo', 'wi_t'), row);
  assert.deepEqual(row.view(), before);
  assert.equal(children.length, 1);
  mapping.disabled = true;
  await projects.reconcile();
  assert.equal(projects.rows.size, 0);
  assert.equal(projects.autoStart(), false);
  await t.waitFor(() => assert.ok(children[0].exitCode !== null || children[0].signalCode !== null), { timeout: 20_000 });
});

test('reloading auto_run changes the projection independently of ready discovery', async t => {
  const butler = { auto_run: false };
  const { projects, program, opened } = await setup(t, ['pi:local/small'], true, butler);
  assert.deepEqual(program.driver.claimable(), ['ticket']);
  assert.deepEqual(opened, []);
  assert.equal(projects.autoStart(), false);
  for (const value of [true, false]) {
    butler.auto_run = value;
    await projects.reconcile();
    assert.equal(projects.autoStart(), value);
    assert.deepEqual(opened, ['ticket']);
  }
});

test('a transient ready fetch failure keeps the prior snapshot and permits the next refresh', async t => {
  const { program, client, logs } = await setup(t, ['pi:local/small'], true, { auto_run: false });
  const read = t.mock.method(client, 'readyItems', async () => []);
  read.mock.mockImplementationOnce(async () => { throw new AihubError('HTTP-503', 'unavailable'); });
  await program.driver.refresh();
  assert.deepEqual(program.driver.claimable(), ['ticket']);
  await program.driver.refresh();
  assert.deepEqual(program.driver.claimable(), []);
  assert.equal(read.mock.callCount(), 2);
  assert.ok(!logs.some(line => line.includes('queue_fetch_denied')));
});

test('a ticket butler skips unavailable candidates and matches provider in the workspace catalog', async t => {
  const { row, children, cwd } = await setup(t, ['claude:opus', 'pi:other/small', 'pi:local/small']);
  assert.equal(row.view().model, 'local/small');
  assert.equal(row.view().state, 'running');
  assert.equal(readFileSync(join(cwd, 'probes'), 'utf8'), `${cwd}\n`);
  assert.equal(children.length, 1);
});

test('no chain keeps the Pi default only when Pi is available, and an unavailable Antigravity candidate does not block later ones', async t => {
  const unavailable = await setup(t, [], false, { auto_run: false }, { piAvailable: false, claudeAvailable: true });
  assert.equal(unavailable.row.view().state, 'no-model');
  assert.equal(unavailable.row.view().sessionId, undefined);
  assert.equal(unavailable.station.sessions.store.sessions.size, 0);
  assert.equal(unavailable.children.length, 0);
  const none = await setup(t, [], false, { auto_run: false }, { piAvailable: true, claudeAvailable: true });
  assert.equal(none.row.view().harness, 'pi');
  assert.equal(none.row.view().state, 'running');
  assert.equal(none.children.length, 1);
  const chain = await setup(t, ['antigravity:gemini-4-neon-low', 'pi:local/small'], false, { auto_run: false },
    { antigravityAvailable: false });
  assert.equal(chain.row.view().harness, 'pi');
  assert.equal(chain.row.view().model, 'local/small');
  assert.equal(chain.row.view().state, 'running');
});

test('a ticket butler skips a delisted Antigravity model, keeps a listed one, and treats an unreadable catalog as unknown', async t => {
  const models = [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }];
  const skipped = await setup(t, ['antigravity:gemini-removed', 'pi:local/small'], false, { auto_run: false },
    { antigravityAvailable: true, antigravityCatalog: { models } });
  assert.equal(skipped.row.view().harness, 'pi');
  assert.equal(skipped.row.view().model, 'local/small');
  assert.equal(skipped.row.view().state, 'running');
  assert.equal(skipped.children.length, 1);
  const listed = await setup(t, ['antigravity:gemini-4-neon-low', 'pi:local/small'], false, { auto_run: false },
    { antigravityAvailable: true, antigravityCatalog: { models } });
  assert.equal(listed.row.view().harness, 'antigravity');
  assert.equal(listed.row.view().model, 'gemini-4-neon-low');
  assert.equal(listed.row.view().state, 'running');
  assert.equal(listed.children.length, 1);
  const temporary = await setup(t, ['antigravity:gemini-4-neon-low', 'pi:local/small'], false, { auto_run: false },
    { antigravityAvailable: true, antigravityCatalog: () => { throw new Error('catalog probe temporarily unavailable'); } });
  assert.equal(temporary.row.view().harness, 'antigravity');
  assert.equal(temporary.row.view().state, 'running');
  assert.equal(temporary.children.length, 1);
});

test('a ticket butler skips a Codex model its catalog does not list and keeps a listed one', async t => {
  const codexCatalog = { models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'] }] };
  const skipped = await setup(t, ['codex:gpt-removed:high', 'pi:local/small'], false, { auto_run: false }, { codexCatalog });
  assert.deepEqual([skipped.row.view().harness, skipped.row.view().model], ['pi', 'local/small']);
  const listed = await setup(t, ['codex:gpt-6.1-sol:high', 'pi:local/small'], false, { auto_run: false }, { codexCatalog });
  assert.deepEqual([listed.row.view().harness, listed.row.view().model, listed.row.view().state], ['codex', 'gpt-6.1-sol', 'running']);
});

test('shutdown waits for the ticket butler process to exit', async t => {
  const { projects, children } = await setup(t, ['pi:local/small']);
  assert.equal(children.length, 1);
  await projects.stop();
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
  assert.equal(projects.rows.size, 0);
});

test('shutdown waits for the butler of a ticket that just ended, up or still coming up', async t => {
  const up = await setup(t, ['pi:local/small']);
  up.projects.syncTicket({ wi: 'wi_t', removed: true });
  assert.equal(up.projects.tickets.size, 0);
  await up.projects.stop();
  assert.ok(up.children[0].exitCode !== null || up.children[0].signalCode !== null);

  const coming = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false });
  const starting = Promise.withResolvers<void>(), start = coming.station.sessions.start;
  t.mock.method(coming.station.sessions, 'start', async (...args: Parameters<typeof start>) => {
    starting.resolve();
    await setTimeout(50);
    return start(...args);
  });
  await coming.guard.open('wi_t', lane, {});
  void coming.projects.rowFor('demo', 'wi_t')!.attach().catch(() => {});
  await starting.promise;
  coming.projects.syncTicket({ wi: 'wi_t', removed: true });
  await coming.projects.stop();
  const settled = [coming.children.length, coming.station.sessions.hosts.size];
  await setTimeout(200);
  assert.deepEqual([coming.children.length, coming.station.sessions.hosts.size], settled, 'nothing starts or ends after the stop');
  assert.equal(settled[1], 0);
});

test('a ticket butler without a runnable candidate reports why and starts no session', async t => {
  const { row, station, children } = await setup(t, ['pi:local/missing', 'claude:opus']);
  assert.equal(row.view().state, 'no-model');
  assert.equal(row.view().reason, '票管家的模型链里没有本机可用的模型');
  assert.equal(row.view().sessionId, undefined);
  assert.equal(station.sessions.store.sessions.size, 0);
  assert.equal(children.length, 0);
});

test('an idle process killed between turns resumes the same generation after backoff; stopping cancels retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { row, projects, children, station } = await setup(t, ['pi:local/small']);
  const before = row.view();
  assert.ok(before.sessionId);
  async function kill(child: ChildProcess) {
    child.kill('SIGKILL');
    assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
    assert.equal(row.view().state, 'restarting');
    assert.equal(station.sessions.hosts.size, 0);
  }
  await kill(children[0]);
  await projects.reconcile();
  t.mock.timers.tick(4999);
  await setImmediate();
  assert.equal(children.length, 1);
  t.mock.timers.tick(1);
  await t.waitFor(() => assert.equal(row.view().state, 'running'), { timeout: 20_000 });
  assert.deepEqual(row.view(), before);
  assert.equal(children.length, 2);
  assert.notEqual(children[1].pid, children[0].pid);
  await kill(children[1]);
  projects.stop();
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(children.length, 2);
});

test('manual restart reopens the current conversation without a handover or model turn', async t => {
  const { row, children, prompts } = await setup(t, ['pi:local/small']);
  const before = row.view();
  await row.restart();
  assert.equal(children.length, 2);
  assert.deepEqual(row.view(), before);
  assert.deepEqual(prompts, []);
});

for (const echoUser of [false, true]) {
  test(`a workflow wake hands the next generation its handbooks and handover on direct input (echo ${echoUser})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { row, station, prompts, wake } = await setup(t, ['pi:local/small'], false, undefined,
      { echoUser, reply: text => text.includes('请写一份交接说明') ? 'SUMMARY_578' : 'OLD_REPLY_578' });
    assert.equal(prompts.length, 0);
    wake();
    t.mock.timers.tick(1_000);
    await t.waitFor(() => { assert.equal(prompts.length, 2); assert.equal(row.view().generation, 2); }, { timeout: 10_000 });
    assert.match(prompts[0], /"kind":"step.stalled","wi":"wi_t"/);
    for (const manual of manuals) assert.equal(prompts[0]!.split(manual).length - 1, 1, manual);
    assert.match(prompts[1], /请写一份交接说明/);
    const nextId = row.view().sessionId!;
    assert.equal(row.view().lastHandoverAt, undefined);
    const first = station.sessions.admit({ id: nextId, text: 'first direct mail', source: 'agent' });
    assert.equal(first instanceof Promise, false);
    if (first instanceof Promise || first.outcome !== 'accepted') return;
    await first.turn.submitted;
    await first.turn.done;
    await t.waitFor(() => assert.equal(prompts.length, 3), { timeout: 10_000 });
    const handoverPrompt = prompts[2]!;
    assert.match(handoverPrompt, /first direct mail/);
    assert.match(handoverPrompt, /交接说明，来自上一代票管家/);
    assert.match(handoverPrompt, /SUMMARY_578/);
    assert.doesNotMatch(handoverPrompt, /OLD_REPLY_578|"kind":"step\.stalled"|请写一份交接说明/);
    for (const part of [...manuals, '交接说明，来自上一代票管家。']) {
      assert.equal(handoverPrompt.split(part).length - 1, 1, part);
    }
    assert.ok(row.view().lastHandoverAt);
    const second = station.sessions.admit({ id: nextId, text: 'second direct mail', source: 'agent' });
    assert.equal(second instanceof Promise, false);
    if (second instanceof Promise || second.outcome !== 'accepted') return;
    await second.turn.submitted;
    await second.turn.done;
    await t.waitFor(() => assert.equal(prompts.length, 4), { timeout: 10_000 });
    assert.equal(prompts[3], 'second direct mail');
  });
}

test('butler selection skips a candidate whose harness facts deny butler use', async t => {
  const facts = {
    ...harnessFacts,
    pi: { ...harnessFacts.pi, uses: { ...harnessFacts.pi.uses, butler: false } },
  };
  const { row } = await setup(t, ['pi:local/small', 'claude:local/small'], false, { auto_run: false }, { facts, claudeAvailable: true });
  assert.equal(row.view().harness, 'claude');
});

test('the butler reports no-model when no candidate supports butler use', async t => {
  const facts = {
    ...harnessFacts,
    pi: { ...harnessFacts.pi, uses: { ...harnessFacts.pi.uses, butler: false } },
    claude: { ...harnessFacts.claude, uses: { ...harnessFacts.claude.uses, butler: false } },
  };
  const { row, children, projects } = await setup(t, ['pi:local/small', 'claude:local/small'], false,
    { auto_run: false }, { facts, claudeAvailable: true });
  assert.equal(row.view().state, 'no-model');
  assert.equal(children.length, 0);
  assert.equal(projects.rows.size, 1);
});


test('createStation assembled services skip a candidate whose facts deny butler use', async t => {
  const originalPi = harnessFacts.pi;
  (harnessFacts as unknown as { pi: HarnessFacts }).pi = {
    ...originalPi, uses: { ...originalPi.uses, butler: false },
  };
  t.after(() => { (harnessFacts as unknown as { pi: HarnessFacts }).pi = originalPi; });
  const { row } = await setup(t, ['pi:local/small', 'claude:local/small'], false, { auto_run: false },
    { claudeAvailable: true, viaCreateStation: true });
  assert.equal(row.view().harness, 'claude');
});

test('a ticket butler of a created station passes over a model the workspace\'s Pi does not list', async t => {
  const { row } = await setup(t, ['pi:other/small', 'pi:local/small'], false, { auto_run: false }, { viaCreateStation: true });
  assert.equal(row.view().model, 'local/small');
});

for (const echoUser of [false, true]) {
test(`a direct session private mail handover pauses ordinary admission while a system batch waits and keeps each handbook once (echo ${echoUser})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summary = Promise.withResolvers<void>();
  let held = 0;
  const { row, station, prompts, wake, logs, root } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser, reply: text => text.includes('请写一份交接说明') ? 'SUMMARY_578' : 'OLD_REPLY_578',
      beforeSettle: async (_text, count) => { if (count === 2 && held++ === 0) await summary.promise; } });
  const scope = { hub: 'local', project: 'demo' };
  const oldId = row.view().sessionId!;
  assert.ok(oldId);
  const migrateSession = t.mock.method(station.mailbox, 'migrateSession');
  t.after(async () => {
    summary.resolve();
  });
  const first = station.sessions.admit({ id: oldId, text: 'private mail', source: 'agent' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise || first.outcome !== 'accepted') return;
  await first.turn.submitted;
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.equal(held, 1);
  assert.match(prompts[0], /private mail/);
  for (const manual of manuals) assert.equal(prompts[0]!.split(manual).length - 1, 1, manual);
  assert.match(prompts[1], /请写一份交接说明/);
  const during = station.sessions.admit({ id: oldId, text: 'during switch', source: 'agent' });
  assert.equal(during instanceof Promise, false);
  assert.deepEqual(during, { outcome: 'deferred', reason: 'lifecycle', detail: '会话正在切换，暂不受理普通输入。' });
  const pending = await station.mailbox.local({ kind: 'user' }).send({
    to: `session:${oldId}`, text: 'pending before handover', scope,
  });
  assert.equal(pending.state, 'pending');
  assert.equal(row.view().sessionId, oldId);
  assert.equal(row.view().generation, 1);
  wake();
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(prompts.length, 2);
  summary.resolve();
  await t.waitFor(() => assert.equal(prompts.length, 4), { timeout: 20_000 });
  const batch = prompts.find(prompt => prompt.includes('"kind":"step.stalled"'))!;
  assert.ok(batch);
  const handoverAt = prompts.findIndex(prompt => prompt.includes('交接说明，来自上一代票管家'));
  const batchAt = prompts.indexOf(batch);
  assert.ok(handoverAt >= 0 && handoverAt <= batchAt);
  if (handoverAt === batchAt) assert.ok(batch.indexOf('交接说明，来自上一代票管家') < batch.indexOf('"kind":"step.stalled"'));
  const handoverPrompt = prompts[handoverAt]!;
  assert.match(handoverPrompt, /SUMMARY_578/);
  assert.doesNotMatch(handoverPrompt, /OLD_REPLY_578|请写一份交接说明/);
  for (const manual of manuals) assert.equal(handoverPrompt.split(manual).length - 1, 1, manual);
  assert.equal(prompts.filter(prompt => prompt.includes('private mail')).length, 1);
  assert.equal(prompts.filter(prompt => prompt.includes('pending before handover')).length, 1);
  assert.equal(row.view().generation, 2);
  assert.ok(row.view().lastHandoverAt);
  const newId = row.view().sessionId!;
  assert.notEqual(newId, oldId);
  assert.equal(migrateSession.mock.calls.some(call => call.arguments[1] === oldId), true);
  const moved = readFileSync(join(root, 'mailbox', encodeURIComponent(`session:${newId}`) + '.jsonl'), 'utf8');
  assert.match(moved, /pending before handover/);
  assert.ok(station.sessions.history({ kind: 'user' }, { id: oldId }).rows);
  await assert.rejects(station.sessions.resume({ kind: 'user' }, { id: oldId,
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'bound' } } }), /退役|主机启动/);
  assert.equal(station.sessions.hosts.has(oldId), false);
  assert.ok(!logs.includes('demo: fixture start failure'));
});
}

test('a failed generation switch retains the handover and puts it before the next generation business batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summary = Promise.withResolvers<void>();
  let held = 0;
  let starts = 0;
  const { row, station, prompts, wake, logs } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser: true, reply: text => text.includes('请写一份交接说明') ? 'SUMMARY_578' : 'OLD_REPLY_578',
      failStart: () => ++starts === 2, beforeSettle: async (_text, count) => { if (count === 2 && held++ === 0) await summary.promise; } });
  t.after(() => summary.resolve());
  const oldId = row.view().sessionId!;
  const first = station.sessions.admit({ id: oldId, text: 'trigger handover', source: 'agent' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise || first.outcome !== 'accepted') return;
  await first.turn.submitted;
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.equal(held, 1);
  wake();
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(prompts.length, 2);
  summary.resolve();
  await t.waitFor(() => assert.equal(row.view().state, 'restarting'), { timeout: 20_000 });
  assert.match(row.view().reason ?? '', /Could not start the session runtime/);
  await t.waitFor(() => assert.ok(logs.some(line => line.includes('demo'))), { timeout: 20_000 });
  assert.equal(prompts.length, 2);
  t.mock.timers.tick(5_000);
  await t.waitFor(() => assert.equal(row.view().state, 'running'), { timeout: 20_000 });
  t.mock.timers.tick(10_000);
  await t.waitFor(() => assert.equal(prompts.length, 3), { timeout: 20_000 });
  const batch = prompts[2]!;
  assert.match(batch, /"kind":"step.stalled"/);
  assert.match(batch, /SUMMARY_578/);
  assert.doesNotMatch(batch, /OLD_REPLY_578|trigger handover/);
  assert.ok(batch.indexOf('交接说明，来自上一代票管家') >= 0);
  assert.ok(batch.indexOf('交接说明，来自上一代票管家') < batch.indexOf('"kind":"step.stalled"'));
  for (const manual of manuals) assert.equal(batch.split(manual).length - 1, 1, manual);
  assert.equal(row.view().generation, 2);
  assert.ok(row.view().lastHandoverAt);
});

test('a first write failure keeps the handover for retry and records it only on success', async t => {
  let fail = false;
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser: true, failWrite: (_text, count) => count === 3 && fail,
      reply: text => text.includes('请写一份交接说明') ? 'SUMMARY_578' : 'OLD_REPLY_578' });
  const oldId = row.view().sessionId!;
  const first = station.sessions.admit({ id: oldId, text: 'trigger handover', source: 'agent' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise || first.outcome !== 'accepted') return;
  await first.turn.submitted;
  await first.turn.done;
  await t.waitFor(() => assert.equal(row.view().generation, 2), { timeout: 20_000 });
  const nextId = row.view().sessionId!;
  assert.equal(row.view().lastHandoverAt, undefined);
  fail = true;
  const failed = station.sessions.admit({ id: nextId, text: 'first direct', source: 'agent' });
  assert.equal(failed instanceof Promise, false);
  if (failed instanceof Promise || failed.outcome !== 'accepted') return;
  await Promise.all([assert.rejects(failed.turn.submitted, /Runtime could not complete/), assert.rejects(failed.turn.done, /Runtime could not complete/)]);
  assert.equal(row.view().lastHandoverAt, undefined);
  await row.restart();
  const retried = station.sessions.admit({ id: row.view().sessionId!, text: 'retry direct', source: 'agent' });
  assert.equal(retried instanceof Promise, false);
  if (retried instanceof Promise || retried.outcome !== 'accepted') return;
  await retried.turn.submitted;
  await retried.turn.done;
  await t.waitFor(() => assert.ok(row.view().lastHandoverAt), { timeout: 20_000 });
  const retryPrompt = prompts.at(-1)!;
  assert.match(retryPrompt, /SUMMARY_578/);
  assert.doesNotMatch(retryPrompt, /first direct|OLD_REPLY_578|请写一份交接说明/);
});

test('direct agent input gets each handbook once on first and restored attach', async t => {
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const admit = async (text: string) => {
    const result = station.sessions.admit({ id, text, source: 'agent' });
    assert.equal(result instanceof Promise, false);
    if (result instanceof Promise || result.outcome !== 'accepted') return assert.fail('admit not accepted');
    assert.equal(result.turn.source, 'agent');
    await result.turn.submitted;
    await result.turn.done;
  };
  await admit('first direct');
  for (const manual of manuals) assert.equal(prompts[0]!.split(manual).length - 1, 1, manual);
  await admit('second direct');
  assert.equal(prompts[1], 'second direct');
  await row.restart();
  await admit('restored direct');
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /restored direct/);
  for (const manual of manuals) assert.equal(prompts[2]!.split(manual).length - 1, 1, manual);
});

test('a ticket butler starts with the factory handbooks when no project handbook is saved', async t => {
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { handbook: () => undefined });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const result = station.sessions.admit({ id, text: 'first direct', source: 'agent' });
  assert.equal(result instanceof Promise, false);
  if (result instanceof Promise || result.outcome !== 'accepted') return assert.fail('admit not accepted');
  await result.turn.submitted;
  await result.turn.done;
  assert.equal(prompts.length, 1);
  for (const part of ['通用手册', '票管家手册']) assert.equal(prompts[0]!.split(part).length - 1, 1, part);
  assert.equal(prompts[0]!.includes('票管家专属手册'), false);
});

test('a stopped butler session cannot start through an ordinary profile while history stays readable and attach works', async t => {
  const { row, station } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  const id = row.view().sessionId!;
  await station.sessions.stop({ kind: 'user' }, { id });
  assert.equal(station.sessions.hosts.has(id), false);
  assert.ok(station.sessions.history({ kind: 'user' }, { id }).rows);
  await assert.rejects(station.sessions.resume({ kind: 'user' }, { id }), /主机启动/);
  assert.equal(station.sessions.hosts.has(id), false);
  const session = station.sessions.store.sessions.get(id)!;
  await assert.rejects(station.sessions.command({ kind: 'user' }, {
    session, input: { type: 'resume' }, images: [], verify() {}, admitWrite() {},
  }), /主机启动/);
  assert.equal(station.sessions.hosts.has(id), false);
  await row.restart();
  assert.equal(station.sessions.hosts.has(id), true);
  assert.equal(row.view().state, 'running');
});

test('changing the host default chain a ticket butler follows starts its next generation with the next token generation', async t => {
  const models = ['pi:local/small'];
  const { row, tokens } = await setup(t, models, false, { auto_run: false });
  const mint = t.mock.method(tokens, 'mint');
  const before = row.view();
  models[0] = 'pi:local/other';
  await row.restart();
  assert.equal(row.view().model, 'local/other');
  assert.notEqual(row.view().sessionId, before.sessionId);
  assert.equal(row.view().generation, before.generation + 1);
  assert.equal((mint.mock.calls.at(-1)!.arguments[0] as { spawnN?: number }).spawnN, before.generation + 1);
});

test('editing only the ticket butler model serves the next ticket and a retry, not a conversation already open', async t => {
  const butler: { auto_run: boolean; ticket?: { models: string[] } } = { auto_run: false, ticket: { models: ['pi:local/small'] } };
  const { row, projects, guard } = await setup(t, [], false, butler);
  butler.ticket = { models: ['pi:local/other'] };
  await projects.reconcile();
  assert.equal(projects.rowFor('demo', 'wi_t'), row);
  assert.equal(row.view().model, 'local/small');
  await guard.open('wi_n', lane, {});
  const next = projects.rowFor('demo', 'wi_n')!;
  await next.attach();
  assert.equal(next.view().model, 'local/other');
  await row.restart();
  assert.equal(row.view().model, 'local/other');
});

test('the minute check wakes an idle ticket butler, but not one with background work, a turn or no process', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, row, prompts, parked } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  await guard.apply('wi_t', { kind: 'step.ended', session: 'step-session' });
  await setImmediate();
  t.mock.timers.tick(1_000);
  await t.waitFor(() => assert.equal(prompts.length, 1), { timeout: 20_000 });
  const host = station.sessions.hosts.get(row.view().sessionId!)!;
  await t.waitFor(() => assert.equal(host.held, false), { timeout: 20_000 });
  const check = async () => { await projects.checkStuck(); t.mock.timers.tick(0); for (let i = 0; i < 5; i++) await setImmediate(); };
  for (const busy of ['backgroundRunning', 'held'] as const) {
    const held = t.mock.getter(host, busy, () => true);
    await check();
    held.mock.restore();
  }
  assert.equal(prompts.length, 1);
  await check();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.match(prompts[1]!, /"kind":"run.stuck","wi":"wi_t"/);
  await t.waitFor(() => assert.equal(host.held, false), { timeout: 20_000 });
  guard.slots.pause();
  const held = t.mock.getter(host, 'held', () => true);
  await check();
  held.mock.restore();
  guard.slots.resume();
  t.mock.timers.tick(1_000);
  await t.waitFor(() => assert.equal(prompts.length, 3), { timeout: 20_000 });
  assert.match(prompts[2]!, /"kind":"run.recovered","wi":"wi_t"/);
  await t.waitFor(() => assert.equal(host.held, false), { timeout: 20_000 });
  await check();
  await t.waitFor(() => assert.equal(prompts.length, 4), { timeout: 20_000 });
  await t.waitFor(() => assert.equal(host.held, false), { timeout: 20_000 });
  await station.sessions.stop({ kind: 'user' }, { id: row.view().sessionId! });
  await check();
  assert.deepEqual(parked, []);
  await row.restart();
  await check();
  assert.match(parked[0]!, /^wi_t stuck: /);
});

test('ticket rows follow the ticket model chain, attach only on their first wake, and keep their row across project replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts, turns, cwd, mapping } = await setup(t, ['pi:local/small'], false,
    { auto_run: false, ticket: { models: ['pi:local/other'] } }, { ticket: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  await guard.open('wi_a', lane, {});
  await guard.open('wi_b', lane, {});
  await setImmediate();
  const a = projects.rowFor('demo', 'wi_a')!, b = projects.rowFor('demo', 'wi_b')!;
  assert.ok(a && b && a !== b);
  assert.equal(a.view().sessionId, undefined);
  assert.equal(b.view().sessionId, undefined);
  assert.equal(prompts.length, 0);
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.equal(a.view().model, 'local/other');
  assert.equal(b.view().model, 'local/other');
  assert.deepEqual(turns, [cwd, cwd]);
  const promptA = prompts.find(p => p.includes('wi_a'))!;
  const promptB = prompts.find(p => p.includes('wi_b'))!;
  for (const prompt of [promptA, promptB]) {
    for (const part of ['票管家手册', '通用手册', '票管家专属手册']) assert.equal(prompt.split(part).length - 1, 1, part);
    assert.match(prompt, /"kind":"run.opened"/);
  }
  const sessionA = station.sessions.store.sessions.get(a.view().sessionId!)!;
  const sessionB = station.sessions.store.sessions.get(b.view().sessionId!)!;
  assert.equal(sessionA.butler?.wi, 'wi_a');
  assert.match(sessionA.butler?.book ?? '', /^[0-9a-f]{64}$/);
  assert.equal(sessionB.cwd, cwd);
  const mapped = join(cwd, 'remapped');
  mkdirSync(mapped);
  mapping.cwd = mapped;
  await projects.reconcile();
  assert.equal(projects.rowFor('demo'), projects.rows.get('demo'));
  assert.equal(projects.rowFor('demo', 'wi_a'), a);
  assert.equal(projects.rowFor('demo', 'wi_b'), b);
  mapping.disabled = true;
  await projects.reconcile();
  assert.equal(projects.tickets.size, 0);
  assert.equal(projects.rows.size, 0);
  assert.equal(station.sessions.store.sessions.get(sessionA.id)?.archived, true);
  assert.equal(station.sessions.store.sessions.get(sessionB.id)?.archived, true);
  mapping.disabled = false;
  mapping.cwd = mapped;
  await projects.reconcile();
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 4), { timeout: 20_000 });
  const againA = projects.rowFor('demo', 'wi_a')!;
  const againB = projects.rowFor('demo', 'wi_b')!;
  assert.notEqual(againA, a);
  assert.notEqual(againB, b);
  assert.ok(againA.view().generation > sessionA.butler!.generation);
  assert.ok(againB.view().generation > sessionB.butler!.generation);
});

test('a ticket row marks removal during its running turn, archives on round end, and reopens with the next generation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let guardRef: Awaited<ReturnType<typeof setup>>['guard'] | undefined;
  let rowRef: Awaited<ReturnType<typeof setup>>['projects'] | undefined;
  let first = true, oldId = '';
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false,
    async beforeSettle() {
      if (!first || !guardRef || !rowRef) return;
      first = false;
      oldId = rowRef.rowFor('demo', 'wi_f')!.view().sessionId!;
      const run = guardRef.get('wi_f');
      await guardRef.apply('wi_f', { kind: 'decision', action: 'fail', why: 'ticket failed' }, run);
      assert.ok(rowRef.tickets.get('demo')?.has('wi_f'), 'pending removal keeps the row until the turn ends');
    },
  });
  guardRef = guard;
  rowRef = projects;
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const removed: string[] = [];
  station.bus.subscribe(['run/local/wi_f', 'run/local/wi_g'], { epoch: station.bus.epoch, seq: 0 }, event => {
    if ('kind' in event && event.kind === 'ticket.removed') removed.push(event.topic);
  });
  await guard.open('wi_f', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1), { timeout: 20_000 });
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_f'), undefined), { timeout: 20_000 });
  assert.equal(station.sessions.store.sessions.get(oldId)?.archived, true);
  assert.deepEqual(removed, ['run/local/wi_f']);
  await guard.open('wi_g', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  const parked = projects.rowFor('demo', 'wi_g')!;
  const parkedSession = parked.view().sessionId!;
  const run = guard.get('wi_g');
  await guard.apply('wi_g', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, run);
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_g'), undefined), { timeout: 20_000 });
  assert.equal(station.sessions.store.sessions.get(parkedSession)?.archived, true);
  await guard.reclaim('wi_g', async () => ({}));
  await setImmediate();
  const reopened = projects.rowFor('demo', 'wi_g')!;
  assert.ok(reopened.view().generation > parked.view().generation);
  t.mock.timers.tick(1_000);
  await setImmediate();
  await t.waitFor(() => assert.equal(
    prompts.some(prompt => prompt.includes('"kind":"run.recovered","wi":"wi_g"')), true), { timeout: 20_000 });
  const newSession = station.sessions.store.sessions.get(reopened.view().sessionId!)!;
  assert.notEqual(reopened.view().sessionId, parkedSession);
  assert.equal(newSession.butler?.generation, reopened.view().generation);
  assert.equal(station.sessions.store.sessions.get(parkedSession)?.archived, true);
});

test('a ticket that opens again while its last butler is still replying gets a new butler, handed the words that waited', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replying = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
  t.after(() => settle.resolve());
  let first = true;
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false,
    async beforeSettle() {
      if (!first) return;
      first = false;
      replying.resolve();
      await settle.promise;
    },
  });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const handed = t.mock.method(station.mailbox, 'handOver');
  await guard.open('wi_r', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await replying.promise;
  const old = projects.rowFor('demo', 'wi_r')!, oldId = old.view().sessionId!;
  await guard.discard('wi_r', () => {});
  assert.equal(projects.rowFor('demo', 'wi_r'), old, 'the row waits for the turn to end');
  const before = handed.mock.callCount();
  await guard.open('wi_r', { ...lane }, {});
  const row = projects.rowFor('demo', 'wi_r')!;
  assert.notEqual(row, old);
  assert.equal(handed.mock.callCount(), before + 1);
  await t.waitFor(() => assert.equal(station.sessions.store.sessions.get(oldId)?.archived, true), { timeout: 20_000 });
  settle.resolve();
  await setImmediate();
  assert.equal(projects.rowFor('demo', 'wi_r'), row, 'the end of the old turn leaves the new row alone');
  t.mock.timers.tick(1_000);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
});

test('a parked ticket releases its process at round end and resumes the same session on the next wake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let guardRef: Awaited<ReturnType<typeof setup>>['guard'] | undefined;
  let park = true;
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false,
    async beforeSettle() {
      if (!park || !guardRef) return;
      park = false;
      const run = guardRef.get('wi_q');
      await guardRef.apply('wi_q', { kind: 'decision', action: 'park', why: 'owner' }, run);
    },
  });
  guardRef = guard;
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  await guard.open('wi_q', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1), { timeout: 20_000 });
  const row = projects.rowFor('demo', 'wi_q')!;
  const id = row.view().sessionId!;
  await t.waitFor(() => assert.equal(station.sessions.hosts.has(id), false), { timeout: 20_000 });
  assert.notEqual(station.sessions.store.sessions.get(id)?.archived, true);
  assert.equal(projects.rowFor('demo', 'wi_q'), row);
  await guard.apply('wi_q', { kind: 'run.resumed' });
  await setImmediate();
  t.mock.timers.tick(1_000);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.equal(row.view().sessionId, id);
  assert.equal(station.sessions.hosts.has(id), true);
});

test('a failed reclaim keeps no ticket butler and a discarded ticket reopens with exactly one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts, root } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const ticketSessions = () => [...station.sessions.store.sessions.values()].filter(session => session.butler?.wi === 'wi_h' && !session.archived);
  await guard.open('wi_h', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1), { timeout: 20_000 });
  const old = projects.rowFor('demo', 'wi_h')!.view().sessionId!;
  assert.equal(ticketSessions().length, 1);
  await guard.apply('wi_h', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, guard.get('wi_h'));
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_h'), undefined), { timeout: 20_000 });
  assert.equal(ticketSessions().length, 0);
  await assert.rejects(guard.reclaim('wi_h', async () => { throw new Error('reclaim failed'); }), /reclaim failed/);
  assert.equal(projects.tickets.size, 0);
  assert.equal(ticketSessions().length, 0);
  await guard.discard('wi_h', () => { renameSync(join(root, 'wi_h'), join(root, 'wi_h.quarantined')); });
  assert.equal(projects.tickets.size, 0);
  await guard.open('wi_h', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2), { timeout: 20_000 });
  assert.equal(projects.tickets.size, 1);
  assert.equal(projects.ticketsOf('demo').length, 1);
  assert.equal(ticketSessions().length, 1);
  assert.notEqual(projects.rowFor('demo', 'wi_h')!.view().sessionId, old);
});

test('a handbook change keeps the session, runs no model turn at attach, and sends the new handbook once with the next input', async t => {
  const { row, station, prompts, root, client } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { echoUser: true });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const book = () => station.sessions.store.sessions.get(id)?.butler?.book;
  const admit = async (text: string) => {
    const result = station.sessions.admit({ id, text, source: 'agent' });
    assert.equal(result instanceof Promise, false);
    if (result instanceof Promise || result.outcome !== 'accepted') return assert.fail('admit not accepted');
    await result.turn.submitted;
    await result.turn.done;
  };
  await admit('before change');
  assert.doesNotMatch(prompts[0]!, /手册已更新/);
  const oldBook = book();
  writeFileSync(join(root, '_butler', 'ticket.md'), '票管家手册 新版');
  for (let i = 0; i < 2; i++) {
    await row.restart();
    assert.equal(row.view().sessionId, id);
    assert.equal(row.view().generation, 1);
    assert.equal(prompts.length, 1);
    assert.equal(book(), oldBook);
  }
  await admit('after change');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /^手册已更新：以下面这份为准，前文里的旧手册作废。\n\n/);
  assert.equal(prompts[1]!.split('票管家手册 新版').length - 1, 1);
  assert.match(prompts[1]!, /after change$/);
  assert.match(book() ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(book(), oldBook);
  await row.restart();
  await admit('unchanged');
  assert.equal(row.view().sessionId, id);
  assert.match(prompts[2]!, /票管家手册 新版/);
  assert.doesNotMatch(prompts[2]!, /手册已更新/);
  const newBook = book();
  const read = t.mock.method(client as unknown as { searchMemories(): Promise<Buffer> }, 'searchMemories', async () => { throw new Error('AIHub timeout'); });
  await row.restart();
  await admit('unread');
  assert.doesNotMatch(prompts[3]!, /手册已更新/);
  assert.match(prompts[3]!, /票管家手册 新版/);
  assert.equal(book(), newBook);
  await admit('still unread');
  assert.equal(prompts[4], 'still unread');
  read.mock.restore();
  await admit('read again');
  for (const manual of ['通用手册', '票管家手册 新版', '票管家专属手册']) assert.equal(prompts[5]!.split(manual).length - 1, 1, manual);
  assert.match(prompts[5]!, /read again$/);
  await admit('told');
  assert.equal(prompts[6], 'told');
  delete station.sessions.store.sessions.get(id)!.butler!.book;
  await row.restart();
  await admit('no hash');
  assert.equal(row.view().sessionId, id);
  assert.match(prompts[7]!, /^手册已更新/);
  assert.equal(book(), newBook);
});

test('a new ticket butler that could not read the project handbook gets it with a later input, named as the one that counts', async t => {
  const { row, station, prompts, client } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { echoUser: true });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const read = t.mock.method(client as unknown as { searchMemories(): Promise<Buffer> }, 'searchMemories', async () => { throw new Error('AIHub timeout'); });
  const turn = (text: string) => station.sessions.turn({ kind: 'user' }, { id, text, source: 'agent' });
  await turn('first');
  assert.match(prompts[0]!, /^票管家手册\n\n通用手册\n\n车道正文\n\n## 地址簿/);
  assert.equal(station.sessions.store.sessions.get(id)?.butler?.book, undefined);
  read.mock.restore();
  await turn('second');
  assert.match(prompts[1]!, /^手册已更新：以下面这份为准，前文里的旧手册作废。/);
  assert.match(prompts[1]!, /票管家专属手册/);
  assert.match(station.sessions.store.sessions.get(id)?.butler?.book ?? '', /^[0-9a-f]{64}$/);
});

test('a failed write keeps the handbook change announced for the next input', async t => {
  let fail = false;
  const { row, station, prompts, root } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { echoUser: true, failWrite: () => fail });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const book = () => station.sessions.store.sessions.get(id)?.butler?.book;
  await station.sessions.turn({ kind: 'user' }, { id, text: 'taken', source: 'agent' });
  const oldBook = book();
  assert.match(oldBook ?? '', /^[0-9a-f]{64}$/);
  writeFileSync(join(root, '_butler', 'ticket.md'), '票管家手册 新版');
  await row.restart();
  fail = true;
  const failed = station.sessions.admit({ id, text: 'lost', source: 'agent' });
  assert.equal(failed instanceof Promise, false);
  if (failed instanceof Promise || failed.outcome !== 'accepted') return assert.fail('admit not accepted');
  await Promise.all([assert.rejects(failed.turn.submitted), assert.rejects(failed.turn.done)]);
  assert.equal(book(), oldBook);
  fail = false;
  await row.restart();
  const retried = station.sessions.admit({ id, text: 'retry', source: 'agent' });
  assert.equal(retried instanceof Promise, false);
  if (retried instanceof Promise || retried.outcome !== 'accepted') return assert.fail('admit not accepted');
  await retried.turn.submitted;
  await retried.turn.done;
  assert.match(prompts.at(-1)!, /^手册已更新/);
  assert.notEqual(book(), oldBook);
});

test('a ticket butler restarted before its first input is not told that an earlier handbook no longer counts', async t => {
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { echoUser: true });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  await row.restart();
  assert.equal(row.view().sessionId, id);
  await station.sessions.turn({ kind: 'user' }, { id, text: 'first', source: 'agent' });
  assert.match(prompts[0]!, /^票管家手册\n\n通用手册\n\n票管家专属手册\n\n/);
});

for (const how of ['is restarted', 'exits'] as const) {
  test(`a letter whose butler ${how} while the project handbook is read still arrives, once`, async t => {
    const { row, station, prompts, client, children } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { echoUser: true });
    t.mock.method(station.sessions, 'contextUsage', () => undefined);
    const id = row.view().sessionId!;
    const hub = client as unknown as { searchMemories(): Promise<Buffer> };
    const answer = await hub.searchMemories();
    const gate = Promise.withResolvers<void>();
    const read = t.mock.method(hub, 'searchMemories', async () => { await gate.promise; return answer; });
    const user = station.mailbox.local({ kind: 'user' });
    const sending = user.send({ to: `session:${id}`, text: 'THE LETTER', scope: { hub: 'local', project: 'demo' } });
    await t.waitFor(() => assert.equal(read.mock.callCount(), 1), { timeout: 20_000 });
    if (how === 'exits') {
      children.at(-1)!.kill();
      await t.waitFor(() => assert.equal(row.view().state, 'restarting'), { timeout: 20_000 });
    } else await row.restart();
    gate.resolve();
    const sent = await sending;
    assert.equal(sent.state, 'pending');
    if (how === 'is restarted') await station.mailbox.recover();
    await eventually(async () => assert.equal((await user.status(sent.id)).state, 'delivered'), 10_000);
    assert.equal(prompts.filter(text => text.includes('THE LETTER')).length, 1);
  });
}

test('a letter whose butler is coming up while the host stops waits for the next start', async t => {
  const { row, station, projects } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  const id = row.view().sessionId!;
  await station.sessions.stop({ kind: 'user' }, { id });
  const gate = Promise.withResolvers<boolean>();
  const available = t.mock.method(station, 'available', () => gate.promise);
  const user = station.mailbox.local({ kind: 'user' });
  const sending = user.send({ to: `session:${id}`, text: 'left over', scope: { hub: 'local', project: 'demo' } });
  await t.waitFor(() => assert.equal(available.mock.callCount(), 1), { timeout: 20_000 });
  station.hubs.delete('local');
  await projects.stop();
  gate.resolve(true);
  assert.equal((await user.status((await sending).id)).state, 'pending');
});

test('mail about a running ticket waits in the logical box and moves to its butler once that is up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const scope = { hub: 'local', project: 'demo' };
  await guard.open('wi_m', lane, {});
  await setImmediate();
  const first = await station.mailbox.local({ kind: 'user' }).send({
    to: 'butler:local/demo', text: 'running ticket mail', ref: { wi: 'wi_m' }, scope,
  });
  assert.equal(first.to, 'butler:local/demo');
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('butler:local/demo', { unread: true }))
    .some(message => message.text === 'running ticket mail'), true);
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length >= 1, true), { timeout: 20_000 });
  const ticketId = projects.rowFor('demo', 'wi_m')!.view().sessionId!;
  assert.ok(ticketId);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('butler:local/demo', { unread: true })).length, 0);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox(`session:${ticketId}`))
    .some(message => message.text === 'running ticket mail'), true);
  const second = await station.mailbox.local({ kind: 'user' }).send({
    to: 'butler:local/demo', text: 'second ticket mail', ref: { wi: 'wi_m' }, scope,
  });
  assert.equal(second.to, `session:${ticketId}`);
});

test('ticket butler opening preface carries the member address book from the real member file', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { ticket: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  await guard.open('wi_m', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.some(prompt => prompt.includes('## 地址簿')), true), { timeout: 20_000 });
  const members = guard.members('wi_m');
  const prompt = prompts.find(text => text.includes('## 地址簿'))!;
  assert.ok(prompt.includes(`| work | agent:${members.agents.work}@localhost | work |`), prompt);
  assert.ok(prompt.includes(`| butler | agent:${members.butler}@localhost | 票管家 |`), prompt);
  assert.match(prompt, /票管家手册/);
});

test('a ticket butler hands over by the number of messages alone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { root, row, prompts, wake } = await setup(t, ['pi:local/small'], false, undefined, { usedTokens: 10,
    echoUser: true, reply: text => text.includes('请写一份交接说明') ? '说明' : '好' });
  saveHandoverSettings(root, { messages: 4 });
  for (const times of [1, 2]) {
    wake();
    t.mock.timers.tick(1_000);
    await t.waitFor(() => assert.ok(prompts.length >= times), { timeout: 5_000 });
    for (let turn = 0; turn < 50; turn++) await setImmediate();
  }
  await t.waitFor(() => assert.equal(row.view().generation, 2), { timeout: 5_000 });
  assert.match(prompts[2]!, /请写一份交接说明/);
});
