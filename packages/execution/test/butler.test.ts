// The butler supervisor (butler.ts) against fake sessions: one session per mapped project, the restart backoff, the
// handover into the next generation, the heartbeat prompt, and the /api/butler routes.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { candidatePicks, createButler, installedButlerFiles } from '../src/butler.ts';
import { buildOfficialSet, OfficialFile, syncInstalled } from '@polyforge/pf-core/workflow';
import type { ButlerDeps } from '../src/butler.ts';
import type { SessionHost } from '../../../apps/workstation/service/host.ts';
import type { ButlerSessionKey, Harness, Session } from '../../../apps/workstation/service/store.ts';
import type { Pair } from '../../../apps/workstation/service/workspace-index.ts';

type Listener = (event: Record<string, unknown>) => void;

class FakeHost {
  prompts: string[] = [];
  delivered: string[] = [];
  running = false;
  runtime: 'none' | 'ready' = 'none';
  refuse = false;
  listeners = new Set<Listener>();
  exits = new Set<() => void>();
  subscribe(listener: Listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  watchExit(listener: () => void) { this.exits.add(listener); return () => this.exits.delete(listener); }
  prompt(text: string) {
    if (this.refuse) throw new Error('Could not start the session runtime.');
    this.prompts.push(text);
    this.runtime = 'ready';
  }
  async deliver(text: string) { this.delivered.push(text); }
  status() { return { running: this.running }; }
  get held() { return false; }
  debug() { return { runtime: this.runtime }; }
  emit(event: Record<string, unknown>) { for (const listener of this.listeners) listener(event); }
  exit() { this.runtime = 'none'; for (const listener of this.exits) listener(); }
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

function fixture(t: TestContext, options: { chain?: string[] | null; pairs?: Pair[]; now?: () => number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'butler-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = join(root, 'bundle', '_butler');
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, 'handbook.md'), '# 通用手册\n通用规矩正文\n');
  const state = join(root, 'state');
  const sessions = new Map<string, Session>();
  const hosts = new Map<string, FakeHost>();
  const stopped: string[] = [];
  const ctx = {
    pairs: options.pairs ?? [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }, { workspace: '/ws/b', profile: 'default', project: 'beta' }],
    chain: options.chain === undefined ? ['pi:prov/model-a:high', 'claude:claude-opus-5-5'] : options.chain,
    available: { pi: true, claude: true } as Record<Harness, boolean>,
    handbook: 'alpha 的项目规矩',
  };
  let seq = 0;
  const deps: ButlerDeps = {
    state, tickMs: 0, now: options.now, log: () => {},
    pairs: async () => ctx.pairs,
    disabled: () => false,
    chain: async () => ctx.chain,
    available: async harness => ctx.available[harness],
    catalog: async () => ({ models: [{ id: 'model-a', provider: 'prov', name: 'A' }] }),
    files: { dir: async () => files, state: () => ({ modified: false, factoryUpdated: false }), write: () => {}, restore: () => {} },
    handbook: { read: async pair => pair.project === 'alpha' ? { text: ctx.handbook, updatedAt: '2026-12-08T10:00:00Z' } : undefined,
      write: async (_pair, text) => { ctx.handbook = text; } },
    sessions: {
      all: () => sessions.values(),
      get: id => sessions.get(id),
      create: (harness: Harness, cwd: string, requested, key: ButlerSessionKey) => {
        const session: Session = { id: `s${++seq}`, harness, cwd, createdAt: Date.now(), inFlight: false, requested, kind: 'butler', butler: key };
        sessions.set(session.id, session);
        return session;
      },
      host: session => {
        let host = hosts.get(session.id);
        if (!host) { host = new FakeHost(); hosts.set(session.id, host); }
        return host as unknown as SessionHost;
      },
      stop: id => { stopped.push(id); const host = hosts.get(id); if (host) host.runtime = 'none'; },
    },
  };
  const butler = createButler(deps);
  t.after(() => butler.close());
  const of = (project: string) => [...sessions.values()].filter(session => session.butler?.project === project)
    .sort((a, b) => b.butler!.generation - a.butler!.generation);
  return { butler, ctx, state, files, sessions, hosts, stopped, of, dir: (project: string) => join(state, 'butler', 'default', project) };
}

test('candidatePicks reads a chain candidate as session picks', { timeout: 5_000 }, () => {
  assert.deepEqual(candidatePicks('pi:prov/model-a:high'), { harness: 'pi', model: 'prov/model-a', requested: { model: { provider: 'prov', id: 'model-a' }, effort: 'high' } });
  assert.deepEqual(candidatePicks('claude:claude-opus-5-5'), { harness: 'claude', model: 'claude-opus-5-5', requested: { model: { id: 'claude-opus-5-5' } } });
  assert.equal(candidatePicks('gpt:x'), undefined);
  assert.equal(candidatePicks('pi:'), undefined);
});

test('every mapped project gets one butler session; an unmapped one is stopped', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  await f.butler.reconcile();
  await flush();
  const [alpha] = f.of('alpha');
  const [beta] = f.of('beta');
  assert.equal(f.sessions.size, 2);
  assert.deepEqual(alpha.butler, { cell: 'default', project: 'alpha', generation: 1 });
  assert.equal(alpha.harness, 'pi');
  assert.deepEqual(alpha.requested, { model: { provider: 'prov', id: 'model-a' }, effort: 'high' });
  assert.equal(alpha.cwd, '/ws/a');
  const opening = f.hosts.get(alpha.id)!.prompts[0];
  for (const part of ['第 1 代', '通用规矩正文', 'alpha 的项目规矩', join(f.dir('alpha'), 'handover'), 'watch.mjs', '--project \'alpha\'', 'bg_run', 'pending.mjs']) {
    assert.ok(opening.includes(part), `the opening carries ${part}`);
  }
  assert.equal(readFileSync(join(f.dir('alpha'), 'project-handbook.md'), 'utf8'), 'alpha 的项目规矩\n');
  const rows = f.butler.view();
  assert.deepEqual(rows.map(row => [row.project, row.state, row.sessionId, row.cwd, row.generation]),
    [['alpha', 'starting', alpha.id, '/ws/a', 1], ['beta', 'starting', beta.id, '/ws/b', 1]]);

  f.ctx.pairs = f.ctx.pairs.filter(pair => pair.project === 'alpha');
  await f.butler.reconcile();
  assert.deepEqual(f.stopped, [beta.id]);
  assert.deepEqual(f.butler.view().map(row => row.project), ['alpha']);
});

test('no runnable model starts no session and says so; a model later starts it', { timeout: 10_000 }, async t => {
  const f = fixture(t, { chain: ['pi:other/none'] });
  await f.butler.reconcile();
  await flush();
  assert.equal(f.sessions.size, 0);
  assert.deepEqual(f.butler.view().map(row => [row.state, row.reason]), [['no-model', '项目的模型链里没有本机可用的模型'], ['no-model', '项目的模型链里没有本机可用的模型']]);
  f.ctx.chain = null;
  await f.butler.reconcile();
  await flush();
  assert.match(String(f.butler.view()[0].reason), /没有配置模型链/);
  f.ctx.chain = ['claude:claude-opus-5-5'];
  await f.butler.reconcile();
  await flush();
  assert.equal(f.sessions.size, 2);
  assert.ok([...f.sessions.values()].every(session => session.harness === 'claude'));
  assert.ok(f.hosts.get(f.of('alpha')[0].id)!.prompts[0].includes('run_in_background'));
  assert.ok(f.hosts.get(f.of('alpha')[0].id)!.prompts[0].includes('--max-minutes 25'));
});

test('a runtime that exits is started again with backoff, the same generation; five failures in a row stop it', { timeout: 10_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }] });
  await f.butler.reconcile();
  await flush();
  const [session] = f.of('alpha');
  const host = f.hosts.get(session.id)!;
  host.emit({ type: 'prompt_done' });
  await flush();
  assert.equal(f.butler.view()[0].state, 'running');
  host.exit();
  assert.equal(f.butler.view()[0].state, 'restarting');
  t.mock.timers.tick(5_000);
  await flush();
  assert.equal(f.of('alpha').length, 1, 'the same generation goes on');
  assert.match(host.prompts[1], /重新拉起/);
  host.refuse = true;
  const delays = [10_000, 20_000, 40_000]; // a restart whose turn never completed still counts
  host.exit();
  for (const delay of delays) {
    assert.equal(f.butler.view()[0].state, 'restarting');
    t.mock.timers.tick(delay);
    await flush();
  }
  const row = f.butler.view()[0];
  assert.equal(row.state, 'stopped');
  assert.match(String(row.reason), /连续 5 次没能拉起/);

  host.refuse = false;
  const restarted = await call(f.butler, 'POST', '/api/butler/default/alpha/restart', {});
  assert.equal(restarted.status, 200);
  assert.equal(restarted.body.row.state, 'starting');
  assert.match(host.prompts.at(-1)!, /重新拉起/);
});

test('past the threshold the butler is asked for a handover; the next generation opens from it', { timeout: 10_000 }, async t => {
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }] });
  await f.butler.reconcile();
  await flush();
  const [first] = f.of('alpha');
  const host = f.hosts.get(first.id)!;
  writeFileSync(join(f.dir('alpha'), 'pending.json'), JSON.stringify({ next: 2, items: [{ id: 'q1', at: '2026-12-08T10:00:00Z', title: '要不要取消那张票', options: [] }] }));
  host.emit({ type: 'context_usage', usedTokens: 610_000, contextWindow: 1_000_000 });
  host.emit({ type: 'prompt_done' });
  await flush();
  assert.match(host.prompts.at(-1)!, /请按手册写交接/);
  assert.ok(host.prompts.at(-1)!.includes(join(f.dir('alpha'), 'handover', '1.md')));
  mkdirSync(join(f.dir('alpha'), 'handover'), { recursive: true });
  writeFileSync(join(f.dir('alpha'), 'handover', '1.md'), '# 交接 1\n\n## 做过的决定\n- 先跑 alpha#3，依据项目手册\n');
  host.emit({ type: 'prompt_done' });
  await flush();
  const [second] = f.of('alpha');
  assert.deepEqual(second.butler, { cell: 'default', project: 'alpha', generation: 2 });
  assert.ok(f.stopped.includes(first.id));
  const opening = f.hosts.get(second.id)!.prompts[0];
  assert.ok(opening.includes('先跑 alpha#3，依据项目手册'), 'the decisions carry over');
  assert.ok(opening.includes('q1：要不要取消那张票'), 'the pending list carries over');
  assert.ok(opening.includes('2.md'));
  assert.ok(f.butler.view()[0].lastHandoverAt);
});

test('a Claude session, whose turns end with agent_settled alone, runs and is asked for its handover as a Pi one is', { timeout: 10_000 }, async t => {
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }] });
  f.ctx.chain = ['claude:claude-opus-5-5'];
  await f.butler.reconcile();
  await flush();
  const [first] = f.of('alpha');
  assert.equal(first.harness, 'claude');
  const host = f.hosts.get(first.id)!;
  host.emit({ type: 'context_usage', usedTokens: 610_000, contextWindow: 1_000_000 });
  host.emit({ type: 'agent_settled', aborted: false });
  await flush();
  assert.equal(f.butler.view()[0].state, 'running');
  assert.match(host.prompts.at(-1)!, /请按手册写交接/);
  mkdirSync(join(f.dir('alpha'), 'handover'), { recursive: true });
  writeFileSync(join(f.dir('alpha'), 'handover', '1.md'), '# 交接 1\n');
  host.emit({ type: 'agent_settled', aborted: false });
  await flush();
  assert.equal(f.of('alpha')[0].butler!.generation, 2);
});

test('an answer while a Claude turn runs waits on its item, marked answered, and goes as the next prompt once the turn ends', { timeout: 10_000 }, async t => {
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }], now: () => clock });
  f.ctx.chain = ['claude:claude-opus-5-5'];
  await f.butler.reconcile();
  await flush();
  const [session] = f.of('alpha');
  const host = f.hosts.get(session.id)!;
  host.emit({ type: 'agent_settled', aborted: false });
  await flush();
  const items = [{ id: 'q1', at: '2026-12-08T09:00:00Z', title: '换执行人吗', options: [{ id: 'yes', label: '换' }] },
    { id: 'q2', at: '2026-12-08T09:01:00Z', title: '额度提醒', options: [] }];
  writeFileSync(join(f.dir('alpha'), 'pending.json'), JSON.stringify({ next: 3, items }));
  host.running = true;
  const prompts = host.prompts.length;
  const held = await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q1', option: 'yes' });
  assert.equal(held.status, 200);
  assert.deepEqual(held.body.row.pending.map((item: { id: string; answered?: unknown }) => [item.id, item.answered]),
    [['q1', { reply: '选项 yes「换」', at: '2026-12-08T10:00:00.000Z' }], ['q2', undefined]]);
  assert.equal(host.prompts.length, prompts, 'nothing goes into the running turn');
  assert.deepEqual(host.delivered, []);
  assert.equal((await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q1', option: 'yes' })).status, 409);
  host.emit({ type: 'agent_settled', aborted: false });
  await flush();
  assert.equal(host.prompts.length, prompts, 'the turn is still running');

  host.running = false;
  host.emit({ type: 'agent_settled', aborted: false });
  await flush();
  assert.match(host.prompts.at(-1)!, /待你确认 q1「换执行人吗」：选项 yes「换」/);
  assert.deepEqual((f.butler.view()[0].pending as { id: string }[]).map(item => item.id), ['q2']);

  // one held while the host was down: the watchdog sends it to the idle session
  writeFileSync(join(f.dir('alpha'), 'pending.json'), JSON.stringify({ next: 3, items: [{ ...items[1], answered: { reply: '「我已充值」', at: '2026-12-08T10:01:00Z' } }] }));
  clock += 60_000;
  f.butler.tick();
  assert.match(host.prompts.at(-1)!, /待你确认 q2「额度提醒」：「我已充值」/);
  assert.deepEqual(f.butler.view()[0].pending, []);
});

test('a smaller context window hands over before the threshold; an overdue handover is composed by the host', { timeout: 10_000 }, async t => {
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }], now: () => clock });
  await f.butler.reconcile();
  await flush();
  const [first] = f.of('alpha');
  const host = f.hosts.get(first.id)!;
  host.emit({ type: 'context_usage', usedTokens: 180_000, contextWindow: 200_000 });
  host.emit({ type: 'prompt_done' });
  await flush();
  assert.match(host.prompts.at(-1)!, /请按手册写交接/);
  writeFileSync(join(f.dir('alpha'), 'pending.json'), JSON.stringify({ items: [{ id: 'q4', at: '2026-12-08T10:00:00Z', title: '换执行人吗',
    options: [{ id: 'yes', label: '换', recommended: true }] }] }));
  clock += 10 * 60_000;
  f.butler.tick();
  await flush();
  const text = readFileSync(join(f.dir('alpha'), 'handover', '1.md'), 'utf8');
  assert.deepEqual(text.split('\n').filter(line => line.startsWith('## ')), ['## 现状', '## 做过的决定', '## 待你确认', '## 在跑与等待的票', '## 脚本与环境', '## 下一步']);
  assert.ok(text.includes('待你确认 q4：换执行人吗'));
  assert.equal(f.of('alpha')[0].butler!.generation, 2);
});

test('an idle session whose script stopped beating is told to start it again, not more often than every ten minutes', { timeout: 10_000 }, async t => {
  let clock = Date.parse('2026-12-08T10:00:00Z');
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }], now: () => clock });
  await f.butler.reconcile();
  await flush();
  const host = f.hosts.get(f.of('alpha')[0].id)!;
  host.emit({ type: 'prompt_done' });
  await flush();
  const beat = join(f.dir('alpha'), 'heartbeat.json');
  writeFileSync(beat, '{}');
  clock += 60_000;
  utimesSync(beat, new Date(clock), new Date(clock));
  f.butler.tick();
  assert.equal(host.prompts.length, 1, 'a fresh heartbeat asks nothing');
  clock += 3 * 60_000;
  f.butler.tick();
  assert.match(host.prompts.at(-1)!, /盯事件脚本没在跑/);
  clock += 3 * 60_000;
  f.butler.tick();
  assert.equal(host.prompts.length, 2);
  clock += 8 * 60_000;
  f.butler.tick();
  assert.equal(host.prompts.length, 3);
});

type Answer = { status: number; body: Record<string, any> };

async function call(butler: ReturnType<typeof createButler>, method: string, path: string, body?: unknown, origin: string | null = 'https://host.test'): Promise<Answer> {
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
    { method, url: path, headers: { ...(origin ? { origin } : {}), 'content-type': 'application/json' } });
  const answer: Answer = { status: 0, body: {} };
  const res = { writeHead(status: number) { answer.status = status; return res; }, setHeader() {}, end(text: string) { answer.body = JSON.parse(text); } };
  try {
    const handled = await butler.handle(req as never, res as never, new URL(path, 'https://host.test'),
      { token: 't', verify: () => {}, origin: new URL('https://host.test') });
    if (!handled) return { status: 404, body: {} };
  } catch (error) {
    const failure = error as { status?: number; message: string; extra?: Record<string, unknown> };
    return { status: failure.status ?? 500, body: { error: failure.message, ...failure.extra } };
  }
  return answer;
}

test('the /api/butler routes: rows, the answer to a pending question, the threshold, the handbook', { timeout: 10_000 }, async t => {
  const f = fixture(t, { pairs: [{ workspace: '/ws/a', profile: 'default', project: 'alpha' }] });
  await f.butler.reconcile();
  await flush();
  const [session] = f.of('alpha');
  const host = f.hosts.get(session.id)!;
  host.emit({ type: 'prompt_done' });
  await flush();
  session.contextUsage = { usedTokens: 1234, contextWindow: 1_000_000 };
  writeFileSync(join(f.dir('alpha'), 'pending.json'), JSON.stringify({ next: 3, items: [
    { id: 'q1', at: '2026-12-08T10:00:00Z', title: '用 pf ops pull 吗', slug: 'alpha#5', step: 'build', body: '步骤问的', options: [{ id: 'pull', label: '用', recommended: true }, { id: 'no', label: '不用' }] },
    { id: 'q2', at: '2026-12-08T10:01:00Z', title: '额度提醒', options: [] },
    { id: 'bad id', at: 'x', title: '' },
  ] }));

  const listed = await call(f.butler, 'GET', '/api/butler', undefined, null);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.handoverThreshold, 600_000);
  assert.deepEqual(listed.body.rows, [{ cell: 'default', project: 'alpha', state: 'running', sessionId: session.id, cwd: '/ws/a', harness: 'pi',
    model: 'prov/model-a', generation: 1, context: { used: 1234, threshold: 600_000 },
    pending: [{ id: 'q1', at: '2026-12-08T10:00:00Z', title: '用 pf ops pull 吗', options: [{ id: 'pull', label: '用', recommended: true }, { id: 'no', label: '不用' }],
      body: '步骤问的', slug: 'alpha#5', step: 'build' }, { id: 'q2', at: '2026-12-08T10:01:00Z', title: '额度提醒', options: [] }] }]);

  assert.equal((await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q1', option: 'pull' }, null)).status, 403);
  assert.equal((await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q1', option: 'other' })).status, 400);
  assert.equal((await call(f.butler, 'POST', '/api/butler/default/nobody/answer', { id: 'q1', option: 'pull' })).status, 404);
  const answered = await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q1', option: 'pull' });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.body.row.pending.map((item: { id: string }) => item.id), ['q2']);
  assert.match(host.prompts.at(-1)!, /待你确认 q1「用 pf ops pull 吗」：选项 pull「用」/);
  host.running = true;
  const typed = await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q2', text: '我已充值' });
  assert.equal(typed.status, 200);
  assert.match(host.delivered.at(-1)!, /「我已充值」/);
  assert.equal((await call(f.butler, 'POST', '/api/butler/default/alpha/answer', { id: 'q2', text: 'again' })).status, 404);
  host.running = false;

  assert.equal((await call(f.butler, 'PUT', '/api/butler/settings', { handoverThreshold: 10 })).status, 400);
  const saved = await call(f.butler, 'PUT', '/api/butler/settings', { handoverThreshold: 300_000 });
  assert.deepEqual(saved.body, { handoverThreshold: 300_000 });
  assert.equal((await call(f.butler, 'GET', '/api/butler')).body.rows[0].context.threshold, 300_000);

  const book = await call(f.butler, 'GET', '/api/butler/handbook?cell=default&project=alpha');
  assert.deepEqual(book.body, { project: { text: 'alpha 的项目规矩', updatedAt: '2026-12-08T10:00:00Z' },
    general: { text: '# 通用手册\n通用规矩正文\n', modified: false, factoryUpdated: false } });
  const edited = await call(f.butler, 'PUT', '/api/butler/handbook', { cell: 'default', project: 'alpha', part: 'project', text: '新规矩' });
  assert.equal(edited.body.project.text, '新规矩');
  assert.equal(readFileSync(join(f.dir('alpha'), 'project-handbook.md'), 'utf8'), '新规矩\n');
  assert.equal((await call(f.butler, 'PUT', '/api/butler/handbook', { cell: 'default', project: 'alpha', part: 'other', text: 'x' })).status, 400);
});

test('the general handbook is the installed copy: an edit survives an upgrade that flags the newer one, and 恢复出厂 puts the shipped one back', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'butler-installed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const factory = join(root, 'bundle', 'workflows');
  const local = join(root, 'data', 'workflows');
  const ship = (handbook: string, release: string) => {
    rmSync(factory, { recursive: true, force: true });
    mkdirSync(join(factory, '_shared'), { recursive: true });
    mkdirSync(join(factory, '_butler'), { recursive: true });
    writeFileSync(join(factory, '_shared', 'x.md'), 'shared\n');
    writeFileSync(join(factory, '_butler', 'handbook.md'), handbook);
    writeFileSync(join(factory, '_butler', 'watch.mjs'), `// ${release}\n`);
    writeFileSync(join(factory, OfficialFile), JSON.stringify(buildOfficialSet(factory, release, null)));
    syncInstalled(factory, local);
  };
  ship('出厂 1\n', 'r1');
  const files = installedButlerFiles(factory, async () => join(local, '_butler'));
  const dir = (await files.dir({ workspace: '/ws', profile: 'default', project: 'alpha' }))!;
  assert.deepEqual(files.state(dir), { modified: false, factoryUpdated: false });

  files.write(dir, 'handbook.md', '我的手册\n');
  files.write(dir, 'watch.mjs', '// 我改过\n');
  assert.deepEqual(files.state(dir), { modified: true, factoryUpdated: false });
  assert.throws(() => files.write(dir, '../escape.md', 'x'), /可改的通用手册副本/);

  ship('出厂 2\n', 'r2');
  assert.equal(readFileSync(join(dir, 'handbook.md'), 'utf8'), '我的手册\n', 'the upgrade keeps the edit');
  assert.equal(readFileSync(join(dir, 'watch.mjs'), 'utf8'), '// 我改过\n', 'and the edited script');
  assert.deepEqual(files.state(dir), { modified: true, factoryUpdated: true });

  files.restore(dir, 'handbook.md');
  assert.equal(readFileSync(join(dir, 'handbook.md'), 'utf8'), '出厂 2\n');
  assert.equal(readFileSync(join(dir, 'watch.mjs'), 'utf8'), '// r2\n');
  assert.deepEqual(files.state(dir), { modified: false, factoryUpdated: false });

  const checkout = installedButlerFiles(join(root, 'checkout'), async () => join(root, 'checkout', '_butler'));
  assert.deepEqual(checkout.state(join(root, 'checkout', '_butler')), { modified: false, factoryUpdated: false });
  assert.throws(() => checkout.write(join(root, 'checkout', '_butler'), 'handbook.md', 'x'), /可改的通用手册副本/);
  assert.throws(() => checkout.restore(join(root, 'checkout', '_butler'), 'handbook.md'), /可改的通用手册副本/);
});
