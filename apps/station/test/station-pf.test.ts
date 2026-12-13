// carries: apps/station/src/assemble.ts apps/station/src/http.ts apps/pf/src/kernel/context.ts apps/pf/src/transport/index.ts apps/pf/src/verbs/config/cell.ts
// The station's pf in its own process (assemble.ts): the service-wide slots and time limit, pf's refusals as one
// PfRefusal, the engine that does not run, the route statuses of a refusal (U4), the read failures 「复制详情」 shows —
// and every station request in process, never over a socket, even where the pf library hands the work to a copy of
// the invocation routed to one Cell (forCell), as the lane listing does for a directory several Cells map.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hubAdd, hubList, hubRemove, hubRotateKey, configScope, configWrite, configWriteDoc } from '../../pf/src/verbs/config/index.ts';
import { answer, override } from '../../pf/src/verbs/exec/index.ts';
import { readHostFacts, inspectLanes } from '../../pf/src/shared/lanes.ts';
import { cwdWorkspace } from '../../pf/src/verbs/workflows/common.ts';
import { answerJSON } from '@polyforge/contract/host';
import { Router } from '@polyforge/identity';
import { listenStation } from '../src/faces/socket.ts';
import { requestAborted } from '../src/http.ts';
import { assembleCalls } from '../src/assemble.ts';
import { failureReport, jsonOf, offlinePf, pfBusy, pfConcurrency, pfEnv, pfQueueLimit, PfRefusal, pfStatus, pfTimedOut, readFailure, wireDoc } from '@polyforge/contract/host';
import { pfHttpError } from '../src/http.ts';
import { builtinLanes, fakeStation, ok, refuse } from './station-fake.ts';
import type { FakeCell } from './station-fake.ts';

const T = { timeout: 60_000 };

function station(t: TestContext, cells?: Record<string, FakeCell>) {
  const s = fakeStation({ cells });
  t.after(() => s.close());
  return s;
}

async function refusal(promise: Promise<unknown>): Promise<PfRefusal> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof PfRefusal, String(error));
    return error;
  }
  assert.fail('the call answered');
}

test('at most pfConcurrency calls run at once service-wide; the calls beyond wait their turn (under pfQueueLimit) instead of failing', T, async t => {
  assert.equal(pfConcurrency, 8);
  const { pf, root } = station(t);
  let current = 0;
  let peak = 0;
  const calls = 3 * pfConcurrency;
  const results = await Promise.all(Array.from({ length: calls }, (_, i) => pf.local('version', { cwd: root }, async () => {
    current++;
    peak = Math.max(peak, current);
    await new Promise(resolve => setTimeout(resolve, 30));
    current--;
    return i;
  })));
  assert.deepEqual(results, Array.from({ length: calls }, (_, i) => i));
  assert.equal(peak, pfConcurrency);
  assert.equal(current, 0);
});

test('a queued call leaves the queue when its signal aborts: it never runs, and the calls behind it keep their order', T, async t => {
  const { pf, root } = station(t);
  const ran: string[] = [];
  const busy = Array.from({ length: pfConcurrency }, () => pf.local('hold', { cwd: root }, () => new Promise(resolve => setTimeout(resolve, 1000))));
  const gone = new AbortController();
  const started = performance.now();
  const dropped = pf.local('task show', { cwd: root }, async () => { ran.push('dropped'); }, { signal: gone.signal });
  const kept = pf.local('task show', { cwd: root }, async () => { ran.push('kept'); }, { signal: new AbortController().signal });
  setTimeout(() => gone.abort(), 100);
  await assert.rejects(dropped, { name: 'AbortError' });
  assert.ok(performance.now() - started < 800, 'the aborted call left the queue at once, not when a slot freed');
  // Aborted before it asked: it is not queued at all.
  await assert.rejects(pf.local('task show', { cwd: root }, async () => { ran.push('late'); }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await kept;
  await Promise.all(busy);
  assert.deepEqual(ran, ['kept']);
});

test('the queue holds at most pfQueueLimit calls: one more is refused busy at once (429, nothing ran); the queued ones still run', T, async t => {
  const limit = pfQueueLimit;
  assert.equal(limit, 128);
  const { pf, root } = station(t);
  const ran: number[] = [];
  let free!: () => void;
  const held = new Promise<void>(resolve => { free = resolve; });
  const busy = Array.from({ length: pfConcurrency }, () => pf.local('hold', { cwd: root }, () => held));
  const queued = Array.from({ length: limit }, (_, i) => pf.local('version', { cwd: root }, async () => { ran.push(i); }));
  const started = performance.now();
  const over = pf.local('version', { cwd: root }, async () => { ran.push(-1); });
  const timer = setTimeout(free, 1500);
  const refused = await refusal(over);
  assert.ok(performance.now() - started < 1000, 'refused at once, not when a slot freed');
  assert.deepEqual([refused.busy, refused.declined, refused.timedOut, refused.code, refused.op], [true, true, false, '', 'version']);
  assert.equal(refused.detail, pfBusy);
  assert.equal(pfBusy, '主机正忙：已有 128 个 pf 调用在排队，请稍后重试。');
  assert.equal(pfStatus(refused), 429);
  assert.deepEqual(pfHttpError(refused, '无法保存。', { write: true }).extra, { ok: false, outcome: 'refused' });
  clearTimeout(timer);
  free();
  await Promise.all([...busy, ...queued]);
  assert.deepEqual(ran, Array.from({ length: limit }, (_, i) => i));
  // the queue drained: calls are taken again
  assert.equal(await pf.local('version', { cwd: root }, async () => 'again'), 'again');
});

test('an abort after the call started does not stop it; past its time limit it refuses timedOut and its requests are aborted', T, async t => {
  const s = station(t);
  const abort = new AbortController();
  const pending = s.pf.local('version', { cwd: s.root }, () => new Promise(resolve => setTimeout(() => resolve('done'), 100)),
    { timeoutMs: 5000, signal: abort.signal });
  setTimeout(() => abort.abort(), 20);
  assert.equal(await pending, 'done');
  let seenSignal: AbortSignal | undefined;
  s.hub('GET', '/api/v1/me', () => new Promise(() => {}));
  const late = await refusal(s.pf.hub('whoami', { profile: 'default', cwd: s.root }, async ctx => {
    seenSignal = ctx.signal;
    return ctx.hub.me();
  }, { timeoutMs: 200 }));
  assert.deepEqual([late.timedOut, late.declined, late.code, late.detail, late.op], [true, false, '', pfTimedOut, 'whoami']);
  assert.equal(seenSignal?.aborted, true);
});

test('pf\'s refusals become one PfRefusal: typed code, detail and extra; a local check without a code; the parked door\'s context', T, async t => {
  const s = station(t, { default: { userId: 'usr_owner' } });
  const at = { profile: 'default', cwd: s.root };
  s.hub('GET', '/api/v1/projects/{p}', refuse('CORE-404', 'project "missing" not found'));
  const typed = await refusal(s.pf.hub('projects get', at, ctx => ctx.hub.getProject('missing')));
  assert.deepEqual([typed.code, typed.detail, typed.declined, typed.timedOut, typed.reason()],
    ['CORE-404', 'project "missing" not found', true, false, 'CORE-404: project "missing" not found']);
  s.route('POST', '/jobs/{wi}/answer', refuse('DAEMON-409', 'wi_busy is paused now, not parked: nothing was recorded', { reason: 'WAKE_PARK_CHANGED' }));
  const busy = await refusal(s.pf.hub('answer', at, ctx => answer(ctx, { wi: 'wi_busy', text: 'ok' })));
  assert.deepEqual([busy.code, busy.extra], ['DAEMON-409', { reason: 'WAKE_PARK_CHANGED' }]);
  const local = await refusal(s.pf.hub('override write', at, ctx => override(ctx, { wi: 'wi_1', step: 'build', models: 'nope:x', clearModels: false,
    skip: false, unskip: false, param: '', clearParam: '', by: '' })));
  assert.deepEqual([local.code, local.declined], ['', true]);
  assert.match(local.detail, /nope:x/);
  // a server-class failure: declined false, a write's outcome unknown
  s.hub('GET', '/api/v1/me', refuse('CORE-503', 'the store is down'));
  const down = await refusal(s.pf.hub('whoami', at, ctx => ctx.hub.me()));
  assert.deepEqual([down.code, down.declined], ['CORE-503', false]);
  // a parked work item whose door the Hub will not open: the context line names it, nothing was recorded
  s.route('POST', '/jobs/{wi}/answer', ok({ status: 'parked', park: 'parked', kind: 'reply', at: '2026-12-01T00:00:00Z' }));
  s.hub('POST', '/api/v1/work-items/{wi}/resume-parked', refuse('CORE-403', 'only the owner may resume a parked work item'));
  const parked = await refusal(s.pf.hub('answer', at, ctx => answer(ctx, { wi: 'wi_parked', text: 'ok' })));
  assert.equal(parked.code, 'CORE-403');
  assert.equal(parked.context, 'answer: wi_parked is parked; opening its door was refused, so nothing was recorded:');
  // a refusal never repeats the secret the call carried
  const keyed = await refusal(s.pf.local('cell add', { cwd: s.root }, () => Promise.reject(new Error('rejected k-secret-1')), { secret: 'k-secret-1' }));
  assert.equal(keyed.detail, 'rejected [redacted]');
  // a broken Host file refuses every Cell call before any request
  s.reset();
  s.cell('default', { toml: 'not toml at all [' });
  const broken = await refusal(s.pf.hub('whoami', at, ctx => ctx.hub.me()));
  assert.equal(broken.declined, true);
  assert.deepEqual(s.seen, []);
});

test('the Cell lifecycle through the Host face: list, add, rotate-key and remove, each request in process', T, async t => {
  const s = station(t, { default: { userId: 'usr_owner' }, lab: { server: 'http://lab.invalid:1', apiKey: 'fixture-key-lab' } });
  const host = { cwd: s.root };
  const listed = jsonOf(await s.pf.local('cell list', host, cli => hubList(cli.hostContext(), {}))) as { profiles: { profile: string }[] };
  assert.deepEqual(listed.profiles.map(row => row.profile), ['default', 'lab']);
  s.reset();
  const add = () => s.pf.local('cell add', host, cli => hubAdd(cli.hostContext(), { profile: 'second', server: 'https://hub-2.example.test',
    apiKey: 'k-new' }), { secret: 'k-new' });
  const added = await add();
  assert.deepEqual(jsonOf(added.applied), { outcomes: [{ key: 'cell second', class: '', status: 'applied' }] });
  assert.match(readFileSync(join(s.configDir, 'cli-second.toml'), 'utf8'), /api_key = "k-new"/);
  assert.deepEqual(s.seen, ['|POST /profiles {"profile":"second"}']);
  const twice = await refusal(add());
  assert.ok(twice.declined && /already exists/.test(twice.detail) && !twice.detail.includes('k-new'), twice.detail);
  s.reset();
  const rotated = await s.pf.local('cell rotate-key', host, cli => hubRotateKey(cli.hostContext(), { profile: 'lab', apiKey: 'k-rotated' }));
  assert.deepEqual([rotated.hub_user, rotated.status], ['usr_owner', 'unchanged']);
  assert.deepEqual(s.seen, ['|POST /profiles/lab/verify-key {"api_key":"k-rotated"}', '|POST /profiles {"profile":"lab"}']);
  s.route('POST', '/profiles/{profile}/verify-key', refuse('DAEMON-409', 'the key answers for another AIHub user'));
  const rejected = await refusal(s.pf.local('cell rotate-key', host, cli => hubRotateKey(cli.hostContext(), { profile: 'lab', apiKey: 'k-bad' })));
  assert.deepEqual([rejected.code, rejected.detail], ['DAEMON-409', 'the key answers for another AIHub user']);
  assert.match(readFileSync(join(s.configDir, 'cli-lab.toml'), 'utf8'), /k-rotated/);
  const removed = await s.pf.local('cell remove', host, cli => hubRemove(cli.hostContext(), { profile: 'lab' }));
  assert.deepEqual(jsonOf(removed.raw), { outcomes: [{ key: 'cell lab', class: '', status: 'removed' }] });
  assert.equal(existsSync(join(s.configDir, 'cli-lab.toml')), false);
});

test('no engine: a Cell\'s engine face and its AIHub both refuse DAEMON-410 with the page\'s sentence (U6); cell add and a config write still save', T, async t => {
  const s = station(t, { default: {} });
  s.down('default Cell (cli.toml): workspace /gone: stat /gone: no such file or directory');
  const sentence = '执行引擎未运行：default AIHub (cli.toml): workspace /gone: stat /gone: no such file or directory。修正配置后会自动恢复。';
  assert.equal(s.pf.engineDown(), sentence);
  const at = { profile: 'default', cwd: s.root };
  for (const call of [s.pf.hub('watch', at, ctx => ctx.engine.request({ method: 'GET', path: '/jobs/wi_1/watch' })),
    s.pf.hub('whoami', at, ctx => ctx.hub.me())]) {
    const down = await refusal(call);
    assert.deepEqual([down.code, down.detail, down.declined], ['DAEMON-410', sentence, true]);
  }
  // cell add keeps its meaning: no engine answers, so the Cell is saved and applied at the next start
  const added = await s.pf.local('cell add', { cwd: s.root }, cli => hubAdd(cli.hostContext(), { profile: 'second', server: 'https://hub-2.example.test',
    apiKey: 'k-new' }));
  assert.equal(added.applied, null);
  assert.ok(existsSync(join(s.configDir, 'cli-second.toml')));
  // a configuration write (what Settings fixes a refused start with) stands, and applies at the next start
  const written = await s.pf.local('config set', { cwd: s.root }, async cli =>
    configWrite(cli, await configScope(cli, { host: true }), { set: true, key: 'step_tiers.default', value: '["pi:fixture/strong"]' }));
  assert.deepEqual((wireDoc(configWriteDoc(written!)) as { outcomes: { status: string }[] }).outcomes.map(o => o.status), ['not-running']);
  assert.match(readFileSync(join(s.configDir, 'cli.toml'), 'utf8'), /pi:fixture\/strong/);
  assert.deepEqual(s.seen, []);
  s.up();
  assert.equal(s.pf.engineDown(), undefined);
  // an embedding without an engine: every call refuses, nothing runs
  const offline = await refusal(offlinePf().local('cell list', { cwd: s.root }, async () => assert.fail('ran')));
  assert.deepEqual([offline.code, offline.detail], ['DAEMON-410', 'the station engine is not running']);
});

test('a directory several Cells map: the lane listing reads the station facts in process, never over the socket (forCell)', T, async t => {
  const s = station(t);
  const shared = join(s.root, 'shared');
  mkdirSync(shared);
  s.cell('default', { workspaces: { [shared]: ['alpha'] } });
  s.cell('lab', { server: 'http://lab.invalid:1', workspaces: { [shared]: ['beta'] } });
  // The station's socket answers too (as in production, where the engine also serves it): a request that reaches it left the process.
  mkdirSync(join(s.root, 'sock'));
  const socket = join(s.root, 'sock', 'station.sock');
  const overSocket: string[] = [];
  const router = new Router({ hubs: { resolve: profile => ({ profile }) } });
  router.registerRoute('GET', '/status', 'host', async req => {
    overSocket.push(`${req.method} ${req.path}`);
    return answerJSON(200, JSON.stringify({ workflows_dir: builtinLanes }));
  });
  const server = await listenStation({ socket, router, tokens: { resolve: () => null } });
  t.after(() => server.close());
  const pf = assembleCalls({ engine: () => s.router, env: { ...s.env, PF_DAEMON_SOCKET: socket } });
  const doc = await pf.local('workflows', { cwd: shared }, async cli => {
    const facts = await readHostFacts(cli);
    const { workspace, projectCells } = await cwdWorkspace(cli, shared);
    return { ...facts, cells: Object.fromEntries(projectCells ?? []), lanes: await inspectLanes(facts.workflowsDir, workspace ?? '') };
  });
  assert.deepEqual(doc.cells, { alpha: 'default', beta: 'lab' }, 'the directory is the shared one');
  assert.ok(doc.lanes.some(lane => lane.name === 'develop'));
  assert.deepEqual(overSocket, [], 'no request leaves the process');
  assert.ok(s.seen.includes('|GET /status'), s.seen.join('\n'));
  assert.equal(doc.reachable, true);
  assert.equal(doc.workflowsDir, builtinLanes);
});

test('a page\'s call is the Cell file\'s user: PF_USER_ID and PF_PROFILE of the station\'s environment never reach pf', T, async t => {
  const s = station(t, { default: { userId: 'usr_from_file' } });
  const saved = { user: process.env.PF_USER_ID, profile: process.env.PF_PROFILE };
  process.env.PF_USER_ID = 'usr_from_env';
  process.env.PF_PROFILE = 'lab';
  t.after(() => {
    if (saved.user === undefined) delete process.env.PF_USER_ID; else process.env.PF_USER_ID = saved.user;
    if (saved.profile === undefined) delete process.env.PF_PROFILE; else process.env.PF_PROFILE = saved.profile;
  });
  const env = pfEnv();
  assert.deepEqual(Object.keys(env).filter(key => key === 'PF_USER_ID' || key === 'PF_PROFILE'), []);
  const pf = assembleCalls({ engine: () => s.router, env: { ...env, ...s.env } });
  const who = await pf.hub('whoami', { profile: 'default', cwd: s.root }, async (ctx, cli) => [ctx.identity.user, cli.flagProfile, ctx.profile]);
  assert.deepEqual(who, ['usr_from_file', 'default', 'default']);
});

test('a refusal\'s route status is one table (U4); a write names its outcome', T, () => {
  const r = (code: string, declined = true, timedOut = false) => new PfRefusal('op', { code, detail: 'd', declined, timedOut });
  const table: [PfRefusal, number][] = [
    [r('', false, true), 504], [r('CORE-503', false), 502], [r('AUTH-401'), 502], [r('DAEMON-401'), 502], [r('DAEMON-410'), 503],
    [r('HTTP-404'), 501], [r('HTTP-405'), 501], [r('AUTH-403'), 403], [r('CORE-400'), 400], [r('DAEMON-400'), 400], [r('CORE-404'), 404],
    [r('MEM-404'), 404], [r('CORE-409'), 409], [r('DAEMON-409'), 409], [r(''), 409],
    [new PfRefusal('op', { detail: pfBusy, declined: true, busy: true }), 429],
  ];
  for (const [refused, status] of table) assert.equal(pfStatus(refused), status, refused.message);
  const declined = pfHttpError(r('CORE-409'), '名称已被占用。', { write: true });
  assert.deepEqual([declined.status, declined.message, declined.extra], [409, '名称已被占用。', { code: 'CORE-409', ok: false, outcome: 'refused' }]);
  const unknown = pfHttpError(r('', false, true), '结果未知。', { write: true, extra: { detail: 'x' } });
  assert.deepEqual([unknown.status, unknown.extra], [504, { detail: 'x', ok: false, outcome: 'unknown' }]);
  assert.deepEqual(pfHttpError(r('AUTH-403'), '无权。').extra, { code: 'AUTH-403' });
});

test('「复制详情」 names the in-process call, its AIHub and directory — no command line, no exit status', T, () => {
  const refused = new PfRefusal('queue', { code: 'CORE-404', detail: 'queue --summary: this AIHub has no work-item summary list', declined: true });
  const failure = readFailure('AIHub default · 项目 polyforge', '读取工单队列', 'queue', { profile: 'default', cwd: '/srv/ws' }, 65_000, refused, '工单列表');
  const { reason, detail } = failureReport([failure], 'test: ', 'test');
  assert.match(reason!, /AIHub 版本过旧，不支持工单摘要列表/);
  const lines = detail!.split('\n');
  assert.equal(lines[2], '调用：进程内调用 queue（AIHub default，目录 /srv/ws）');
  assert.ok(!detail!.includes('命令：') && !detail!.includes('退出码') && !detail!.includes('pf --'), detail);
  const shape = readFailure('AIHub default', '读取运行状态', 'ops status', { profile: 'default', cwd: '/srv/ws' }, 10_000, { queue: 1 }, '运行队列');
  assert.match(failureReport([shape], 'test: ', 'test').detail!, /原因：pf 的输出缺少运行队列\n内容：顶层字段 queue/);
  const host = readFailure('主机', '读取', 'cell list', { cwd: '/srv' }, 10_000, new PfRefusal('cell list', { detail: pfTimedOut, declined: false, timedOut: true }), '');
  assert.match(failureReport([host], 'test: ', 'test').detail!, /调用：进程内调用 cell list（目录 \/srv）\n时限：10 秒\n原因：pf 未在 10 秒内返回/);
});

test('jsonOf reads a server body; an empty or broken one is none', T, () => {
  assert.deepEqual(jsonOf(Buffer.from('{"a":1}')), { a: 1 });
  for (const raw of [null, Buffer.alloc(0), Buffer.from('{x'), Buffer.from([0xff, 0x7b, 0x7d])]) assert.equal(jsonOf(raw), undefined);
});

test('requestAborted: aborted when the client goes before the answer, never after a finished one', T, async t => {
  const signals: AbortSignal[] = [];
  const server = createServer((req, res) => {
    signals.push(requestAborted(res));
    if (req.url === '/answer') res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => request({ host: '127.0.0.1', port, path: '/answer' }, res => {
    res.resume();
    res.on('end', resolve);
  }).on('error', reject).end());
  const left = request({ host: '127.0.0.1', port, path: '/hang' });
  left.on('error', () => {});
  left.end();
  while (signals.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  left.destroy();
  await once(signals[1], 'abort');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
});
