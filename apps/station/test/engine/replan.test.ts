import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatLane, type Run } from '@polyforge/workflow/host';
import { recordingHub } from '../../../../test/ts/hub.mts';
import { createEngine, parseEngineArgs } from '../../src/engine/index.ts';
import { headless } from './headless.ts';

test('a replan releases only its claim and a fresh claim keeps the original decision', async t => {
  const root = await mkdtemp(join(tmpdir(), 'draft-'));
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' };
  const wi = 'wi_local', why = 'replan: acceptance changed';
  const item = { id: wi, project: 'demo', slug: 'demo#1', seq: 1, goal: 'test', bundle_name: 'sample', status: 'ready' };
  const claims = new Set<string>();
  const closes: { status: string; note: string }[] = [];
  const hub = await recordingHub(t, ({ uri, body }) => {
    const json = (data: unknown) => ({ status: 200, body: JSON.stringify(data) });
    const req = body.length ? JSON.parse(body.toString()) : {};
    if (uri.endsWith('/claim')) {
      claims.add(req.session_id);
      item.status = 'running';
      return json({ claim: { repos: [] }, work_item: { ...item, lane_pin: req.lane_pin } });
    }
    if (uri.endsWith('/session-end')) {
      item.status = req.status;
      closes.push({ status: req.status, note: req.note });
      return json({});
    }
    if (uri.endsWith('/session-verify')) return json({ matches: item.status === 'running', status: item.status });
    if (uri.includes('/work-items/')) return json(item);
    return json({ items: [], machines: [], repos: [] });
  });
  const factory = join(root, 'lanes'), config = join(root, 'config.toml');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', join(root, `${wi}.git`)], { env });
  await mkdir(join(factory, 'sample'), { recursive: true });
  await writeFile(join(factory, 'sample', 'LANE.md'), formatLane({ format: 1, lane: 'sample', summary: 'fixture', acceptance: 'none',
    steps: [{ id: 'work', run: 'session', brief: 'work.md' }, { id: 'review', run: 'session', brief: 'review.md' }] }, 'body'));
  await writeFile(join(factory, 'sample', 'work.md'), 'step');
  await writeFile(join(factory, 'sample', 'review.md'), 'review');
  await writeFile(config, `[hub.default]\nserver = "${hub.url}"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
  const launch = parseEngineArgs(['--config', config, '--server', hub.url, '--api-key', 'fixture', '--socket', join(root, 'station.sock'),
    '--machine-id', 'fixture', '--data-dir', join(root, 'data'), '--workflows-dir', factory, '--git-remote-base', root, '--heartbeat-every', '0',
    '--pi-bin', '/nonexistent/pi']);
  const opts = { cwd: root, home: root, env, log() {} };
  let services!: ReturnType<typeof headless>;
  const start = () => createEngine(launch, opts, services = headless(launch, opts));
  const run = () => services.hub('default').tools.call({ kind: 'user' }, '/run/start', { wi }) as Promise<Run>;
  let engine = await start();
  t.after(async () => { await engine.shutdown('test'); await rm(root, { recursive: true, force: true }); });
  await engine.start();
  async function call(path: string, args = {}) {
    const response = await engine.router.dispatch({ method: 'POST', path, body: Buffer.from(JSON.stringify({ wi, ...args })) }, { kind: 'user', profile: 'default' });
    const value = JSON.parse(Buffer.from(response.body).toString());
    assert.equal(response.status, 200, `${path}: ${value.detail ?? ''}`);
    return value;
  }
  const { step, round } = await run();
  const capsules = join(root, 'data/cells/default/capsules');
  const intent = join(capsules, '.claims', wi);
  const pending = await readFile(intent);
  const frozenGoal = () => readFile(join(capsules, wi, 'work-item.goal'), 'utf8');
  assert.equal(await frozenGoal(), item.goal);
  item.goal = 'revised goal';
  await call('/run/decide', { action: 'park', why, question: 'Replan?', expect: { step, round } });
  assert.deepEqual(closes, [{ status: 'draft', note: why }]);
  assert.ok(!existsSync(intent));
  const ledger = () => readFile(join(capsules, wi, 'ledger.jsonl'), 'utf8');
  const evidence = await ledger();
  assert.ok(evidence.includes(why));

  await engine.shutdown('test');
  await writeFile(intent, pending, { mode: 0o600 });
  engine = await start();
  await engine.start();
  assert.ok(!existsSync(intent));
  assert.equal(await ledger(), evidence);
  assert.equal(closes.length, 1);
  item.status = 'ready';
  await call(`/jobs/${wi}/claim`);
  const next = await run();
  assert.equal(next.status, 'active');
  assert.equal(next.step, 'work');
  assert.equal(await frozenGoal(), item.goal);
  assert.equal(claims.size, 2);
  assert.ok((await ledger()).startsWith(evidence));
  assert.equal(closes.length, 1);
});
