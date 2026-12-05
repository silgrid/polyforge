// carries: apps/workstation/service/pf-direct.ts apps/workstation/service/pf-run.ts
// The station's pf against the real TS pf (polyforge#286 dev.29 F1, plan-test G9): every call form the service makes
// runs twice over one station — once as the `pf --json` command line (the TS pf CLI as a child process, over the
// station's unix socket: the old path) and once in process (createDirectPf: the library's ops through the same Router)
// — and both answer the same PfResult after making the same requests. The station is E0's real Router and socket face
// with fake handlers on its rows; its /aihub proxy answers as a fake AIHub. Every run starts from the same sandbox (a
// HOME with the Host and Cell files, two workspaces, a user lane); nothing reads this machine's own HOME or config.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { EngineResponse } from '@polyforge/pf-cli/kernel';
import { answerError, answerJSON, Router } from '@polyforge/pf-station/routes';
import type { RouteRequest } from '@polyforge/pf-station/routes';
import { listenStation } from '@polyforge/pf-station/server';
import { createDirectPf } from '../pf-direct.ts';
import { pfArgv, pfOutcome, pfStdin } from '../pf-run.ts';
import type { PfCall, PfResult } from '../pf-run.ts';

const T = { timeout: 120_000 };
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const lanes = join(repo, 'workflows');

let root = '';
let run = '';
let env: Record<string, string> = {};
let close: () => Promise<void> = async () => {};
/** Every request the station served since the last reset: `<profile>|<method> <path>?<query> <body>`. */
const seen: string[] = [];
/** The station's answers by request (a test may change them). */
let hubAnswer: (method: string, path: string, query: string, body: string) => EngineResponse | undefined = () => undefined;

const text = (body: Uint8Array) => Buffer.from(body).toString('utf8');
const json = (value: unknown, status = 200) => answerJSON(status, JSON.stringify(value));

/** The fake AIHub behind the station's /aihub proxy: canned answers where an op decodes one, else an echo. */
function hub(method: string, path: string, query: string, body: string): EngineResponse {
  const custom = hubAnswer(method, path, query, body);
  if (custom) return custom;
  const project = /^\/api\/v1\/projects\/([^/]+)$/.exec(path)?.[1];
  if (method !== 'GET' && path.includes('wi_parked')) return json({ code: 'CORE-403', detail: 'only the owner may resume a blocked work item' }, 403);
  if (method === 'GET' && path === '/api/v1/me') return json({ id: 'usr_owner', display_name: 'Owner', user_type: 'human', role: 'admin' });
  if (method === 'GET' && path === '/api/v1/projects') return json({ items: [{ id: 'prj_1', name: 'polyforge', status: 'active', members: [] }], total: 1 });
  if (method === 'GET' && project === 'missing') return json({ code: 'CORE-404', detail: 'project "missing" not found' }, 404);
  if (method === 'GET' && project) {
    return json({ id: 'prj_1', name: decodeURIComponent(project), status: 'active', repos: [{ name: 'r', url: 'https://x.example/r.git' }],
      members: [{ user_id: 'usr_owner', role: 'maintainer', user_type: 'human' }, { user_id: 'usr_a', role: 'writer', user_type: 'human' }] });
  }
  if (method === 'GET' && /^\/api\/v1\/projects\/[^/]+\/members$/.test(path)) return json({ contacts: [{ id: 'usr_a', display_name: 'A' }] });
  if (method === 'GET' && path === '/api/v1/users/search') return json({ items: [{ id: 'usr_a', display_name: 'A', user_type: 'human' }], total: 1 });
  if (method === 'GET' && path === '/api/v1/conversations') return json({ conversations: [{ id: 'c1', kind: 'group', name: 'g', members: ['usr_owner'] }] });
  if (method === 'GET' && /^\/api\/v1\/conversations\/[^/]+\/messages$/.test(path)) {
    return json({ messages: [{ id: 'msg_3', seq: 3, sender_id: 'usr_a', text: 'hi', created_at: '2026-12-01T00:00:00Z' }], last_seq: 3, query });
  }
  if (method === 'POST' && path === '/api/v1/messages/ack') return json({ ok: true, body: JSON.parse(body) });
  if (method === 'GET' && path === '/api/v1/memories/search') return json({ items: [{ id: 'mem_1', title: 't', type: 'fact' }], next_cursor: '', query });
  if (method === 'GET' && path === '/api/v1/memories/mem_1' && query === 'format=content') return { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('the body\n') };
  if (method === 'GET' && path.startsWith('/api/v1/memories/mem_2')) return json({ code: 'MEM-404', detail: 'memory mem_2 not found' }, 404);
  if (method === 'GET' && path === '/api/v1/memories/mem_1') {
    return json({ id: 'mem_1', project_id: 'prj_1', title: 't', type: 'fact', updated_at: '2026-12-01T00:00:00Z' });
  }
  if (method === 'GET' && path === '/api/v1/work-items/summary') return json({ items: [{ id: 'wi_1', slug: 'polyforge#1', status: 'running' }], total: 1, next_cursor: '', query });
  if (method === 'GET' && path === '/api/v1/work-items/missing') return json({ code: 'CORE-404', detail: 'work item "missing" not found' }, 404);
  if (method === 'GET' && path.startsWith('/api/v1/work-items/')) {
    return json({ id: 'wi_1', slug: 'polyforge#1', project: 'polyforge', status: 'open', goal: 'g', content: 'c' });
  }
  if (method === 'POST' && path === '/api/v1/work-items') {
    const req = JSON.parse(body) as Record<string, unknown>;
    return json({ id: 'wi_new', slug: `${String(req.project)}#2`, project: req.project, status: 'open', goal: req.goal, bundle_name: req.bundle_name });
  }
  return json({ echo: { method, path, query, body } });
}

/** One served request into the log, then its answer. */
function served(answer: (req: RouteRequest) => EngineResponse | Promise<EngineResponse>) {
  return async (req: RouteRequest): Promise<EngineResponse> => {
    const profile = req.identity.kind === 'user' ? req.identity.profile : '?';
    const user = req.headers['x-pf-user'] ? ` user=${req.headers['x-pf-user']}` : '';
    seen.push(`${profile}|${req.method} ${req.path}?${req.rawQuery} ${text(req.body)}${user}`);
    return answer(req);
  };
}

function station(): Router {
  const router = new Router({ cells: { resolve: profile => ({ profile }) } });
  const ws = join(run, 'ws');
  const wslab = join(run, 'wslab');
  const status = { version: 'dev', daemon_id: 'd-1', workflows_dir: lanes, queue: {}, jobs: [] };
  router.registerRoute('GET', '/profiles', 'host', served(() => json({ dir: join(run, 'home', '.config', 'polyforge'),
    profiles: [{ profile: 'default', state: 'serving', server: 'http://hub.invalid:1/' }, { profile: 'lab', state: 'serving', server: 'http://lab.invalid:1/' }],
    index: [{ profile: 'default', workspace: ws, projects: ['polyforge'] }, { profile: 'lab', workspace: wslab, projects: ['labproj'] }] })));
  router.registerRoute('GET', '/status', 'host', served(() => json(status)));
  router.registerRoute('GET', '/status', 'cell', served(() => json(status)));
  router.registerRoute('POST', '/profiles', 'host', served(req => {
    const { profile } = JSON.parse(text(req.body)) as { profile: string };
    if (profile === 'busy') return answerError('DAEMON-409', `Cell "${profile}" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed`);
    const gone = !readFileOr(join(run, 'home', '.config', 'polyforge', `cli-${profile}.toml`));
    return json({ outcomes: [{ key: `cell ${profile}`, class: '', status: gone ? 'removed' : 'applied', ...(gone ? { detail: 'its file is gone; the state dir is kept' } : {}) }] });
  }));
  router.registerRoute('POST', '/profiles/{profile}/verify-key', 'host', served(req =>
    JSON.parse(text(req.body)).api_key === 'k-bad' ? answerError('DAEMON-409', 'the key answers for another AIHub user') : json({ user: 'usr_owner' })));
  router.registerRoute('POST', '/config/reload', 'host', served(() => json({ outcomes: [{ key: 'reload', class: 'live', status: 'applied' }] })));
  router.registerRoute('POST', '/config/reload', 'cell', served(() => json({ outcomes: [{ key: 'reload', class: 'live', status: 'applied' }] })));
  router.registerRoute('POST', '/config/check', 'cell', served(() => json({})));
  router.registerRoute('', '/aihub/{path...}', 'host', served(req => hub(req.method, `/${req.params.path}`, req.rawQuery, text(req.body))));
  router.registerRoute('GET', '/jobs/{wi}/watch', 'cell', served(req => req.params.wi === 'wi_gone'
    ? answerError('CORE-410', 'the work item was cancelled')
    : json({ work_item: req.params.wi, known: true, slug: 'polyforge#1', hub_status: 'running', unknown_field: 'dropped by the decode',
      execution: { workflow_status: 'running', current_step: 'build', updated_at: '2026-12-01T00:00:00Z' }, events: [] })));
  router.registerRoute('GET', '/jobs/{wi}/transcript', 'cell', served(req => req.params.wi === 'wi_none'
    ? answerError('CORE-404', 'no capsule of wi_none on this machine') : json({ work_item: req.params.wi, query: req.rawQuery, entries: [] })));
  router.registerRoute('GET', '/task/list', 'cell', served(() => json({ tasks: [{ id: 'tk_1', state: 'running' }] })));
  router.registerRoute('GET', '/task/show/{id}', 'cell', served(req => req.params.id === 'tk_missing'
    ? answerError('DAEMON-404', 'no task tk_missing on this Cell') : json({ id: req.params.id, state: 'done' })));
  router.registerRoute('GET', '/jobs/{wi}/overrides', 'cell', served(req => json({ work_item: req.params.wi, posture: 'default', steps: [] })));
  router.registerRoute('POST', '/jobs/{wi}/overrides', 'cell', served(req => req.params.wi === 'wi_done'
    ? answerError('DAEMON-409', 'override: the work item is wrapped')
    : json({ work_item: req.params.wi, changed: true, posture: 'override', published: false, step: { id: 'build' }, request: JSON.parse(text(req.body)) })));
  router.registerRoute('POST', '/jobs/{wi}/answer', 'cell', served(req => req.params.wi === 'wi_parked'
    ? json({ status: 'parked', park: 'blocked', kind: 'reply', at: '2026-12-01T00:00:00Z' }) : req.params.wi === 'wi_busy'
    ? answerJSON(409, JSON.stringify({ code: 'DAEMON-409', detail: 'the answer was recorded; the step agent could not start', extra: { reason: 'WAKE_CANNOT_START' } }))
    : json({ status: 'accepted', kind: 'reply', at: '2026-12-01T00:00:00Z' })));
  router.registerRoute('POST', '/analysis/enqueue', 'cell', served(() => json({ state: 'scheduled', task_id: 'tk_9' })));
  return router;
}

function readFileOr(path: string): string {
  try { return readFileSync(path, 'utf8'); } catch { return ''; }
}

/** The run area as the template has it: every case starts from the same files. */
function reset(): void {
  rmSync(run, { recursive: true, force: true });
  cpSync(join(root, 'tpl'), run, { recursive: true });
  seen.length = 0;
}

before(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'pf-direct-')));
  run = join(root, 'run');
  const tpl = join(root, 'tpl');
  const config = join(tpl, 'home', '.config', 'polyforge');
  mkdirSync(config, { recursive: true });
  mkdirSync(join(tpl, 'data'), { recursive: true });
  mkdirSync(join(tpl, 'ws', '.polyforge', 'workflows'), { recursive: true });
  mkdirSync(join(tpl, 'wslab'), { recursive: true });
  mkdirSync(join(tpl, 'wsnew'), { recursive: true });
  cpSync(join(lanes, 'micro'), join(tpl, 'ws', '.polyforge', 'workflows', 'mylane'), { recursive: true });
  const laneFile = join(tpl, 'ws', '.polyforge', 'workflows', 'mylane', 'workflow.yaml');
  writeFileSync(laneFile, readFileSync(laneFile, 'utf8').replace(/^name: micro$/m, 'name: mylane'));
  // a lane whose name is not its directory's (WFC-120): validate reports it and exits 1
  cpSync(join(lanes, 'micro'), join(tpl, 'wsnew', '.polyforge', 'workflows', 'broken'), { recursive: true });
  writeFileSync(join(config, 'cli.toml'), `server = "http://hub.invalid:1"\napi_key = "fixture-key-host"\nuser_id = "usr_owner"\n\n` +
    `[step_tiers]\nstrong = ["pi:fixture/strong"]\n\n[workspace.${JSON.stringify(join(run, 'ws'))}]\nprojects = ["polyforge"]\n`, { mode: 0o600 });
  writeFileSync(join(config, 'cli-lab.toml'), `server = "http://lab.invalid:1"\napi_key = "fixture-key-lab"\n\n` +
    `[workspace.${JSON.stringify(join(run, 'wslab'))}]\nprojects = ["labproj"]\n`, { mode: 0o600 });
  writeFileSync(join(config, 'cli-busy.toml'), 'server = "http://busy.invalid:1"\napi_key = "fixture-key-busy"\n', { mode: 0o600 });
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'sock'));
  writeFileSync(join(root, 'bin', 'pf.mjs'), `import { main } from ${JSON.stringify(join(repo, 'packages/pf-cli/src/main.ts'))};\nawait main(process.argv.slice(2));\n`);
  env = { HOME: join(run, 'home'), XDG_CONFIG_HOME: join(run, 'home', '.config'), POLYFORGE_DATA_DIR: join(run, 'data'),
    PF_DAEMON_SOCKET: join(root, 'sock', 'station.sock'), PATH: process.env.PATH ?? '/usr/bin:/bin' };
  reset();
  const router = station();
  routerCache = router;
  const server = await listenStation({ socket: env.PF_DAEMON_SOCKET, router, tokens: { resolve: () => null } });
  close = () => server.close();
});

after(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

/** The command line's answer: the TS pf as a child process with only the sandbox's environment. */
function cli(call: PfCall, cwd: string): Promise<PfResult> {
  const { stdin, secret } = pfStdin(call);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', join(root, 'bin', 'pf.mjs'), ...pfArgv(call)],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve(pfOutcome(Buffer.concat(out), Buffer.concat(err).toString('utf8'), code ?? -1, secret)));
    child.stdin.end(stdin ?? '');
  });
}

const direct = () => createDirectPf({ engine: () => routerRef(), env });
let routerCache: Router | undefined;
function routerRef(): Router {
  routerCache ??= station();
  return routerCache;
}

/** One form both ways from the same sandbox: the answers and the requests made. */
async function both(call: PfCall, cwd = run) {
  reset();
  const viaCli = await cli(call, cwd);
  const cliSeen = [...seen];
  reset();
  const viaDirect = await direct().call(call, { cwd, timeoutMs: 60_000 });
  return { cli: viaCli, direct: viaDirect, cliSeen, directSeen: [...seen] };
}

/** The same answer and the same requests; `kind` names the outcome the case is about. */
async function same(call: PfCall, kind: 'json' | 'refused', cwd = run): Promise<PfResult> {
  const r = await both(call, cwd);
  assert.deepEqual(r.direct, r.cli, `${pfArgv(call).join(' ')}: the in-process answer differs from pf's`);
  assert.deepEqual(r.directSeen, r.cliSeen, `${pfArgv(call).join(' ')}: the in-process requests differ from pf's`);
  assert.equal(r.direct.kind, kind, `${pfArgv(call).join(' ')}: ${JSON.stringify(r.direct)}`);
  return r.direct;
}

const hashOf = (file: string) => createHash('sha256').update(readFileSync(join(root, 'tpl', 'home', '.config', 'polyforge', file))).digest('hex');

test('the Host and Cell files: config list, set and unset, init and version answer as pf does', T, async () => {
  const ws = join(run, 'ws');
  const host = hashOf('cli.toml');
  const lab = hashOf('cli-lab.toml');
  await same({ verb: 'config list', host: true }, 'json');
  await same({ verb: 'config list', profile: 'default' }, 'json');
  await same({ verb: 'config list', profile: 'lab' }, 'json');
  await same({ verb: 'config list', profile: 'nofile' }, 'json');
  await same({ verb: 'config set', host: true, key: 'step_tiers.strong', value: '["pi:fixture/stronger","claude:opus:high"]', expectHash: host }, 'json');
  await same({ verb: 'config unset', host: true, key: 'step_tiers.strong', expectHash: host }, 'json');
  await same({ verb: 'config set', host: true, key: 'step_tiers.strong', value: '["pi:x/y"]', expectHash: 'a'.repeat(64) }, 'refused');
  await same({ verb: 'config set', profile: 'lab', key: 'cell_max_concurrent_jobs', value: '3', expectHash: lab }, 'json');
  await same({ verb: 'config unset', profile: 'lab', key: 'cell_max_concurrent_jobs', expectHash: lab }, 'json');
  await same({ verb: 'config set', profile: 'lab', key: 'step_timeout', value: '45m', expectHash: lab }, 'json');
  await same({ verb: 'config set', profile: 'lab', key: `[workspace."${join(run, 'wsnew')}"]`, value: 'newproj', expectHash: lab }, 'json');
  await same({ verb: 'config set', profile: 'lab', key: `[workspace."${ws}"]`, value: 'polyforge', expectHash: lab }, 'refused');
  await same({ verb: 'config unset', profile: 'lab', key: `[workspace."${join(run, 'wslab')}"]`, expectHash: lab }, 'json');
  await same({ verb: 'config unset', profile: 'default', key: 'memory_policy.default.record', workspace: ws, expectHash: host }, 'json');
  await same({ verb: 'init', profile: 'default', path: ws }, 'json', ws);
  await same({ verb: 'init', path: join(run, 'wsnew') }, 'json', join(run, 'wsnew'));
  await same({ verb: 'version' }, 'json');
});

test('the lanes: the listing, validate, check, show and simulate answer as pf does', T, async () => {
  const ws = join(run, 'ws');
  const lane = join(ws, '.polyforge', 'workflows', 'mylane');
  await same({ verb: 'workflows', cwd: ws }, 'json', ws);
  await same({ verb: 'workflows validate', workspace: ws }, 'json', ws);
  await same({ verb: 'workflows validate', lane }, 'json', ws);
  const broken = await same({ verb: 'workflows validate', lane: join(run, 'wsnew', '.polyforge', 'workflows', 'broken') }, 'refused', ws);
  assert.ok(broken.kind === 'refused' && broken.exit === 1 && broken.value, 'a lane with defects still reports its document');
  await same({ verb: 'workflows validate', lane: join(lanes, 'develop') }, 'json', ws);
  await same({ verb: 'workflows check', lane, cwd: ws }, 'refused', ws);
  await same({ verb: 'workflows show', lane, cwd: ws }, 'json', ws);
  await same({ verb: 'workflows show', lane: 'develop', cwd: ws }, 'json', ws);
  await same({ verb: 'workflows show', lane: 'nosuchlane', cwd: ws }, 'refused', ws);
  const simulated = await same({ verb: 'workflows simulate', lane, auto: true }, 'json', ws);
  assert.ok(simulated.kind === 'json' && Array.isArray((simulated.value as { scenarios?: unknown[] }).scenarios), JSON.stringify(simulated).slice(0, 300));
  await same({ verb: 'workflows simulate', lane, scenario: join(lane, 'tests'), auto: false }, 'refused', ws);
});

test('one Cell\'s AIHub business: whoami, projects, users and memory answer as pf does', T, async () => {
  for (const profile of ['default', 'lab']) await same({ verb: 'whoami', profile }, 'json');
  await same({ verb: 'projects list', profile: 'default', showDeactivated: true }, 'json');
  await same({ verb: 'projects get', profile: 'lab', project: 'labproj' }, 'json');
  await same({ verb: 'projects get', profile: 'default', project: 'missing' }, 'refused');
  await same({ verb: 'projects create', profile: 'default', name: 'demo', description: '-a description' }, 'json');
  await same({ verb: 'projects create', profile: 'default', name: 'demo' }, 'json');
  for (const verb of ['projects members add', 'projects members set-role'] as const) {
    await same({ verb, profile: 'default', project: 'polyforge', user: 'usr_a', role: 'viewer' }, 'json');
  }
  await same({ verb: 'projects members set-role', profile: 'default', project: 'polyforge', user: 'usr_nobody', role: 'viewer' }, 'refused');
  await same({ verb: 'projects members remove', profile: 'default', project: 'polyforge', user: 'usr_a' }, 'json');
  await same({ verb: 'projects patch', profile: 'default', project: 'polyforge',
    repos: [{ name: ' r ', url: 'https://x.example/r.git', description: '说明 with, = and "quotes"' }, { name: 'q', url: 'https://x.example/q.git' }] }, 'json');
  await same({ verb: 'projects patch', profile: 'default', project: 'polyforge', repos: [{ name: '', url: 'https://x.example/r.git' }] }, 'refused');
  await same({ verb: 'users search', profile: 'default', text: 'A' }, 'json');
  await same({ verb: 'recall', profile: 'default', project: 'polyforge', limit: 20, sort: 'updated' }, 'json');
  await same({ verb: 'recall', profile: 'default', project: 'polyforge', limit: 20, sort: 'updated', after: 'cursor-1' }, 'json');
  await same({ verb: 'recall', profile: 'default', project: 'polyforge', limit: 200, query: 'deploy notes' }, 'json');
  await same({ verb: 'recall', profile: 'lab', project: 'polyforge', limit: 20, sort: 'updated' }, 'refused');
  await same({ verb: 'memory show', profile: 'default', id: 'mem_1' }, 'json');
  await same({ verb: 'memory show', profile: 'default', id: 'mem_2' }, 'refused');
});

test('team messages answer as pf does; the history cursor travels exact', T, async () => {
  await same({ verb: 'whoami', profile: 'default' }, 'json');
  await same({ verb: 'msg contacts', profile: 'default' }, 'json');
  await same({ verb: 'msg contacts', profile: 'lab' }, 'json');
  await same({ verb: 'msg contacts', profile: 'nofile' }, 'refused');
  await same({ verb: 'msg list', profile: 'default' }, 'json');
  await same({ verb: 'msg ack', profile: 'default', conversation: 'c1', seq: 3 }, 'json');
  await same({ verb: 'msg send', profile: 'default', to: 'usr_a', text: '-hello, world' }, 'json');
  await same({ verb: 'msg send', profile: 'default', conversation: 'c1', text: 'hi' }, 'json');
  await same({ verb: 'msg group create', profile: 'default', name: 'g', members: ['usr_a', 'usr_b'] }, 'json');
  await same({ verb: 'msg group delete', profile: 'default', conversation: 'c1' }, 'json');
  // A small cursor answers the same both ways; the int64 maximum the service pages from goes out exact in process
  // (Go's int64 flag) — the TS CLI's int64 flag rounds it to 2^63 (a CLI defect reported to C0, not the station's).
  await same({ verb: 'msg history', profile: 'default', conversation: 'c1', before: '42', limit: 50 }, 'json');
  reset();
  const page = await direct().call({ verb: 'msg history', profile: 'default', conversation: 'c1', before: '9223372036854775807', limit: 1 }, { cwd: run });
  assert.deepEqual(seen, ['default|GET /aihub/api/v1/conversations/c1/messages?before=9223372036854775807&limit=1 ']);
  assert.equal(page.kind, 'json');
});

test('work items and the engine: queue, file, watch, ops, tasks, override and answer answer as pf does', T, async () => {
  await same({ verb: 'queue', profile: 'default', project: 'polyforge', limit: 50 }, 'json');
  await same({ verb: 'queue', profile: 'default', project: 'polyforge', status: 'running', limit: 200, after: 'cur-1' }, 'json');
  // an AIHub that answers a page without next_cursor cannot page (the op's `queue --after:` refusal)
  hubAnswer = (method, path) => method === 'GET' && path === '/api/v1/work-items/summary' ? json({ items: [] }) : undefined;
  try { await same({ verb: 'queue', profile: 'default', project: 'polyforge', limit: 50, after: 'cur-1' }, 'refused'); }
  finally { hubAnswer = () => undefined; }
  await same({ verb: 'queue', profile: 'lab', project: 'labproj', status: 'queued', limit: 100 }, 'json');
  await same({ verb: 'queue', profile: 'nofile', project: 'x', limit: 50 }, 'refused');
  await same({ verb: 'file show', profile: 'default', ref: 'wi_1' }, 'json');
  await same({ verb: 'file show', profile: 'default', ref: 'polyforge#1' }, 'json');
  await same({ verb: 'file show', profile: 'default', ref: 'missing' }, 'refused');
  await same({ verb: 'file create', profile: 'default', project: 'polyforge', goal: '-a goal', content: '@/etc/passwd is text here\n' }, 'json');
  const created = await both({ verb: 'file create', profile: 'default', project: 'polyforge', goal: 'g', bundle: 'develop', content: 'no analysis yet' });
  assert.deepEqual(created.direct, created.cli);
  // pf reads the station's lanes once more ahead of the create, for the acceptance-carrier advisory it prints on
  // stderr; the station has no use for that line and skips the read. Every other request is the same.
  assert.equal(created.cliSeen[0], '|GET /status? ');
  assert.deepEqual(created.directSeen, created.cliSeen.slice(1));
  assert.ok(created.directSeen.some(line => line.startsWith('default|POST /analysis/enqueue')), created.directSeen.join('\n'));
  await same({ verb: 'file create', profile: 'default', project: 'elsewhere', goal: 'g', content: 'c' }, 'refused');
  await same({ verb: 'watch', profile: 'default', wi: 'wi_1' }, 'json');
  await same({ verb: 'watch', profile: 'default', wi: 'wi_gone' }, 'refused');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_1', selection: {} }, 'json');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_1', selection: { step: 'build', round: '2', after: '5', limit: '50' } }, 'json');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_1', selection: { spawn: '3' } }, 'json');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_1', selection: { spawn: '3', step: 'build' } }, 'refused');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_1', selection: { limit: '1001' } }, 'refused');
  await same({ verb: 'watch transcript', profile: 'default', wi: 'wi_none', selection: {} }, 'refused');
  await same({ verb: 'ops status', profile: 'default' }, 'json');
  await same({ verb: 'ops status', profile: 'lab' }, 'json');
  await same({ verb: 'task list', profile: 'default' }, 'json');
  await same({ verb: 'task show', profile: 'default', id: 'tk_1' }, 'json');
  await same({ verb: 'task show', profile: 'default', id: 'tk_missing' }, 'refused');
  await same({ verb: 'override', profile: 'default', wi: 'wi_1' }, 'json');
  for (const action of [{ skip: true }, { unskip: true }, { clearModels: true }, { models: 'pi:fixture/swift:high,claude:opus' }] as const) {
    await same({ verb: 'override write', profile: 'default', wi: 'wi_1', step: 'build', action }, 'json');
  }
  await same({ verb: 'override write', profile: 'default', wi: 'wi_1', step: 'build', action: { models: 'nope:x' } }, 'refused');
  await same({ verb: 'override write', profile: 'default', wi: 'wi_done', step: 'build', action: { skip: true } }, 'refused');
  await same({ verb: 'answer', profile: 'default', wi: 'wi_1', text: '-yes, go on' }, 'json');
  const busy = await same({ verb: 'answer', profile: 'default', wi: 'wi_busy', text: 'ok' }, 'refused');
  assert.ok(busy.kind === 'refused' && busy.extra?.reason === 'WAKE_CANNOT_START', JSON.stringify(busy));
  // a parked work item whose door the Hub will not open: pf's context line names it, nothing was recorded
  const parked = await same({ verb: 'answer', profile: 'default', wi: 'wi_parked', text: 'ok' }, 'refused');
  assert.ok(parked.kind === 'refused' && parked.code === 'CORE-403' &&
    parked.context === 'answer: wi_parked is parked blocked; opening its door was refused, so nothing was recorded:', JSON.stringify(parked));
});

test('the Cell lifecycle (no `pf cell` verb, O-a): list, add, rotate-key and remove answer as Go\'s verbs printed', T, async () => {
  const pf = direct();
  const config = join(run, 'home', '.config', 'polyforge');
  reset();
  const listed = await pf.call({ verb: 'cell list' }, { cwd: run });
  assert.ok(listed.kind === 'json' && Array.isArray((listed.value as { profiles?: unknown[] }).profiles), JSON.stringify(listed));
  assert.deepEqual(seen, ['|GET /profiles? ']);
  reset();
  const added = await pf.call({ verb: 'cell add', profile: 'second', server: 'https://hub-2.example.test', modelSource: 'shared-default', apiKey: 'k-new' }, { cwd: run });
  assert.deepEqual(added, { kind: 'json', value: { outcomes: [{ key: 'cell second', class: '', status: 'applied' }] } });
  assert.match(readFileSync(join(config, 'cli-second.toml'), 'utf8'), /api_key = "k-new"/);
  assert.deepEqual(seen, ['|POST /profiles? {"profile":"second"}']);
  const twice = await pf.call({ verb: 'cell add', profile: 'second', server: 'https://hub-2.example.test', modelSource: 'shared-default', apiKey: 'k-new' }, { cwd: run });
  assert.ok(twice.kind === 'refused' && twice.exit === 1 && /already exists/.test(twice.detail) && !twice.detail.includes('k-new'), JSON.stringify(twice));
  reset();
  const rotated = await pf.call({ verb: 'cell rotate-key', profile: 'lab', apiKey: 'k-rotated' }, { cwd: run });
  assert.deepEqual(rotated, { kind: 'json', value: { profile: 'lab', path: join(config, 'cli-lab.toml'), hub_user: 'usr_owner', status: 'unchanged',
    outcomes: [{ key: 'cell lab', status: 'applied' }] } });
  assert.match(readFileSync(join(config, 'cli-lab.toml'), 'utf8'), /api_key = "k-rotated"/);
  reset();
  const refused = await pf.call({ verb: 'cell rotate-key', profile: 'lab', apiKey: 'k-bad' }, { cwd: run });
  assert.deepEqual(refused, { kind: 'refused', code: 'DAEMON-409', detail: 'the key answers for another AIHub user', exit: 1 });
  assert.match(readFileSync(join(config, 'cli-lab.toml'), 'utf8'), /fixture-key-lab/);
  reset();
  const removed = await pf.call({ verb: 'cell remove', profile: 'lab' }, { cwd: run });
  assert.deepEqual(removed, { kind: 'json', value: { outcomes: [{ key: 'cell lab', class: '', status: 'removed', detail: 'its file is gone; the state dir is kept' }] } });
  assert.equal(readFileOr(join(config, 'cli-lab.toml')), '');
  reset();
  const held = await pf.call({ verb: 'cell remove', profile: 'busy' }, { cwd: run });
  assert.ok(held.kind === 'refused' && held.code === 'DAEMON-409' && /nothing was removed/.test(held.detail), JSON.stringify(held));
  assert.match(readFileOr(join(config, 'cli-busy.toml')), /fixture-key-busy/, 'a refused removal leaves the file in place');
});

test('no engine: the Cell registry from the files, every call that needs the engine says why, and no real home is read', T, async () => {
  reset();
  const down = createDirectPf({ engine: () => null, down: () => 'default Cell (cli.toml): workspace /gone: stat /gone: no such file or directory', env });
  // The registry as the Host and Cell files say it (engine-state.ts localRegistry): Settings can read and fix them.
  const listed = await down.call({ verb: 'cell list' }, { cwd: run });
  const sentence = 'pf 执行引擎未运行：default AIHub (cli.toml): workspace /gone: stat /gone: no such file or directory。在设置里修正配置后，它会自动重新启动。';
  assert.ok(listed.kind === 'json', JSON.stringify(listed));
  const profiles = (listed.value as { profiles: { profile: string; state: string; execution_disabled?: string }[] }).profiles;
  assert.deepEqual(profiles.map(row => [row.profile, row.state, row.execution_disabled]),
    [['default', 'degraded', sentence], ['busy', 'degraded', sentence], ['lab', 'degraded', sentence]]);
  const who = await down.call({ verb: 'whoami', profile: 'default' }, { cwd: run });
  assert.ok(who.kind === 'refused' && who.code === 'DAEMON-410' && who.detail === sentence, JSON.stringify(who));
  // Local reads need no engine.
  assert.equal((await down.call({ verb: 'config list', host: true }, { cwd: run })).kind, 'json');
  assert.deepEqual(seen, []);
});
