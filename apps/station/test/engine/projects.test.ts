import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { harnessFacts, type Catalog, type HarnessFacts } from '@polyforge/contract';
import { Guard } from '@polyforge/execution';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import { TokenRegistry } from '@polyforge/identity';
import { PfError } from '@polyforge/kernel';
import { readConfig } from '@polyforge/settings/service';
import { butlerAddress } from '@polyforge/messaging';
import type { Adapter } from '@polyforge/session/service';
import { workflow } from '@polyforge/workflow';
import { projectDrivers } from '@polyforge/execution';
import { stationServices } from '../../src/services.ts';
import { createStation } from '../../src/station.ts';

const manuals = ['通用手册', '项目管家手册', '项目专属手册'];

async function setup(t: TestContext, models: string[], ready = false, butler: { auto_run: boolean; ticket?: { models: string[] } } = { auto_run: true },
  extra?: { facts?: Readonly<Record<string, HarnessFacts>>; claudeAvailable?: boolean; viaCreateStation?: boolean;
    beforeSettle?: (text: string, count: number) => Promise<void> | void; failStart?: () => boolean; echoUser?: boolean;
    beforeSettings?: () => Promise<void> | void;
    piAvailable?: boolean; antigravityAvailable?: boolean;
    antigravityCatalog?: Catalog | null | (() => Promise<Catalog | null>);
    reply?: (text: string) => string | undefined; failWrite?: (text: string, count: number) => boolean;
    handbook?: (role: 'project' | 'ticket') => { text: string } | undefined }) {
  const root = mkdtempSync(join(tmpdir(), 'projects-'));
  const cwd = join(root, 'workspace');
  mkdirSync(cwd);
  mkdirSync(join(root, '_butler'));
  writeFileSync(join(root, '_butler', 'common.md'), '通用手册');
  writeFileSync(join(root, '_butler', 'project.md'), '项目管家手册');
  writeFileSync(join(root, '_butler', 'ticket.md'), '票管家手册');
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
          if (prompts.length === 1) input.onEvent({ type: 'context_usage', usedTokens: 900, contextWindow: 1000 });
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
        typeof antigravityCatalog === 'function' ? await antigravityCatalog() : antigravityCatalog } : {}) } };
  let served: ReturnType<typeof createStation> | undefined;
  const station = extra?.viaCreateStation
    ? (served = createStation(readConfig({
      PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'https://host.test', PF_STATION_STATE: join(root, 'station-state'),
      PF_STATION_WORKSPACE: cwd, PF_STATION_PF: join(root, 'absent-pf'),
    }), adapters), served.services)
    : stationServices({ state: root, workspace: cwd, adapters,
      ...(extra?.facts ? { facts: extra.facts } : {}) }, undefined, line => logs.push(line));
  const guard = new Guard({ root, hub: 'local', bus: station.bus, slots: station.slots, stepTimeoutMs: 60_000,
    async stop() {}, pendingwrites: { async enqueue() {} } });
  const c = { profile: 'local', live: { getDefaultModels: () => [...models] },
    cfg: { machineID: 'here', socketPath: join(root, 's') },
    hub: { readyItems: async () => ready ? [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
      claim: { heldBy: '', capabilities: [] } }] : [] },
    capabilities: { facts: () => ({ declared: new Set(), have: null }) }, executionDisabled: () => false,
    plan: () => ({ projects: () => ['demo'], workspaceFor: () => mapping.cwd }) } as unknown as HubEngine;
  const settings = async () => {
    if (extra?.beforeSettings) await extra.beforeSettings();
    if (mapping.broken) throw new PfError('DAEMON-414', 'broken workspace');
    if (mapping.disabled) throw new PfError('DAEMON-412', 'unmapped');
    return { memory_policy: { record: [mapping.record] }, butler: { ...butler } };
  };
  const tokens = new TokenRegistry();
  const projects = projectDrivers(c, station, guard, tokens, root,
    () => workflow({ factory: root, workspace: mapping.cwd, version: 1 }), settings);
  guard.onChange(event => projects.syncTicket(event));
  station.hubs.set('local', { root, guard, projects, machine: 'here', projectOf: () => 'demo' } as never);
  station.handbook = { read: async (_pair: unknown, role: 'project' | 'ticket') =>
    extra?.handbook ? extra.handbook(role) : { text: role === 'ticket' ? '票管家专属手册' : '项目专属手册' } } as unknown as typeof station.handbook;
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
  await projects.reconcile();
  const row = projects.rows.get('demo')!;
  return { row, projects, station, guard, children, prompts, cwd, root, client: c.hub, logs, mapping, settings, turns, tokens };
}

for (const repair of [true, false]) {
  test(repair ? 'submission after repairing a remapped workspace wakes only its new session' :
    'an explicit submission follows a remap before its first turn', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const gate = Promise.withResolvers<void>();
    const { mapping, projects, station, settings, prompts, turns, cwd, client } = await setup(t, [], false, { auto_run: false },
      { beforeSettle: async (_text, count) => { if (count === 1) await gate.promise; } });
    t.mock.method(station.sessions, 'contextUsage', () => undefined);
    const next = join(cwd, 'next');
    mkdirSync(next);
    station.bus.publish('wi/local/demo', 'ticket.start_failed', { wi: 'busy', error: 'no-model' });
    t.mock.timers.tick(1);
    await setImmediate();
    await t.waitFor(() => assert.equal(prompts.length, 1));
    t.mock.method(client, 'readyItems', async () => [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
      claim: { heldBy: '', capabilities: [] } }]);
    const submit = async () => {
      station.sources.submitted('local', 'demo', 'ticket');
      await projects.rows.get('demo')!.driver.refresh();
    };
    await submit();
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(prompts.length, 1);
    if (repair) {
      mapping.cwd = next;
      mapping.broken = true;
      await projects.reconcile();
      assert.equal(projects.rows.get('demo'), undefined);
      gate.resolve();
      mapping.broken = false;
      await projects.ensure('demo', mapping.cwd, await settings());
    } else {
      mapping.cwd = next;
      await projects.reconcile();
      gate.resolve();
    }
    t.mock.timers.tick(1);
    await t.waitFor(() => assert.equal(prompts.length, 2));
    assert.deepEqual(turns, [cwd, next]);
    assert.doesNotMatch(prompts[0], /"kind":"wi.submitted"/);
    assert.match(prompts[1], /"auto_run":false/);
    assert.match(prompts[1], /"kind":"wi.submitted","wi":"ticket"/);
    assert.doesNotMatch(prompts[1], /"kind":"wi.ready"/);
    assert.equal(prompts.join('\n').split('"kind":"wi.submitted","wi":"ticket"').length - 1, 1);
    await projects.reconcile();
    t.mock.timers.tick(20_000);
    await setImmediate();
    assert.equal(prompts.length, 2);
  });
}

for (const code of ['AUTH-401', 'AUTH-403', 'PROJECT-404']) {
  test(`ready discovery reports ${code} once and stops polling without stopping the butler`, async t => {
    const { row, projects, station, client, logs, children } = await setup(t, ['pi:local/small'], true);
    const before = row.view();
    assert.equal(projects.autoStart(), true);
    const events: unknown[] = [];
    t.after(station.bus.subscribe(['hub/local'], { epoch: station.bus.epoch, seq: 0 }, event => {
      if ('kind' in event) events.push([event.kind, event.data]);
    }));
    const read = t.mock.method(client, 'readyItems', async () => { throw new AihubError(code, 'denied'); });
    await row.driver.refresh();
    await projects.reconcile();
    await row.driver.refresh();
    assert.deepEqual(events, [['queue_fetch_denied', { project: 'demo', class: 'authorization' }]]);
    assert.equal(logs.filter(line => line.includes('queue_fetch_denied')).length, 1);
    assert.equal(read.mock.callCount(), 1);
    assert.deepEqual(row.driver.snapshot().ready, []);
    assert.deepEqual(row.view(), before);
    assert.equal(projects.autoStart(), true);
    assert.equal(children.length, 1);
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
  assert.equal(swapped.view().cwd, next);
  assert.equal(projects.rows.get('demo'), swapped);
});

test('reconcile keeps the row when only workspace settings are broken and its directory is unchanged', async t => {
  const { mapping, projects, row } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  mapping.broken = true;
  await projects.reconcile();
  assert.equal(projects.rows.get('demo'), row);
});

test('a memory policy edit preserves the project session; removing the mapping stops it', async t => {
  const { mapping, row, projects, children } = await setup(t, ['pi:local/small'], true);
  const before = row.view();
  mapping.record = 'second';
  await projects.reconcile();
  assert.equal(projects.rows.get('demo'), row);
  assert.deepEqual(row.view(), before);
  assert.equal(children.length, 1);
  mapping.disabled = true;
  await projects.reconcile();
  assert.equal(projects.rows.size, 0);
  assert.equal(projects.autoStart(), false);
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
});

test('reloading auto_run changes the projection independently of ready discovery', async t => {
  const butler = { auto_run: false };
  const { projects, row } = await setup(t, ['pi:local/small'], true, butler);
  assert.deepEqual(row.driver.snapshot().ready, ['ticket']);
  assert.equal(projects.autoStart(), false);
  for (const value of [true, false]) {
    butler.auto_run = value;
    await projects.reconcile();
    assert.equal(projects.autoStart(), value);
  }
});

test('a transient ready fetch failure keeps the prior snapshot and permits the next refresh', async t => {
  const { row, client, logs } = await setup(t, ['pi:local/small'], true);
  const read = t.mock.method(client, 'readyItems', async () => []);
  read.mock.mockImplementationOnce(async () => { throw new AihubError('HTTP-503', 'unavailable'); });
  await row.driver.refresh();
  assert.deepEqual(row.driver.snapshot().ready, ['ticket']);
  await row.driver.refresh();
  assert.deepEqual(row.driver.snapshot().ready, []);
  assert.equal(read.mock.callCount(), 2);
  assert.ok(!logs.some(line => line.includes('queue_fetch_denied')));
});

test('project startup skips unavailable candidates and matches provider in the workspace catalog', async t => {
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

test('project startup skips a delisted Antigravity model, keeps a listed one, and treats an unreadable catalog as unknown', async t => {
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

test('project shutdown waits for the butler process to exit', async t => {
  const { projects, children } = await setup(t, ['pi:local/small']);
  assert.equal(children.length, 1);
  await projects.stop();
  assert.ok(children[0].exitCode !== null || children[0].signalCode !== null);
  assert.equal(projects.rows.size, 0);
});

test('a project without a runnable candidate reports why and starts no session', async t => {
  const { row, station, children } = await setup(t, ['pi:local/missing', 'claude:opus']);
  assert.equal(row.view().state, 'no-model');
  assert.equal(row.view().reason, '项目的模型链里没有本机可用的模型');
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
  await t.waitFor(() => assert.equal(row.view().state, 'running'));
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
  test(`ready discovery passes auto_run and hands the next generation its handbooks and handover on direct input (echo ${echoUser})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { row, station, prompts, guard } = await setup(t, ['pi:local/small'], true, undefined,
      { echoUser, reply: text => text.includes('请简要记录本轮交接') ? 'SUMMARY_578' : 'OLD_REPLY_578' });
    assert.equal(prompts.length, 0);
    t.mock.timers.tick(20_000);
    await t.waitFor(() => { assert.equal(prompts.length, 2); assert.equal(row.view().generation, 2); }, { timeout: 10_000 });
    assert.match(prompts[0], /"auto_run":true/);
    assert.match(prompts[0], /"kind":"wi.ready","wi":"ticket"/);
    for (const manual of manuals) assert.equal(prompts[0]!.split(manual).length - 1, 1, manual);
    assert.match(prompts[1], /请简要记录本轮交接/);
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
    assert.match(handoverPrompt, /上一代管家交接/);
    assert.match(handoverPrompt, /SUMMARY_578/);
    assert.doesNotMatch(handoverPrompt, /OLD_REPLY_578|"kind":"wi\.ready"|请简要记录本轮交接/);
    for (const part of [...manuals, '上一代管家交接：']) {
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
    assert.deepEqual(guard.list(), []);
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

test('createStation assembled services report no-model without starting a process when all deny butler use', async t => {
  const originalPi = harnessFacts.pi;
  const originalClaude = harnessFacts.claude;
  (harnessFacts as unknown as { pi: HarnessFacts }).pi = {
    ...originalPi, uses: { ...originalPi.uses, butler: false },
  };
  (harnessFacts as unknown as { claude: HarnessFacts }).claude = {
    ...originalClaude, uses: { ...originalClaude.uses, butler: false },
  };
  t.after(() => {
    (harnessFacts as unknown as { pi: HarnessFacts }).pi = originalPi;
    (harnessFacts as unknown as { claude: HarnessFacts }).claude = originalClaude;
  });
  const { row, children } = await setup(t, ['pi:local/small', 'claude:local/small'], false, { auto_run: false },
    { claudeAvailable: true, viaCreateStation: true });
  assert.equal(row.view().state, 'no-model');
  assert.equal(children.length, 0);
});

for (const echoUser of [false, true]) {
test(`a direct session private mail handover pauses ordinary admission while a system batch waits and keeps each handbook once (echo ${echoUser})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summary = Promise.withResolvers<void>();
  let held = 0;
  const { row, station, projects, prompts, client, logs, root } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser, reply: text => text.includes('请简要记录本轮交接') ? 'SUMMARY_578' : 'OLD_REPLY_578',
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
  await t.waitFor(() => assert.equal(prompts.length, 2));
  assert.equal(held, 1);
  assert.match(prompts[0], /private mail/);
  for (const manual of manuals) assert.equal(prompts[0]!.split(manual).length - 1, 1, manual);
  assert.match(prompts[1], /请简要记录本轮交接/);
  const during = station.sessions.admit({ id: oldId, text: 'during switch', source: 'agent' });
  assert.equal(during instanceof Promise, false);
  assert.deepEqual(during, { outcome: 'deferred', reason: 'lifecycle', detail: '管家换代中，暂不受理普通输入。' });
  const pending = await station.mailbox.local({ kind: 'user' }).send({
    to: `session:${oldId}`, text: 'pending before handover', scope,
  });
  assert.equal(pending.state, 'pending');
  assert.equal(row.view().sessionId, oldId);
  assert.equal(row.view().generation, 1);
  t.mock.method(client, 'readyItems', async () => [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
    claim: { heldBy: '', capabilities: [] } }]);
  station.sources.submitted('local', 'demo', 'ticket');
  await projects.rows.get('demo')!.driver.refresh();
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(prompts.length, 2);
  summary.resolve();
  await t.waitFor(() => assert.equal(prompts.length, 4));
  const batch = prompts.find(prompt => prompt.includes('"kind":"wi.submitted"'))!;
  assert.ok(batch);
  const handoverAt = prompts.findIndex(prompt => prompt.includes('上一代管家交接'));
  const batchAt = prompts.indexOf(batch);
  assert.ok(handoverAt >= 0 && handoverAt <= batchAt);
  if (handoverAt === batchAt) assert.ok(batch.indexOf('上一代管家交接') < batch.indexOf('"kind":"wi.submitted"'));
  const handoverPrompt = prompts[handoverAt]!;
  assert.match(handoverPrompt, /SUMMARY_578/);
  assert.doesNotMatch(handoverPrompt, /OLD_REPLY_578|请简要记录本轮交接/);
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
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'bound' } } }), /退役|项目管家/);
  assert.equal(station.sessions.hosts.has(oldId), false);
  assert.ok(!logs.includes('demo: fixture start failure'));
});
}

test('a failed generation switch retains the handover and puts it before the next generation business batch', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const summary = Promise.withResolvers<void>();
  let held = 0;
  let starts = 0;
  const { row, station, projects, prompts, client, logs } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser: true, reply: text => text.includes('请简要记录本轮交接') ? 'SUMMARY_578' : 'OLD_REPLY_578',
      failStart: () => ++starts === 2, beforeSettle: async (_text, count) => { if (count === 2 && held++ === 0) await summary.promise; } });
  t.after(() => summary.resolve());
  const oldId = row.view().sessionId!;
  const first = station.sessions.admit({ id: oldId, text: 'trigger handover', source: 'agent' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise || first.outcome !== 'accepted') return;
  await first.turn.submitted;
  await t.waitFor(() => assert.equal(prompts.length, 2));
  assert.equal(held, 1);
  t.mock.method(client, 'readyItems', async () => [{ item: { id: 'ticket', project: 'demo', bundle_name: 'lane', priority: 'normal' },
    claim: { heldBy: '', capabilities: [] } }]);
  station.sources.submitted('local', 'demo', 'ticket');
  await projects.rows.get('demo')!.driver.refresh();
  t.mock.timers.tick(20_000);
  await setImmediate();
  assert.equal(prompts.length, 2);
  summary.resolve();
  await t.waitFor(() => assert.equal(row.view().state, 'restarting'));
  assert.match(row.view().reason ?? '', /Could not start the session runtime/);
  await t.waitFor(() => assert.ok(logs.some(line => line.includes('demo'))));
  assert.equal(prompts.length, 2);
  t.mock.timers.tick(5_000);
  await t.waitFor(() => assert.equal(row.view().state, 'running'));
  t.mock.timers.tick(20_000);
  await t.waitFor(() => assert.equal(prompts.length, 3));
  const batch = prompts[2]!;
  assert.match(batch, /"kind":"wi.submitted"/);
  assert.match(batch, /SUMMARY_578/);
  assert.doesNotMatch(batch, /OLD_REPLY_578|trigger handover/);
  assert.ok(batch.indexOf('上一代管家交接') >= 0);
  assert.ok(batch.indexOf('上一代管家交接') < batch.indexOf('"kind":"wi.submitted"'));
  for (const manual of manuals) assert.equal(batch.split(manual).length - 1, 1, manual);
  assert.equal(row.view().generation, 2);
  assert.ok(row.view().lastHandoverAt);
});

test('a first write failure keeps the handover for retry and records it only on success', async t => {
  let fail = false;
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false },
    { echoUser: true, failWrite: (_text, count) => count === 3 && fail,
      reply: text => text.includes('请简要记录本轮交接') ? 'SUMMARY_578' : 'OLD_REPLY_578' });
  const oldId = row.view().sessionId!;
  const first = station.sessions.admit({ id: oldId, text: 'trigger handover', source: 'agent' });
  assert.equal(first instanceof Promise, false);
  if (first instanceof Promise || first.outcome !== 'accepted') return;
  await first.turn.submitted;
  await first.turn.done;
  await t.waitFor(() => assert.equal(row.view().generation, 2));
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
  await t.waitFor(() => assert.ok(row.view().lastHandoverAt));
  const retryPrompt = prompts.at(-1)!;
  assert.match(retryPrompt, /SUMMARY_578/);
  assert.doesNotMatch(retryPrompt, /first direct|OLD_REPLY_578|请简要记录本轮交接/);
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

test('a project butler starts with the factory handbooks when no project handbook is saved for either role', async t => {
  const { row, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { handbook: () => undefined });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const result = station.sessions.admit({ id, text: 'first direct', source: 'agent' });
  assert.equal(result instanceof Promise, false);
  if (result instanceof Promise || result.outcome !== 'accepted') return assert.fail('admit not accepted');
  await result.turn.submitted;
  await result.turn.done;
  assert.equal(prompts.length, 1);
  for (const part of ['通用手册', '项目管家手册']) assert.equal(prompts[0]!.split(part).length - 1, 1, part);
  for (const absent of ['票管家手册', '项目专属手册', '票管家专属手册']) assert.equal(prompts[0]!.includes(absent), false, absent);
});

test('a stopped butler session cannot start through an ordinary profile while history stays readable and attach works', async t => {
  const { row, station } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  const id = row.view().sessionId!;
  await station.sessions.stop({ kind: 'user' }, { id });
  assert.equal(station.sessions.hosts.has(id), false);
  assert.ok(station.sessions.history({ kind: 'user' }, { id }).rows);
  await assert.rejects(station.sessions.resume({ kind: 'user' }, { id }), /项目管家启动/);
  assert.equal(station.sessions.hosts.has(id), false);
  const session = station.sessions.store.sessions.get(id)!;
  await assert.rejects(station.sessions.command({ kind: 'user' }, {
    session, input: { type: 'resume' }, images: [], verify() {}, admitWrite() {},
  }), /项目管家启动/);
  assert.equal(station.sessions.hosts.has(id), false);
  await row.restart();
  assert.equal(station.sessions.hosts.has(id), true);
  assert.equal(row.view().state, 'running');
});

test('changing the host default chain a butler follows starts the next generation with the next token generation', async t => {
  const models = ['pi:local/small'];
  const { row, projects, tokens } = await setup(t, models, false, { auto_run: false });
  const mint = t.mock.method(tokens, 'mint');
  const oldId = row.view().sessionId!;
  const oldGeneration = row.view().generation;
  models[0] = 'pi:local/other';
  await projects.reconcile();
  const next = projects.rows.get('demo')!;
  assert.notEqual(next.view().sessionId, oldId);
  assert.equal(next.view().generation, oldGeneration + 1);
  const claims = mint.mock.calls.map(call => call.arguments[0] as { spawnN?: number });
  assert.equal(claims.at(-1)?.spawnN, oldGeneration + 1);
});

test('ticket rows bind cwd/context and the ticket model chain, attach only on their first wake, and keep their row across project replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts, turns, cwd, mapping } = await setup(t, ['pi:local/small'], false,
    { auto_run: false, ticket: { models: ['pi:local/other'] } });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const ticketCwd = join(cwd, 'ticket-cwd');
  mkdirSync(ticketCwd);
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_a', lane, {});
  projects.bindTicket('demo', 'wi_b', { cwd: ticketCwd, context: 'TICKET_CONTEXT', candidate: 'pi:local/small' });
  await guard.open('wi_b', lane, {});
  await setImmediate();
  const a = projects.rowFor('demo', 'wi_a')!, b = projects.rowFor('demo', 'wi_b')!;
  assert.ok(a && b && a !== b);
  assert.equal(projects.rows.get('demo')?.wi, undefined);
  assert.equal(a.view().sessionId, undefined);
  assert.equal(b.view().sessionId, undefined);
  assert.equal(prompts.length, 0);
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2));
  assert.equal(a.view().model, 'local/other');
  assert.equal(b.view().model, 'local/small');
  assert.equal(a.view().cwd, cwd);
  assert.equal(b.view().cwd, ticketCwd);
  assert.deepEqual(turns.slice().sort(), [cwd, ticketCwd].sort());
  const promptA = prompts.find(p => p.includes('wi_a'))!;
  const promptB = prompts.find(p => p.includes('wi_b'))!;
  for (const prompt of [promptA, promptB]) {
    for (const part of ['票管家手册', '通用手册', '票管家专属手册']) assert.equal(prompt.split(part).length - 1, 1, part);
    assert.equal(prompt.includes('项目管家手册') || prompt.includes('项目专属手册'), false);
  }
  assert.match(promptA, /"kind":"run.opened"/);
  assert.match(promptB, /TICKET_CONTEXT/);
  const sessionA = station.sessions.store.sessions.get(a.view().sessionId!)!;
  const sessionB = station.sessions.store.sessions.get(b.view().sessionId!)!;
  assert.equal(sessionA.butler?.wi, 'wi_a');
  assert.match(sessionA.butler?.book ?? '', /^[0-9a-f]{64}$/);
  assert.equal(sessionB.cwd, ticketCwd);
  // Project row replacement keeps both ticket rows untouched.
  const mapped = join(cwd, 'remapped');
  mkdirSync(mapped);
  mapping.cwd = mapped;
  await projects.reconcile();
  assert.equal(projects.rowFor('demo'), projects.rows.get('demo'));
  assert.equal(projects.rowFor('demo', 'wi_a'), a);
  assert.equal(projects.rowFor('demo', 'wi_b'), b);
  // Disabling the mapping removes every ticket row and archives its sessions.
  mapping.disabled = true;
  await projects.reconcile();
  assert.equal(projects.tickets.size, 0);
  assert.equal(projects.rows.size, 0);
  assert.equal(station.sessions.store.sessions.get(sessionA.id)?.archived, true);
  assert.equal(station.sessions.store.sessions.get(sessionB.id)?.archived, true);
  // Re-enabling rebuilds the ticket rows from the ledger with fresh generations.
  mapping.disabled = false;
  mapping.cwd = mapped;
  await projects.reconcile();
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 4));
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
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, {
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
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_f', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1));
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_f'), undefined));
  assert.equal(station.sessions.store.sessions.get(oldId)?.archived, true);
  assert.deepEqual(removed, ['run/local/wi_f']);
  // A replan park also removes/archives; reclaim rebuilds with generation old+1.
  const lane2 = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_g', lane2, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2));
  const parked = projects.rowFor('demo', 'wi_g')!;
  const parkedSession = parked.view().sessionId!;
  const run = guard.get('wi_g');
  await guard.apply('wi_g', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, run);
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_g'), undefined));
  assert.equal(station.sessions.store.sessions.get(parkedSession)?.archived, true);
  await guard.reclaim('wi_g', async () => ({}));
  await setImmediate();
  const reopened = projects.rowFor('demo', 'wi_g')!;
  assert.ok(reopened.view().generation > parked.view().generation);
  t.mock.timers.tick(20_000);
  await setImmediate();
  await t.waitFor(() => assert.equal(
    prompts.some(prompt => prompt.includes('"kind":"run.recovered","wi":"wi_g"')), true));
  const newSession = station.sessions.store.sessions.get(reopened.view().sessionId!)!;
  assert.notEqual(reopened.view().sessionId, parkedSession);
  assert.equal(newSession.butler?.generation, reopened.view().generation);
  assert.equal(station.sessions.store.sessions.get(parkedSession)?.archived, true);
});

test('a parked ticket releases its process at round end and resumes the same session on the next wake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let guardRef: Awaited<ReturnType<typeof setup>>['guard'] | undefined;
  let park = true;
  const { guard, projects, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false }, {
    async beforeSettle() {
      if (!park || !guardRef) return;
      park = false;
      const run = guardRef.get('wi_q');
      await guardRef.apply('wi_q', { kind: 'decision', action: 'park', why: 'owner' }, run);
    },
  });
  guardRef = guard;
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_q', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1));
  const row = projects.rowFor('demo', 'wi_q')!;
  const id = row.view().sessionId!;
  await t.waitFor(() => assert.equal(station.sessions.hosts.has(id), false));
  assert.notEqual(station.sessions.store.sessions.get(id)?.archived, true);
  assert.equal(projects.rowFor('demo', 'wi_q'), row);
  await guard.apply('wi_q', { kind: 'run.resumed' });
  await setImmediate();
  t.mock.timers.tick(20_000);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 2));
  assert.equal(row.view().sessionId, id);
  assert.equal(station.sessions.hosts.has(id), true);
});

test('a failed reclaim keeps no ticket butler and a discarded ticket reopens with exactly one', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts, root } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  const ticketSessions = () => [...station.sessions.store.sessions.values()].filter(session => session.butler?.wi === 'wi_h' && !session.archived);
  await guard.open('wi_h', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length, 1));
  const old = projects.rowFor('demo', 'wi_h')!.view().sessionId!;
  assert.equal(ticketSessions().length, 1);
  await guard.apply('wi_h', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, guard.get('wi_h'));
  await t.waitFor(() => assert.equal(projects.rowFor('demo', 'wi_h'), undefined));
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
  await t.waitFor(() => assert.equal(prompts.length, 2));
  assert.equal(projects.tickets.size, 1);
  assert.equal(projects.ticketsOf('demo').length, 1);
  assert.equal(ticketSessions().length, 1);
  assert.notEqual(projects.rowFor('demo', 'wi_h')!.view().sessionId, old);
});

test('a handbook change keeps the session, runs no model turn at attach, and sends the new handbook once with the next input', async t => {
  const { row, station, prompts, root } = await setup(t, ['pi:local/small'], false, { auto_run: false });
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
  writeFileSync(join(root, '_butler', 'project.md'), '项目管家手册 新版');
  // Two restarts before any input: the change is still announced.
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
  assert.equal(prompts[1]!.split('项目管家手册 新版').length - 1, 1);
  assert.match(prompts[1]!, /after change$/);
  assert.match(book() ?? '', /^[0-9a-f]{64}$/);
  assert.notEqual(book(), oldBook);
  await row.restart();
  await admit('unchanged');
  assert.equal(row.view().sessionId, id);
  assert.match(prompts[2]!, /项目管家手册 新版/);
  assert.doesNotMatch(prompts[2]!, /手册已更新/);
  // A failed read of the project handbook is no change.
  const newBook = book();
  const read = t.mock.method(station.handbook!, 'read', async () => { throw new Error('AIHub timeout'); });
  await row.restart();
  await admit('unread');
  assert.doesNotMatch(prompts[3]!, /手册已更新/);
  assert.equal(book(), newBook);
  read.mock.restore();
  // A session stored without a hash resumes and is told once.
  delete station.sessions.store.sessions.get(id)!.butler!.book;
  await row.restart();
  await admit('no hash');
  assert.equal(row.view().sessionId, id);
  assert.match(prompts[4]!, /^手册已更新/);
  assert.equal(book(), newBook);
});

test('a failed write keeps the handbook change announced for the next input', async t => {
  let fail = false;
  const { row, station, prompts, root } = await setup(t, ['pi:local/small'], false, { auto_run: false }, { failWrite: () => fail });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const id = row.view().sessionId!;
  const book = () => station.sessions.store.sessions.get(id)?.butler?.book;
  const oldBook = book();
  writeFileSync(join(root, '_butler', 'project.md'), '项目管家手册 新版');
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

test('running-ticket mail stays out of the project migrate and resolves to the ticket butler once it is up', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, projects, station, prompts, row } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const scope = { hub: 'local', project: 'demo' };
  const projectId = row.view().sessionId!;
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_m', lane, {});
  await setImmediate();
  const first = await station.mailbox.local({ kind: 'user' }).send({
    to: 'butler:local/demo', text: 'running ticket mail', ref: { wi: 'wi_m' }, scope,
  });
  assert.equal(first.to, 'butler:local/demo');
  await station.mailbox.migrate(scope, { session: projectId, generation: 1 });
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('butler:local/demo', { unread: true }))
    .some(message => message.text === 'running ticket mail'), true);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox(`session:${projectId}`))
    .some(message => message.text === 'running ticket mail'), false);
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.length >= 1, true));
  const ticketId = projects.rowFor('demo', 'wi_m')!.view().sessionId!;
  assert.ok(ticketId);
  assert.equal(projects.rowFor('demo', 'wi_m')!.view().wi, 'wi_m');
  await t.waitFor(() => assert.equal((station.sessions.store.sessions.get(ticketId)?.butler?.wi), 'wi_m'));
  const ticketBox = station.mailbox.for({ kind: 'butler', wi: 'wi_m' }, scope);
  const report = await ticketBox.send('butler:local/demo', 'butler:local/demo', { text: 'ticket report', ref: { wi: 'wi_m' } });
  assert.equal((await station.mailbox.message(scope, report.id))?.to, `session:${projectId}`);
  const note = await station.mailbox.for({ kind: 'butler' }, scope).send(
    'butler:local/demo', 'butler:local/demo', { text: 'acceptance note', ref: { wi: 'wi_m' } });
  assert.equal((await station.mailbox.message(scope, note.id))?.to, `session:${ticketId}`);
  const localReport = await station.mailbox.local({ kind: 'butler', address: `session:${ticketId}` }).send({
    to: 'butler:local/demo', text: 'local ticket report', ref: { wi: 'wi_m' }, scope,
  });
  assert.equal((await station.mailbox.message(scope, localReport.id))?.to, `session:${projectId}`);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox('butler:local/demo', { unread: true })).length, 0);
  assert.equal((await station.mailbox.for({ kind: 'user' }, scope).inbox(`session:${ticketId}`))
    .some(message => message.text === 'running ticket mail'), true);
  const second = await station.mailbox.local({ kind: 'user' }).send({
    to: 'butler:local/demo', text: 'second ticket mail', ref: { wi: 'wi_m' }, scope,
  });
  assert.equal(second.to, `session:${ticketId}`);
  await guard.open('wi_r', lane, {});
  const parked = guard.get('wi_r');
  await guard.apply('wi_r', { kind: 'decision', action: 'park', why: 'replan: changed', target: 'work' }, parked);
  const draft = await station.mailbox.local({ kind: 'user' }).send({
    to: 'butler:local/demo', text: 'draft mail', ref: { wi: 'wi_r' }, scope,
  });
  assert.equal(draft.to, `session:${projectId}`);
});

test('ticket butler opening preface carries the member address book from the real member file', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { guard, station, prompts } = await setup(t, ['pi:local/small'], false, { auto_run: false });
  t.mock.method(station.sessions, 'contextUsage', () => undefined);
  const lane = { project: 'demo', header: { lane: 'lane', steps: [{ id: 'work', run: 'session', brief: 'work.md' }] } };
  await guard.open('wi_m', lane, {});
  await setImmediate();
  t.mock.timers.tick(0);
  await setImmediate();
  await t.waitFor(() => assert.equal(prompts.some(prompt => prompt.includes('## 地址簿')), true));
  const members = guard.members('wi_m');
  const prompt = prompts.find(text => text.includes('## 地址簿'))!;
  assert.ok(prompt.includes(`| work | agent:${members.agents.work}@localhost | work |`), prompt);
  assert.ok(prompt.includes(`| butler | agent:${members.butler}@localhost | 票管家 |`), prompt);
  assert.match(prompt, /票管家手册/);
});
