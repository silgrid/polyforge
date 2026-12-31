// carries: apps/station/src/production.ts apps/station/src/faces/execution.ts packages/execution/src/station/laneclaim.ts packages/execution/src/station/connect.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LanePin } from '@polyforge/contract';
import { readConfig } from '@polyforge/settings/host';
import { formatLane, type Run } from '@polyforge/workflow/host';
import { recordingHub } from '../../../test/ts/hub.mts';
import { parseEngineArgs } from '../src/engine/index.ts';
import { production } from '../src/production.ts';
import { eventually } from '../../../test/fixtures/teardown.ts';
import type { Connection } from '@polyforge/execution';
import { letGo } from './engine/let-go.ts';

const T = { timeout: 60_000 };
type Item = { id: string; status: string; bundle_name: string; project: string; lane_pin?: LanePin };

const header = (lane: string) => formatLane({ format: 1, lane, summary: 'fixture', acceptance: 'none',
  steps: [{ id: 'work', run: 'session', brief: 'work.md' }, { id: 'review', run: 'session', brief: 'work.md' }] }, 'body');

async function host(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'workflows-global-'));
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  const factory = join(root, 'package/workflows'), custom = join(root, 'data/custom-workflows');
  const items = new Map<string, Item>();
  const hubs = ['default', 'two'];
  let config = '[host]\nmax_jobs = 8\n';
  for (const name of hubs) {
    const hub = await recordingHub(t, ({ uri, body }) => {
      const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
      const item = items.get(/\/work-items\/([^/?]+)/.exec(uri)?.[1] ?? '');
      if (item && uri.endsWith('/claim')) {
        Object.assign(item, { status: 'running', lane_pin: JSON.parse(body.toString()).lane_pin });
        return json({ claim: { repos: [] }, work_item: item });
      }
      if (item && uri.endsWith('/session-end')) { item.status = JSON.parse(body.toString()).status; return json({}); }
      if (uri.endsWith('/session-verify')) return json({ matches: item?.status === 'running', status: item?.status });
      if (item) return json(item);
      return json({ items: [], machines: [], repos: [] });
    });
    await mkdir(join(root, name));
    config += `[hub.${name}]\nserver = "${hub.url}"\napi_key = "fixture"\n[workspace."${join(root, name)}"]\nname = "${name}"\nproject.p-${name}.hub = "${name}"\n`;
  }
  await writeFile(join(root, 'config.toml'), config, { mode: 0o600 });
  const ship = async (text: string) => {
    await mkdir(join(factory, 'sample'), { recursive: true });
    await writeFile(join(factory, 'sample/LANE.md'), header('sample'));
    await writeFile(join(factory, 'sample/work.md'), text);
  };
  await ship('first');
  const launch = parseEngineArgs(['--config', join(root, 'config.toml'), '--workflows-dir', factory, '--data-dir', join(root, 'data'),
    '--socket', join(root, 'station.sock'), '--machine-id', 'fixture', '--git-remote-base', root, '--heartbeat-every', '0']);
  const logs: string[] = [];
  let station: ReturnType<typeof production> | undefined, origin = '', cookie = '';
  async function start() {
    const settings = readConfig({ PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: 'http://127.0.0.1',
      PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: root });
    station = production(settings, launch, { env, home: root, cwd: root, log: line => logs.push(line) });
    await station.start();
    assert.ok(station.engine(), logs.join('\n'));
    await new Promise<void>(resolve => station!.server.listen(0, '127.0.0.1', resolve));
    settings.origin.port = String((station.server.address() as { port: number }).port);
    origin = settings.origin.origin;
    const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ password: 'fixture' }) });
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  }
  t.after(async () => { await station?.close(); await rm(root, { recursive: true, force: true }); });
  async function page(method: string, path: string, body?: unknown) {
    const response = await fetch(origin + path, { method, headers: { cookie, origin, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const answer = await response.json() as Record<string, any>;
    assert.equal(response.status, 200, `${method} ${path}: ${JSON.stringify(answer)}`);
    return answer;
  }
  async function call(hub: string, path: string, body: object) {
    const reply = await station!.engine()!.router.dispatch({ method: 'POST', path, body: Buffer.from(JSON.stringify(body)) }, { kind: 'user', profile: hub });
    const answer = JSON.parse(Buffer.from(reply.body).toString());
    assert.equal(reply.status, 200, `${path}: ${answer.detail ?? ''}`);
    return answer;
  }
  const lane = (hub: string, wi: string) => join(root, 'data/cells', hub, 'capsules', wi, 'lane');
  async function run(hub: string, wi: string, bundle: string) {
    const item = items.get(wi) ?? { id: wi, project: `p-${hub}`, slug: `p-${hub}#1`, seq: 1, goal: 'test', bundle_name: bundle, status: '' };
    item.status = 'ready';
    if (!items.has(wi)) execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(root, `${wi}.git`)], { env });
    items.set(wi, item);
    await call(hub, `/jobs/${wi}/claim`, {});
    const { step, round } = await station!.services.hub(hub).tools.call({ kind: 'user' }, '/run/start', { wi }) as Run;
    return { pin: items.get(wi)!.lane_pin!, brief: await readFile(join(lane(hub, wi), 'work.md'), 'utf8'), expect: { step, round } };
  }
  return { root, custom, hubs, ship, start, page, run, lane, items,
    listed: async () => (await page('GET', '/api/lanes')).lanes as { name: string; hash: string; builtin: boolean }[],
    async restart() { await station!.close(); await start(); },
    async toDraft(hub: string, wi: string, expect: object) {
      await call(hub, '/run/decide', { wi, action: 'park', why: 'replan: more to do', question: 'Replan?', expect });
      assert.equal(items.get(wi)!.status, 'draft');
    },
    async stop(hub: string, wi: string, expect: object) {
      await call(hub, '/run/decide', { wi, action: 'park', why: 'engine: disk full', question: 'Is there room?', expect });
      await letGo(station!.services.hub(hub) as Connection, wi);
      assert.equal(items.get(wi)!.status, 'parked');
    },
    async answer(hub: string, wi: string) {
      items.get(wi)!.status = 'ready';
      const said = { answer_text: 'go on', answered_by: 'usr_root' }, { wake } = await call(hub, `/jobs/${wi}/answer`, said);
      await call(hub, `/jobs/${wi}/answer`, { ...said, wake });
      await eventually(async () => assert.equal((await call(hub, '/run/show', { wi })).status, 'active', logs.at(-1)), 10_000);
      return { pin: items.get(wi)!.lane_pin!, brief: await readFile(join(lane(hub, wi), 'work.md'), 'utf8') };
    } };
}

test('AC1: projects of two workspaces and two AIHubs see one set; a new custom workflow runs in both on the same content', T, async t => {
  const f = await host(t);
  await f.start();
  assert.deepEqual((await f.listed()).map(row => [row.name, row.builtin]), [['sample', true]]);
  const copy = await f.page('POST', '/api/lanes/copies', { kind: 'new', name: 'mine' });
  await f.page('PUT', `/api/lanes/copies/${copy.id}`, { path: 'LANE.md', content: header('mine') });
  await f.page('PUT', `/api/lanes/copies/${copy.id}`, { path: 'work.md', content: 'my step' });
  const saved = await f.page('POST', `/api/lanes/copies/${copy.id}/save`, {});
  assert.deepEqual((await f.listed()).map(row => [row.name, row.builtin]), [['mine', false], ['sample', true]]);
  for (const hub of f.hubs) {
    const { pin, brief } = await f.run(hub, `wi_${hub}`, 'mine');
    assert.deepEqual([pin, brief], [{ name: 'mine', source: 'workspace', hash: saved.hash }, 'my step'], hub);
    assert.equal(existsSync(join(f.root, hub, '.polyforge/workflows')), false, hub);
  }
  assert.equal(existsSync(join(f.custom, 'mine/LANE.md')), true);
});

test('AC2: after a new host package the list and new claims are the new built-in; claimed tickets keep theirs, with or without their frozen lane', T, async t => {
  const f = await host(t);
  await f.start();
  const [before] = await f.listed();
  for (const wi of ['wi_kept', 'wi_gone']) {
    const old = await f.run('default', wi, 'sample');
    assert.deepEqual([old.pin.hash, old.brief], [before!.hash, 'first']);
    await f.toDraft('default', wi, old.expect);
  }
  await f.ship('second');
  await f.restart();
  const [after] = await f.listed();
  assert.notEqual(after!.hash, before!.hash);
  const fresh = await f.run('two', 'wi_new', 'sample');
  assert.deepEqual([fresh.pin.hash, fresh.brief], [after!.hash, 'second']);
  await rm(f.lane('default', 'wi_gone'), { recursive: true });
  for (const wi of ['wi_kept', 'wi_gone']) {
    const again = await f.run('default', wi, 'sample');
    assert.deepEqual([again.pin.hash, again.brief], [before!.hash, 'first'], wi);
  }
});

test('AC2: a ticket claimed before the upgrade that stopped for its owner goes on with its own lane once answered', T, async t => {
  const f = await host(t);
  await f.start();
  const old = await f.run('default', 'wi_stop', 'sample');
  await f.stop('default', 'wi_stop', old.expect);
  await f.ship('second');
  await rm(join(f.custom, '_versions'), { recursive: true });
  await f.restart();
  const again = await f.answer('default', 'wi_stop');
  assert.deepEqual([again.pin.hash, again.brief], [old.pin.hash, 'first']);
});

test('claimed tickets keep their pinned built-in or local version across local save, overwrite and returning to official, while new claims use the active one', T, async t => {
  const f = await host(t);
  await f.start();
  const [official] = await f.listed();

  const claimedOfficial = await f.run('default', 'wi_orig', 'sample');
  const claimedOfficialGone = await f.run('default', 'wi_orig_gone', 'sample');
  assert.deepEqual([claimedOfficial.pin.hash, claimedOfficial.brief], [official!.hash, 'first']);
  await f.toDraft('default', 'wi_orig', claimedOfficial.expect);
  await f.toDraft('default', 'wi_orig_gone', claimedOfficialGone.expect);

  const edit = await f.page('POST', '/api/lanes/copies', { kind: 'edit', name: 'sample' });
  await f.page('PUT', `/api/lanes/copies/${edit.id}`, { path: 'work.md', content: 'local v1' });
  const savedV1 = await f.page('POST', `/api/lanes/copies/${edit.id}/save`, {});
  const claimedV1 = await f.run('default', 'wi_v1', 'sample');
  const claimedV1Gone = await f.run('default', 'wi_v1_gone', 'sample');
  assert.deepEqual([claimedV1.pin.source, claimedV1.pin.hash, claimedV1.brief], ['workspace', savedV1.hash, 'local v1']);
  await f.stop('default', 'wi_v1', claimedV1.expect);
  await f.toDraft('default', 'wi_v1_gone', claimedV1Gone.expect);

  await f.page('PUT', `/api/lanes/copies/${edit.id}`, { path: 'work.md', content: 'local v1 overwritten' });
  const overwritten = await f.page('POST', `/api/lanes/copies/${edit.id}/save`, { overwrite: true });
  assert.equal(overwritten.versionLabel, savedV1.versionLabel);
  const claimedOverwritten = await f.run('two', 'wi_over', 'sample');
  assert.deepEqual([claimedOverwritten.pin.source, claimedOverwritten.pin.hash, claimedOverwritten.brief], ['workspace', overwritten.hash, 'local v1 overwritten']);

  await f.page('POST', '/api/lanes/versions/use', { name: 'sample' });
  const claimedBack = await f.run('two', 'wi_back', 'sample');
  assert.deepEqual([claimedBack.pin.source, claimedBack.pin.hash, claimedBack.brief], ['factory', official!.hash, 'first']);

  await rm(f.lane('default', 'wi_orig_gone'), { recursive: true });
  await rm(f.lane('default', 'wi_v1_gone'), { recursive: true });
  const resumedOfficial = await f.run('default', 'wi_orig', 'sample');
  const resumedOfficialGone = await f.run('default', 'wi_orig_gone', 'sample');
  const resumedV1 = await f.answer('default', 'wi_v1');
  const resumedV1Gone = await f.run('default', 'wi_v1_gone', 'sample');
  assert.deepEqual([resumedOfficial.pin.hash, resumedOfficial.brief], [official!.hash, 'first']);
  assert.deepEqual([resumedOfficialGone.pin.hash, resumedOfficialGone.brief], [official!.hash, 'first']);
  assert.deepEqual([resumedV1.pin.hash, resumedV1.brief], [savedV1.hash, 'local v1']);
  assert.deepEqual([resumedV1Gone.pin.hash, resumedV1Gone.brief], [savedV1.hash, 'local v1']);
});
