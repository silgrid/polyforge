// carries: packages/workflow/src/engine/index.ts packages/workflow/src/model/run.ts packages/execution/src/lane-registry.ts packages/execution/src/guard/store.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as host from '@polyforge/workflow/host';
import * as main from '@polyforge/workflow';
import * as model from '@polyforge/workflow/model';
import { build } from 'esbuild';
import * as oldMembers from '../src/guard/members.ts';
import * as oldModel from '../src/guard/model.ts';
import * as oldSlots from '../src/guard/slots.ts';
import { Store } from '../src/guard/store.ts';
import * as execution from '../src/index.ts';
import { laneRegistry } from '../src/lane-registry.ts';
import * as executionModel from '../src/model/index.ts';

type Sample = { wi: string; ledger: string[]; members: string; override?: string; states: Record<string, unknown>[] };

const workflowDir = join(import.meta.dirname, '../../workflow');
const samples = readFileSync(join(import.meta.dirname, 'engine-base/old-ledgers.json'), 'utf8');

function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'engine-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function oldTickets(t: TestContext) {
  const root = temp(t);
  const tickets = (JSON.parse(samples.replaceAll('{root}', root)) as Sample[]).map(({ states, ...ticket }) =>
    ({ ...ticket, states: states.map(state => ({ lane: states[0].lane, ...state })) }));
  for (const name of ['.members', '.overrides', ...tickets.map(ticket => ticket.wi)]) mkdirSync(join(root, name));
  for (const { wi, ledger, members, override } of tickets) {
    writeFileSync(join(root, wi, 'ledger.jsonl'), ledger.join('\n') + '\n');
    writeFileSync(join(root, '.members', `${wi}.json`), members);
    if (override) writeFileSync(join(root, '.overrides', wi), override);
  }
  return { root, tickets };
}

test('ledgers written before the move are read and projected as they were then', t => {
  const { root, tickets } = oldTickets(t);
  const store = new host.Store(root, wi => join(root, wi));
  for (const { wi, ledger, members, override, states } of tickets) {
    let run: model.Run | undefined;
    const entries = store.ledger(wi);
    assert.equal(entries.length, ledger.length);
    for (const [n, entry] of entries.entries()) {
      run = model.project(wi, run, entry);
      assert.deepEqual(run, states[n], `${wi} after entry ${n + 1}`);
    }
    assert.deepEqual(new host.MemberStore(root).read(wi), JSON.parse(members));
    assert.deepEqual(store.pending(wi), override && JSON.parse(override));

    for (const line of ledger) store.append(`${wi}-again`, JSON.parse(line));
    assert.equal(readFileSync(join(root, `${wi}-again`, 'ledger.jsonl'), 'utf8'), ledger.join('\n') + '\n');
    const again = store.ledger(`${wi}-again`).reduce<model.Run | undefined>((run, entry) => model.project(wi, run, entry), undefined);
    assert.deepEqual({ ...again, lane: undefined }, { ...states.at(-1), lane: undefined });
  }
});

test('the Guard takes over tickets written before the move', async t => {
  const { root, tickets } = oldTickets(t);
  const guard = new execution.Guard({ root, hub: 'fixture', stepTimeoutMs: 60000, slots: new execution.Slots({ job: 1, task: 1, heavy: 1 }),
    bus: { publish() {} }, stop: async () => {}, sessionMessages: () => [1], pendingwrites: { enqueue: async () => {} } });
  t.after(() => guard.close());
  await guard.recover();
  for (const { wi, states } of tickets) assert.deepEqual(guard.get(wi), states.at(-1));
  assert.deepEqual(guard.pendingSettings(guard.get('redrafted'))?.settings, { model: 'four' });
});

test('a ticket ledger still names the repos in the capsule its link points at', t => {
  const { root, tickets: [{ wi }] } = oldTickets(t), away = temp(t);
  writeFileSync(join(away, 'ledger.jsonl'), readFileSync(join(root, wi, 'ledger.jsonl')));
  symlinkSync(away, join(root, 'linked'));
  const [{ change }] = new Store(root).ledger('linked');
  assert.ok(change.kind === 'run.opened');
  assert.deepEqual(change.lane.repos, [{ name: 'web', dir: join(away, 'repos/web'), branch: 'main' }]);
});

test('the old entries give the very objects of the new place', () => {
  const { ticketOpen, ...sameNames } = { ...oldModel, ...executionModel };
  assert.equal(ticketOpen, model.runOpen);
  for (const [name, value] of Object.entries(sameNames)) {
    for (const place of [model, main, host, execution]) assert.equal((place as Record<string, unknown>)[name], value, name);
  }
  for (const [name, value] of Object.entries({ ...oldMembers, ...oldSlots })) {
    for (const place of [host, execution]) assert.equal((place as Record<string, unknown>)[name], value, name);
  }
  assert.deepEqual(Object.keys(oldModel).sort(), ['project', 'returnedToDraft', 'scriptEnd', 'startsOf', 'startsStep', 'stoodAt', 'ticketOpen']);
  assert.deepEqual([...Object.keys(oldMembers), ...Object.keys(oldSlots)].sort(), ['Gate', 'MemberStore', 'Slots', 'ledgerTakesOver',
    'locateSession', 'memberIndex', 'memberSteps', 'previousSession', 'recoverWoken']);
  assert.equal(Object.getPrototypeOf(Store), host.Store);
});

test('both models build for a browser, and only the host entry gives the engine', async () => {
  for (const entry of ['@polyforge/workflow/model', '@polyforge/execution/model']) {
    const { metafile } = await build({ stdin: { contents: `export * from '${entry}'`, resolveDir: import.meta.dirname }, bundle: true,
      platform: 'browser', format: 'esm', write: false, metafile: true, logLevel: 'silent' });
    const inputs = Object.keys(metafile.inputs);
    assert.ok(inputs.some(path => path.endsWith('workflow/src/model/run.ts')), entry);
    assert.deepEqual(inputs.filter(path => /workflow\/(index\.ts|src\/(engine|service)\/)|execution\/src\/(?!model\/)/.test(path)), [], entry);
  }
  for (const name of ['Store', 'MemberStore', 'Slots']) {
    assert.ok(name in host);
    for (const place of [main, model, executionModel]) assert.ok(!(name in place), name);
  }
});

test('the workflow package leans on nothing about tickets, AIHub or workspaces', () => {
  const { dependencies } = JSON.parse(readFileSync(join(workflowDir, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(dependencies).sort(), ['@polyforge/contract', '@polyforge/events', '@polyforge/kernel', 'yaml']);
  const files = readdirSync(join(workflowDir, 'src'), { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.ts'));
  assert.ok(files.includes(join('engine', 'store.ts')));
  for (const path of files) {
    const source = readFileSync(join(workflowDir, 'src', path), 'utf8');
    assert.doesNotMatch(source, /@polyforge\/(?!contract\b|events\b|kernel\b)|\/api\/v1\/workflows|doRaw/, path);
  }
  assert.ok(!('laneRegistry' in host));
});

test('a pinned lane is read from the registry the caller hands in, and only when the pin asks for one', async t => {
  const dir = temp(t), roots = { factory: join(dir, 'factory'), custom: join(dir, 'custom') };
  mkdirSync(roots.factory);
  const files = { 'LANE.md': '---\nformat: 1\nlane: tiny\nsummary: tiny\nsteps: [{ id: work, run: session, brief: steps/work.md }]\n---\nTiny.\n', 'steps/work.md': 'work\n' };
  const asked: string[] = [];
  const hub = { async doRaw(method: string, path: string) { asked.push(`${method} ${path}`); return Buffer.from(JSON.stringify(files)); } };
  assert.deepEqual(await laneRegistry(hub).archive('tiny', 3), files);
  assert.deepEqual(asked, ['GET /api/v1/workflows/tiny/versions/3']);
  await assert.rejects(laneRegistry({ doRaw: async () => null }).archive('tiny', 3), /AIHub 注册表无响应/);

  let opened = 0;
  const source = { laneRoots: async () => roots, registry: async () => { opened++; return laneRegistry(hub); } };
  const pin = { source: 'registry' as const, name: 'tiny', version: 4, hash: host.contentHash(files) };
  assert.equal((await host.laneOf(source, 'tiny', pin))?.lane, 'tiny');
  assert.deepEqual([opened, asked.at(-1)], [1, 'GET /api/v1/workflows/tiny/versions/4']);
  assert.equal(await host.laneOf({ laneRoots: source.laneRoots }, 'tiny', pin), null);
  assert.equal(await host.laneOf({ ...source, registry: async () => { throw new Error('no AIHub'); } }, 'tiny', pin), null);
  assert.equal(await host.laneOf(source, 'tiny'), null);
  assert.equal(await host.laneOf(source, 'tiny', { ...pin, source: 'workspace', version: 0 }), null);
  assert.deepEqual([opened, asked.length], [1, 2]);
});
