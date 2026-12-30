// carries: apps/station/src/engine/{runs,status}.ts, packages/execution/src/station/{connect,completion}.ts, packages/execution/src/tools/{start,project}.ts, packages/session/src/runtime/proc/stepenv.ts, packages/workflow/src/engine/script.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { formatLane, type Run } from '@polyforge/workflow/host';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from './headless.ts';
import { decide, world } from './run-world.ts';

const T = { timeout: 120_000 };
const secrets = { PF_STATION_PASSWORD: 'host-secret', PF_STEP_TOKEN: 'old-token', LEAKED_KEY: 'hub-secret', PF_WI_ID: 'another' };
const header = { format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none', params: { since: 'monday' }, done: [{ handoff: 'count' }],
  steps: [{ id: 'plain', run: 'scripts/work.ts', budget: '1m' }, { id: 'kept', run: 'scripts/work.ts', budget: '1m', interrupt: 'never', owes: [{ handoff: 'count' }] }] };
const files = { 'LANE.md': formatLane(header as Parameters<typeof formatLane>[0], 'body'),
  'scripts/work.ts': `import { existsSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
    export default async ({ params, dir, workspace, last, context }) => {
      writeFileSync(join(dir, 'artifacts', 'env.json'), JSON.stringify(process.env));
      while (!existsSync(join(dir, 'artifacts', 'go'))) await new Promise(resolve => setTimeout(resolve, 10));
      return { status: 'done', text: [params.since, workspace, last?.step, context].join('|'), fields: { count: 3 } };
    };` };
const go = (dir: string) => writeFileSync(join(dir, 'artifacts', 'go'), '');
const started = (dir: string) => eventually(() => assert.ok(existsSync(join(dir, 'artifacts', 'env.json'))));
function clean(dir: string, wi: string) {
  const env = JSON.parse(readFileSync(join(dir, 'artifacts', 'env.json'), 'utf8')) as Record<string, string>;
  assert.deepEqual(Object.keys(env).filter(name => /^(PF_|POLYFORGE_)|KEY|TOKEN|PASSWORD/.test(name)).sort(), ['PF_DAEMON_ID', 'PF_WI_ID']);
  assert.equal(env.PF_WI_ID, wi);
  assert.match(env.TMPDIR!, /./);
  assert.ok(!Object.values(env).some(value => ['host-secret', 'old-token', 'hub-secret'].includes(value)));
}

test('a run without a ticket goes through its scripts, and only one that must not be cut keeps the host', T, async t => {
  const w = await world(t, 'sample', files, secrets), wi = 'run_1';
  const pause = async () => {
    const { idle, busyCells } = JSON.parse(await w.ok(undefined, '--json', 'pause', '--host'));
    await w.ok(undefined, 'resume', '--host');
    return { idle, busyCells };
  };
  await w.ok(await w.session(), 'workflow', 'start', 'sample');
  const { dir } = await w.show(wi);
  await w.turn(wi, 'run.opened', it => w.ok(it, 'agent', 'start', '--role', 'step', wi, 'plain', '--context', 'briefly'));
  await started(dir);
  clean(dir, wi);
  assert.deepEqual(await pause(), { idle: true, busyCells: [] });
  go(dir);
  const told = await w.turn(wi, 'tool.done', async it => {
    await rm(join(dir, 'artifacts', 'go'));
    await w.ok(it, 'agent', 'start', '--role', 'step', wi, 'kept');
    await eventually(async () => assert.deepEqual(await pause(), { idle: false, busyCells: ['@runs'] }));
    go(dir);
    await eventually(async () => assert.deepEqual(await pause(), { idle: true, busyCells: [] }));
  });
  assert.match(told, new RegExp(`"reason":"monday\\|${w.ws}\\|\\|briefly"`));
  const text = await w.turn(wi, 'tool.done', decide(w, wi, '--done', '--why', 'all there'));
  assert.match(text, new RegExp(`"reason":"monday\\|${w.ws}\\|plain\\|"`));
  assert.equal((await w.show(wi)).state, 'done');
});

test('a ticket goes through its scripts: stopping it ends one, and its closing and its summary name them', T, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-script-step-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), factory = join(root, 'lanes'), remote = join(root, 'remote'), config = join(root, 'config.toml');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch', 'main', join(remote, 'wi_local.git')], { env: { HOME: root, PATH: process.env.PATH } });
  await mkdir(join(factory, 'sample', 'scripts'), { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(factory, 'sample', path), text);
  const item = { id: 'wi_local', project: 'demo', slug: 'demo#1', bundle_name: 'sample', seq: 1, status: 'ready', goal: 'test', attrs: {} as Record<string, unknown> };
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
    if (uri.includes('/ready-queue')) return json({ items: [{ ...item }] });
    if (uri.endsWith('/claim')) return json({ claim: { repos: [] }, work_item: { ...item, lane_pin: JSON.parse(body.toString()).lane_pin } });
    if (uri.endsWith('/attrs')) {
      const { key, value } = JSON.parse(body.toString());
      item.attrs[key] = value;
    }
    if (uri.includes('/work-items/') && !uri.endsWith('/session-end')) return json(item);
    return json({ items: [], machines: [], notes: [], followups: [] });
  });
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\napi_key = "hub-secret"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--git-remote-base', remote,
    '--server', hub.url, '--api-key', 'hub-secret', '--machine-id', basename(root), '--heartbeat-every', '0']);
  const from = { env: { HOME: home, PATH: process.env.PATH, ...secrets }, home, cwd: root, log() {} };
  const services = headless(launch, from), engine = await createEngine(launch, from, services);
  later(t, () => engine.shutdown('test'));
  await engine.start();
  const call = async (path: string, body?: unknown, profile = 'default') => {
    const res = await engine.router.dispatch({ method: body ? 'POST' : 'GET', path, body: body ? Buffer.from(JSON.stringify(body)) : null }, { kind: 'user', profile });
    const doc = JSON.parse(Buffer.from(res.body).toString() || '{}');
    assert.equal(res.status, 200, `${path}: ${doc.detail ?? ''}`);
    return doc;
  };
  const wi = item.id, { capsule_path: dir } = await call(`/jobs/${encodeURIComponent(item.slug)}/claim`, {});
  const { lane } = await services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi: item.id }) as Run & { lane: { header: { steps: object[] } } };
  assert.deepEqual(lane.header.steps.map((step: object) => 'script' in step && [step.script, (step as { run?: string }).run]), Array(2).fill(['scripts/work.ts', 'tool:script']));
  const begin = (step: string, context?: string) => call('/agent/start', { role: 'step', wi, step, context });
  const rest = () => eventually(async () => assert.equal((await call('/run/show', { wi })).awaiting, 'butler'));

  assert.deepEqual(await begin('plain'), { step: 'plain', round: 1 });
  await started(dir);
  clean(dir, wi);
  assert.equal((await call('/run/stop', { wi })).awaiting, 'butler');
  assert.equal((await call('/run/show', { wi })).handoff.status, 'fail');
  go(dir);
  await begin('kept', 'briefly');
  await rest();
  const { handoff } = await call('/run/show', { wi });
  assert.deepEqual([handoff.body, handoff.header], [`monday|${root}|plain|briefly`, { count: '3' }]);
  await call('/run/wrap', { wi });
  const sent = (end: string) => hub.seen.filter(({ uri }) => uri.endsWith(end)).map(({ body }) => JSON.parse(body.toString()));
  assert.equal(sent('/attrs').find(({ key }) => key === 'wrap_report').value.summary, handoff.body);
  const { step, round } = await call('/run/show', { wi });
  await call('/run/decide', { wi, action: 'done', why: 'all there', expect: { step, round } });
  await eventually(() => assert.equal(sent('/run-summary').length, 1));
  const { summary } = sent('/run-summary')[0];
  assert.deepEqual(summary.steps.map(({ step, round, status }: Record<string, unknown>) => [step, round, status]), [['plain', 1, 'fail'], ['kept', 2, 'done']]);
});
