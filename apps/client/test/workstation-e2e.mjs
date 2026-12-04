// carries: apps/client/src/renderer/*, apps/client/src/shared/*, apps/workstation/service/*
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as httpServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { expectBooted } from './boot-marker.mjs';
import { smokeEvidence } from './smoke-evidence.mjs';

const clientDir = fileURLToPath(new URL('../', import.meta.url));
const serviceDir = fileURLToPath(new URL('../../workstation/service/', import.meta.url));
const host = '127.0.0.1';
const timeout = 10_000;
const check = expect.configure({ timeout });
const nativeAuthorizeUrl = 'https://claude.com/cai/oauth/authorize?code=true&response_type=code&state=fixture-state&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';
const nativeAuthorizeCode = 'fixture-code#fixture-state';
const exchanges = [
  { harness: 'pi', prompt: '你好 Pi，原文 🧰', reply: 'Pi fixture 回复：你好 Pi，原文 🧰' },
  { harness: 'claude', prompt: 'Claude 原文 🧰', reply: '你好，echo Claude 原文 🧰' },
];

async function listen(server) {
  const listening = once(server, 'listening');
  server.listen(0, host);
  await listening;
  return server.address().port;
}

async function closeServer(server) {
  const closed = new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
  server.closeAllConnections();
  await closed;
}

async function prepareFixtures(root, project) {
  const fixtures = join(serviceDir, 'adapters', 'fixtures');
  const pi = join(root, 'pi.mjs');
  const claude = join(root, 'claude.mjs');
  const pf = join(root, 'pf.mjs');
  // Fake pf: the registered workspace's Cells map it in pf ([workspace."<path>"] per Cell, kept in pf-state.json);
  // every call is logged to pf-calls.jsonl with its cwd. Flags come in either order (--json --profile c | --profile c --json).
  await writeFile(join(root, 'pf-state.json'), JSON.stringify({ mappings: {
    'fixture-cell': { [project]: 'polyforge' }, 'memory-e2e': { [project]: 'sandbox' },
  } }));
  await writeFile(pf, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
appendFileSync(new URL('./pf-calls.jsonl', import.meta.url), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\\n');
const cells = ['fixture-cell', 'memory-e2e', 'messages-e2e'];
const statePath = new URL('./pf-state.json', import.meta.url);
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const hash = cell => createHash('sha256').update(JSON.stringify(state.mappings[cell] ?? {})).digest('hex');
const out = value => { console.log(JSON.stringify(value)); process.exit(0); };
const refuse = (code, detail) => { console.error(JSON.stringify({ code, detail })); process.exit(1); };
let argv = process.argv.slice(2);
let json = false;
let profile;
for (;;) {
  if (argv[0] === '--json') { json = true; argv = argv.slice(1); }
  else if (argv[0] === '--profile') { profile = argv[1]; argv = argv.slice(2); }
  else break;
}
assert.ok(json, 'every workstation call asks for JSON');
const [verb, ...args] = argv;
const initDoc = dir => ({ workspace: dir, scratch: 'exists', notes_file: 'unchanged', notes_path: dir + '/AGENTS.md',
  memory_policy: profile && state.mappings[profile]?.[dir] ? 'unchanged' : 'unmapped' });
if (!profile) {
  const [action] = args;
  if (verb === 'version') out({ version: '0.2.6-e2e' });
  if (verb === 'cell' && action === 'list') out({ profiles: cells.map(cell => ({ profile: cell, state: 'serving', workspaces: Object.keys(state.mappings[cell] ?? {}) })) });
  if (verb === 'config' && action === 'list') out({ items: [{ key: 'step_tiers.review', source: 'file', value: ['pi:test-model'] }] });
  if (verb === 'workflows' && action === 'validate') out({ ok: true, contract: 2, lanes: [{ name: 'fixture-lane', dir: '/fixture/workflows/fixture-lane', ok: true, errors: [] }] });
  if (verb === 'workflows' && action === '--cwd') out({ daemon_reachable: true, workflows_dir: '/fixture/workflows', workspace: process.cwd(), bundles: [{ name: 'fixture-lane', source: 'builtin', steps: [{ id: 'build', model_candidates: ['pi:test-model'] }] }] });
  if (verb === 'init') { assert.equal(args[0], process.cwd()); out(initDoc(args[0])); }
  assert.fail('Unexpected host pf call ' + JSON.stringify(process.argv.slice(2)));
}
assert.ok(cells.includes(profile), 'unknown Cell ' + profile);
const sandbox = { id: 'prj_fixture1', name: 'sandbox', members: [{ user_id: 'usr_e2e', role: 'writer' }, { user_id: 'usr_colleague', role: 'writer' }] };
const polyforge = { id: 'prj_polyforge', name: 'polyforge', members: [{ user_id: 'usr_e2e', role: 'maintainer' }] };
// Workspace mappings and project candidates (wave2 plan §2: index, binding, init).
if (verb === 'config' && args[0] === 'list') {
  out({ file: { path: '/fixture/cli-' + profile + '.toml', sha256: hash(profile), exists: true },
    items: Object.entries(state.mappings[profile] ?? {}).map(([dir, projects]) => ({ key: '[workspace."' + dir + '"]', value: projects, source: 'file', section: true })) });
}
if (verb === 'config' && (args[0] === 'set' || args[0] === 'unset')) {
  const dir = /^\\[workspace\\."(.+)"\\]$/.exec(args[1])?.[1];
  assert.ok(dir, 'only workspace sections are written');
  if (args[args.indexOf('--expect-hash') + 1] !== hash(profile)) refuse('CORE-409', 'the config file changed since it was read');
  state.mappings[profile] ??= {};
  if (args[0] === 'set') state.mappings[profile][dir] = args[2].replace(/^projects=/, '');
  else delete state.mappings[profile][dir];
  writeFileSync(statePath, JSON.stringify(state));
  out({ key: args[1], source: 'file' });
}
if (verb === 'config' && args[0] === 'get') {
  assert.deepEqual(args, ['get', 'user_id']);
  out({ key: 'user_id', value: 'usr_e2e', source: 'file' });
}
if (verb === 'init') { assert.equal(args[0], process.cwd()); out(initDoc(args[0])); }
if (verb === 'projects' && args[0] === 'list') out({ items: [sandbox, polyforge].map(({ members, ...row }) => ({ ...row, status: 'active' })), total: 2 });
if (verb === 'projects' && args[0] === 'get') {
  if (args[1] === 'sandbox') out(sandbox);
  if (args[1] === 'polyforge') out(polyforge);
  refuse('AIHUB-404', 'project ' + args[1] + ' not found');
}
// Team messages: only messages-e2e has conversations.
if (verb === 'msg') {
  const peer = 'usr_colleague';
  const owner = 'usr_e2e';
  const conversation = 'conv_fixture1';
  const createdAt = '2026-11-29T12:00:00Z';
  const archive = new URL('./team-messages.jsonl', import.meta.url);
  const initial = { id: 'msg_fixture1', seq: 1, sender_id: peer, conversation_id: conversation, created_at: createdAt, text: '请确认主机升级安排。' };
  const sent = existsSync(archive) ? readFileSync(archive, 'utf8').trim().split('\\n').map(JSON.parse) : [];
  const mine = profile === 'messages-e2e';
  if (args[0] === 'ack') {
    assert.ok(mine);
    appendFileSync(new URL('./team-acks.jsonl', import.meta.url), JSON.stringify(args.slice(1)) + '\\n');
    out({ ok: true });
  }
  if (args[0] === 'contacts') out({ contacts: mine ? [{ id: peer, display_name: '测试同事' }] : [] });
  if (args[0] === 'list' && args.includes('--conversation')) {
    assert.ok(mine);
    assert.equal(args[args.indexOf('--conversation') + 1], conversation);
    out({ messages: [initial, ...sent], last_seq: sent.length + 1 });
  }
  if (args[0] === 'list') out({ conversations: mine ? [{ id: conversation, kind: 'direct', members: [owner, peer], member_names: { [peer]: '测试同事' }, unread: 1, last_seq: sent.length + 1 }] : [] });
  if (args[0] === 'send') {
    assert.ok(mine);
    assert.equal(args[args.indexOf('--to') + 1], peer);
    const text = args[args.indexOf('--text') + 1];
    const message = { id: 'msg_fixture' + (sent.length + 2), seq: sent.length + 2, sender_id: owner, conversation_id: conversation, created_at: createdAt, text };
    appendFileSync(archive, JSON.stringify(message) + '\\n');
    out(message);
  }
  assert.fail('Unexpected team message fixture call');
}
// Memory: memory-e2e keeps one sandbox memory.
const item = { id: 'mem_fixture1', project_id: 'prj_fixture1', title: '部署检查表', type: 'doc.design', updated_at: '2026-11-29T12:00:00Z' };
if (verb === 'recall') {
  assert.equal(args[0], '--project');
  out({ items: profile === 'memory-e2e' && args[1] === 'sandbox' ? [item] : [] });
}
if (verb === 'memory') {
  assert.deepEqual(args, ['show', item.id]);
  out({ ...item, content: '确认主机健康后再切换。' });
}
// Work items: fixture-cell runs one work item of polyforge.
const work = profile === 'fixture-cell';
const row = { id: 'wi_fixture1', slug: 'polyforge#286', project: 'polyforge', goal: '验证工单与运行侧栏', status: 'running', bundle_name: 'quick-fix',
  created_at: '2026-11-29T16:00:00Z' };
const task = { id: 'task_0123456789abcdef', spec: { project: 'polyforge', prompt: '验证任务提示' }, state: 'completed', prompt_summary: '验证测试任务', report_tail: '任务结论', report: '# 任务报告\\n任务结论' };
const replyLog = new URL('./work-answer.json', import.meta.url);
const askedAt = '2026-11-29T16:27:40Z';
const recordedAt = '2026-11-29T16:27:41Z';
if (verb === 'queue') {
  // The station reads one page of the summary list per status (polyforge#286): the one row is its own last page.
  assert.equal(args[0], '--project');
  assert.ok(args.includes('--summary'), 'the station reads the summary list');
  const status = args.includes('--status') ? args[args.indexOf('--status') + 1] : undefined;
  const items = work && args[1] === 'polyforge' && (!status || status === row.status) ? [row] : [];
  out({ items, total: items.length, next_cursor: '' });
}
if (verb === 'ops' && args[0] === 'status') {
  out({ queue: { running: work ? 1 : 0, max_concurrent: 2 }, jobs: work ? [{ work_item_id: row.id, slug: row.slug, status: 'needs_input' }] : [] });
}
if (verb === 'task' && args[0] === 'list') out({ tasks: work ? [task] : [] });
assert.ok(work, 'work-item calls name fixture-cell: ' + JSON.stringify(process.argv.slice(2)));
if (verb === 'file' && args[0] === 'show') {
  assert.equal(args[1], row.id);
  out({ ...row, content: '# 工单正文\\n验证工单详情来自主机。' });
}
if (verb === 'task' && args[0] === 'show' && args[1] === task.id) out(task);
if (verb === 'override' && args.length === 1 && args[0] === row.id) out({ work_item: row.id, posture: 'running', steps: [] });
if (verb === 'watch' && args.includes('--transcript')) {
  // pf watch --transcript (polyforge#287): the fixture work item has no recorded step dispatch.
  assert.equal(args[0], row.id);
  out({ work_item: row.id, slug: row.slug, dispatches: [], selection: { spawns: [] }, entries: [], total: 0, after: 0, next_after: 0, more: false });
}
if (verb === 'watch') {
  assert.equal(args[0], row.id);
  const answered = existsSync(replyLog);
  const events = answered ? [
    { at: '2026-11-29T16:27:42Z', kind: 'owner_message', body: { kind: 'reply', step: 'build', at: recordedAt, ask_at: askedAt } },
    { at: '2026-11-29T16:27:43Z', kind: 'delivered', body: { kind: 'reply', step: 'build', msg_at: recordedAt } },
  ] : [];
  const pending_question = answered ? undefined : { id: 'q_fixture', step: 'build', question: '从这里继续吗？', asked_at: askedAt };
  out({ known: true, work_item: row.id, slug: row.slug, execution: { workflow_status: 'running', current_step: 'build', steps: { build: { status: answered ? 'running' : 'needs_input' } }, pending_question }, events });
}
if (verb === 'answer' && args[0] === row.id) {
  assert.deepEqual(args.slice(1), ['--text=确认继续执行。']);
  appendFileSync(replyLog, JSON.stringify(args), { flag: 'wx', mode: 0o600 });
  out({ status: 'accepted', kind: 'reply', at: recordedAt, ask_at: askedAt, step: 'build', spawn_n: 1, delivered: true });
}
assert.fail('Unexpected pf request ' + JSON.stringify(process.argv.slice(2)));
`, { mode: 0o700 });
  // The existing Pi fixture only echoes the user role. Add one assistant frame
  // to its normal RPC turn in this copy so the browser can verify both roles.
  const source = await readFile(join(fixtures, 'pi.mjs'), 'utf8');
  const afterEcho = '      process.stdout.write(bytes.subarray(cut));';
  assert.equal(source.split(afterEcho).length, 2, 'Pi fixture must contain one echo insertion point');
  await writeFile(pi, source.replace(afterEcho, `${afterEcho}
      const content = [{ type: 'text', text: 'Pi fixture 回复：' + command.message }];
      persistMessage('assistant', content);
      send({ type: 'message_end', message: { role: 'assistant', content } });`), { mode: 0o700 });
  const claudeSource = await readFile(join(fixtures, 'claude.mjs'), 'utf8');
  const claudeArgs = 'const args = process.argv.slice(2);';
  assert.equal(claudeSource.split(claudeArgs).length, 2, 'Claude fixture must contain one auth insertion point');
  await writeFile(claude, claudeSource.replace(claudeArgs, `${claudeArgs}
if (args[0] === 'auth') {
  // The workstation runs Claude with its default ~/.claude only.
  const loginMarker = join(homedir(), '.claude', 'fixture-login');
  if (args[1] === 'status') {
    const loggedIn = existsSync(loginMarker);
    console.log(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'oauth_token' : 'none' }));
    process.exit(loggedIn ? 0 : 1);
  }
  assert.deepEqual(args, ['auth', 'login']);
  assert.ok(process.stdin.isTTY && process.stdout.isTTY);
  console.log(${JSON.stringify(nativeAuthorizeUrl)});
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    assert.equal(line, ${JSON.stringify(nativeAuthorizeCode)});
    appendFileSync(loginMarker, 'signed-in', { flag: 'wx', mode: 0o600 });
    process.exit(0);
  }
  process.exit(1);
}`), { mode: 0o700 });
  return { pi, claude, pf };
}

function postResponse(page, path, action, click) {
  return Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === path &&
      response.request().method() === 'POST' &&
      (!action || response.request().postDataJSON()?.type === action)),
    click(),
  ]).then(([response]) => response);
}

/** `restored` expects the panes the workstation saved for this page instead of the empty first pane. */
async function login(page, password, { checkRejection = false, restored = false } = {}) {
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  const field = settings.getByLabel('主机密码');
  const connect = () => settings.getByRole('button', { name: '连接', exact: true }).click();
  if (checkRejection) {
    await field.fill(`wrong-${password}`);
    assert.equal((await postResponse(page, '/api/web-auth', null, connect)).status(), 401);
    await check(settings.getByRole('alert')).toBeVisible();
    assert.deepEqual(await page.context().cookies(), []);
  }
  await field.fill(password);
  const authenticated = await postResponse(page, '/api/web-auth', null, connect);
  assert.equal(authenticated.status(), 200);
  assert.equal((await authenticated.request().allHeaders()).origin, new URL(page.url()).origin);
  if (restored) await check(page.getByRole('tab', { selected: true }).first()).toBeVisible();
  else await check(page.getByRole('heading', { name: '选择会话', exact: true })).toBeVisible();
  const cookie = (await page.context().cookies()).find(value => value.name === 'pi_web_session');
  assert.ok(cookie?.secure && cookie.httpOnly && cookie.sameSite === 'Strict', 'login must set the HTTPS session cookie');
}

async function send(page, id, prompt) {
  await page.getByLabel('消息', { exact: true }).fill(prompt);
  const click = () => page.getByRole('button', { name: '发送', exact: true }).click();
  assert.equal((await postResponse(page, `/api/agent/${id}`, 'prompt', click)).status(), 200);
}

// An idle session is not watched; its first send watches it on the page's one authenticated event stream before posting.
async function sendOpeningStream(page, id, prompt) {
  const watched = page.waitForResponse(response => /^\/api\/stream\/[\w-]+\/watch$/.test(new URL(response.url()).pathname) &&
    response.request().postDataJSON()?.session === id);
  await send(page, id, prompt);
  const opened = await watched;
  assert.equal(opened.status(), 200);
  assert.match((await opened.request().allHeaders()).cookie ?? '', /\bpi_web_session=/);
}

/** Counts the page's event stream opens and its watches from now on. */
function countStreams(page) {
  const counts = { streams: 0, watches: 0 };
  const count = request => {
    const path = new URL(request.url()).pathname;
    if (path === '/api/stream') counts.streams++;
    if (/^\/api\/stream\/[\w-]+\/watch$/.test(path)) counts.watches++;
  };
  page.on('request', count);
  return { counts, stop: () => page.off('request', count) };
}

async function transcript(page, role, text) {
  const message = page.getByRole('region', { name: '会话历史' })
    .locator(`article[data-role="${role}"]:not([data-streaming])`).getByText(text, { exact: true });
  await check(message).toBeVisible();
  assert.equal(await message.textContent(), text);
}

async function verifyExchange(page, { prompt, reply }) {
  await transcript(page, 'user', prompt);
  await transcript(page, 'assistant', reply);
  await check(page.getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
}

/**
 * An image-only prompt as the history shows it (history-images.ts): the picture the workstation kept, read from its image
 * route, which zooms on a click and closes on Esc; then the reply.
 */
async function verifyImageExchange(page, reply) {
  const picture = page.getByRole('region', { name: '会话历史' }).getByRole('list', { name: '消息图片', exact: true })
    .getByRole('button', { name: '放大查看：消息图片 1', exact: true });
  await check(picture).toBeVisible();
  await expect.poll(() => picture.locator('img').evaluate(image => image.naturalWidth), { timeout }).toBe(1);
  await picture.click();
  const zoom = page.getByRole('dialog', { name: '图片预览：消息图片 1', exact: true });
  await check(zoom).toBeVisible();
  await page.keyboard.press('Escape');
  await check(zoom).toBeHidden();
  await transcript(page, 'assistant', reply);
  await check(page.getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
}

/**
 * A new session opens as a tab from its workspace's sidebar 「+」 (Pi first); another Harness is chosen in the composer's
 * Harness chip before the first message, which moves the tab to a session of that Harness and deletes the left one.
 */
async function createSession(page, workspaceName, harness) {
  let created = await postResponse(page, '/api/agent/new', 'ensure_session',
    () => page.getByRole('button', { name: `在 ${workspaceName} 新建会话`, exact: true }).click());
  assert.equal(created.status(), 200);
  if (harness !== 'pi') {
    const { sessionId: left } = await created.json();
    const deleted = page.waitForResponse(response => response.request().method() === 'DELETE' &&
      new URL(response.url()).pathname === `/api/sessions/${left}`);
    await page.getByRole('button', { name: '选择 Harness', exact: true }).click();
    created = await postResponse(page, '/api/agent/new', 'ensure_session',
      () => page.getByRole('option', { name: harness === 'claude' ? 'Claude Code' : harness, exact: true }).click());
    assert.deepEqual(await (await deleted).json(), { ok: true, sessionId: left });
  }
  assert.equal(created.status(), 200);
  const { sessionId, harness: actualHarness } = await created.json();
  assert.equal(actualHarness, harness);
  return sessionId;
}

async function run() {
  const root = await mkdtemp(join(tmpdir(), 'polyforge-workstation-e2e-'));
  // A failure leaves screenshots and logs in evidence/workstation-e2e/ (smoke-evidence.mjs, README「失败证据」).
  const evidence = smokeEvidence('workstation-e2e');
  const password = randomBytes(24).toString('hex');
  // The workstation root holds one directory pf already maps; the test registers it as the workspace `project`.
  const workspace = join(root, 'workspace');
  const project = join(workspace, 'project');
  const web = join(root, 'web');
  // Pi and Claude keep their configuration in the default places under the service's HOME, which the station's start
  // precondition wants on the state volume (station-preflight.ts).
  const home = join(root, 'state', 'home');
  const claudeConfig = join(home, '.claude');
  const piConfig = join(home, '.pi', 'agent');
  const claudeLog = join(root, 'claude.jsonl');
  let proxy, service, browser, page;

  async function stopService() {
    if (!service) return;
    const { child, exited } = service;
    service = undefined;
    const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      child.kill('SIGTERM');
      return await exited;
    } finally {
      clearTimeout(force);
    }
  }

  try {
    await Promise.all([mkdir(join(project, 'docs'), { recursive: true }), mkdir(claudeConfig, { recursive: true }),
      mkdir(piConfig, { recursive: true })]);
    await writeFile(join(project, 'docs', 'README.md'), '# 主机验收\n\n这是会话工作区里的文件。\n');
    const { pi, claude, pf } = await prepareFixtures(root, project);
    const pfCalls = async () => (await readFile(join(root, 'pf-calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    execFileSync('npm', ['run', 'build:web', '--', '--outDir', web], {
      cwd: clientDir, stdio: 'inherit', timeout: 60_000,
    });
    const key = join(root, 'tls.key');
    const cert = join(root, 'tls.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${host}`, '-addext', `subjectAltName=IP:${host}`, '-keyout', key, '-out', cert,
    ], { stdio: ['ignore', 'ignore', 'pipe'], timeout });

    // src.ts requires a nonzero port. Reserve an OS-assigned port and reuse it
    // only after the original service exits. The HTTPS origin stays fixed.
    const tls = { key: await readFile(key), cert: await readFile(cert) };
    const probe = httpServer();
    const port = await listen(probe);
    let proxyPort;
    try {
      proxy = httpsServer(tls, (req, res) => {
        const upstream = request({ host, port, method: req.method, path: req.url, headers: req.headers }, reply => {
          res.writeHead(reply.statusCode, reply.headers);
          reply.pipe(res);
        });
        upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
        res.on('close', () => upstream.destroy());
        req.on('error', () => upstream.destroy());
        req.pipe(upstream);
      });
      proxyPort = await listen(proxy);
    } finally {
      await closeServer(probe);
    }
    const origin = `https://${host}:${proxyPort}`;
    console.log(`Workstation HTTPS test origin ${origin}`);

    async function startService() {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src.ts'], {
        cwd: serviceDir, stdio: ['ignore', 'pipe', 'pipe'], env: {
          PATH: dirname(process.execPath),
          HOME: home,
          PF_STATION_PASSWORD: password,
          PF_STATION_ORIGIN: origin,
          PF_STATION_PORT: String(port),
          PF_STATION_WORKSPACE: workspace,
          PF_STATION_STATE: join(root, 'state'),
          PF_STATION_WEB: web,
          PF_STATION_PI: pi,
          PF_STATION_PI_FIXTURE_TRANSCRIPT: '1',
          PF_STATION_CLAUDE: claude,
          PF_STATION_PF: pf,
          PF_STATION_CLAUDE_FIXTURE_LOG: claudeLog,
        },
      });
      const exited = new Promise(resolve => {
        child.once('error', error => resolve({ error }));
        child.once('close', (code, signal) => resolve({ code, signal }));
      });
      service = { child, exited };
      child.stderr.pipe(process.stderr, { end: false });
      let stdout = '';
      child.stdout.on('data', chunk => {
        stdout += chunk;
        process.stdout.write(chunk);
        evidence.log(`[station stdout] ${String(chunk).trimEnd()}`);
      });
      child.stderr.on('data', chunk => evidence.log(`[station stderr] ${String(chunk).trimEnd()}`));
      await Promise.race([
        check.poll(() => stdout).toContain(`Workstation listening on ${host}:${port}\n`),
        exited.then(result => assert.fail(`Workstation exited during startup: ${JSON.stringify(result)}`)),
      ]);
    }

    async function openBrowser() {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      page = evidence.watchPage(await context.newPage(), 'host');
      page.setDefaultTimeout(timeout);
      await page.goto(`${origin}/app/`);
      // The built page started: ready, never fatal (boot-marker.mjs, README「页面启动标记」).
      await expectBooted(page);
      return context;
    }

    await startService();
    browser = await chromium.launch();
    const originalContext = await openBrowser();
    await login(page, password, { checkRejection: true });
    console.log('PASS HTTPS login, incorrect password, and secure session cookie');

    const installedHarnesses = await page.request.get(`${origin}/api/harnesses`);
    assert.equal(installedHarnesses.status(), 200);
    const { harnesses } = await installedHarnesses.json();
    assert.deepEqual(Object.fromEntries(harnesses.map(({ id, state }) => [id, state])), { pi: 'ready', claude: 'ready' });
    console.log('PASS workstation detects both existing harnesses without installing');

    // Register the workspace, an existing first-level folder of the root. pf already maps it for the work-item and
    // memory Cells, so adding runs pf init once per mapping Cell.
    const sidebar = page.getByRole('complementary', { name: '会话导航', exact: true });
    await sidebar.getByRole('button', { name: '添加工作空间', exact: true }).click();
    const addDialog = page.getByRole('dialog', { name: '添加工作空间', exact: true });
    await addDialog.getByRole('button', { name: '选择已有文件夹', exact: true }).click();
    // The service lists the root's own first-level folders; a pf-mapped folder is free to add.
    await addDialog.getByRole('radiogroup', { name: '已有文件夹' }).getByRole('radio', { name: 'project', exact: true }).check();
    await check(addDialog.getByRole('textbox', { name: '名称', exact: true })).toHaveValue('project');
    // Without PF_STATION_WORKSPACE_HOST the host location is the service's own root.
    await check(addDialog.locator('.workspace-add-location')).toHaveText(`主机位置：${await realpath(workspace)}/project`);
    const added = await postResponse(page, '/api/workspaces', null, () => addDialog.getByRole('button', { name: '添加', exact: true }).click());
    assert.equal(added.status(), 200);
    assert.deepEqual(added.request().postDataJSON(), { name: 'project', create: false, bindings: [] });
    await check(addDialog.getByRole('list', { name: '初始化结果' }).getByRole('listitem'))
      .toHaveText([/^AIHub fixture-cell已初始化，记忆策略未变。$/, /^AIHub memory-e2e已初始化，记忆策略未变。$/]);
    await addDialog.getByRole('button', { name: '完成', exact: true }).click();
    await check(sidebar.getByTitle(project, { exact: true })).toContainText('fixture-cell·polyforge memory-e2e·sandbox');
    assert.deepEqual((await pfCalls()).filter(call => call.argv.includes('init')), [
      { argv: ['--profile', 'fixture-cell', '--json', 'init', project], cwd: project },
      { argv: ['--profile', 'memory-e2e', '--json', 'init', project], cwd: project },
    ]);
    assert.ok(JSON.parse(await readFile(join(root, 'state', 'workspaces.json'), 'utf8')).workspaces.some(row => row.path === project));
    console.log('PASS the add dialog registers a pf-mapped directory and runs pf init once per mapping Cell');

    // The team-message Cell maps the workspace from its project candidates; the workstation writes it through pf.
    await sidebar.getByRole('button', { name: '设置', exact: true }).click();
    const bindDialog = page.getByRole('dialog', { name: '设置', exact: true });
    await bindDialog.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: 'Polyforge', exact: true }).click();
    // Workspaces are their own tab beside Cells and 项目 (the workflows have their own page, dev.28).
    await bindDialog.getByRole('navigation', { name: 'Polyforge 配置', exact: true }).getByRole('button', { name: '工作空间', exact: true }).click();
    await bindDialog.getByRole('navigation', { name: '工作空间列表', exact: true }).getByRole('button', { name: /^project/ }).click();
    const messagesCell = bindDialog.getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'AIHub messages-e2e', exact: true });
    // The Cell's projects are ticked in place: a tick saves.
    const [bound] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/workspaces/binding' && response.request().method() === 'PUT'),
      messagesCell.getByRole('checkbox', { name: /^sandbox/ }).check(),
    ]);
    assert.equal(bound.status(), 200);
    await check(messagesCell.getByRole('checkbox', { name: /^sandbox/ })).toBeChecked();
    await check(messagesCell.getByRole('alert')).toHaveCount(0);
    const section = `[workspace."${project}"]`;
    const writes = (await pfCalls()).filter(call => call.argv.includes('messages-e2e') && !call.argv.includes('list'));
    assert.deepEqual(writes.map(call => call.argv.slice(3, 7)), [['projects', 'get', 'sandbox'], ['config', 'set', section, 'projects=sandbox'], ['init', project]]);
    assert.equal(writes[1].argv[7], '--expect-hash');
    assert.equal(JSON.parse(await readFile(join(root, 'pf-state.json'), 'utf8')).mappings['messages-e2e'][project], 'sandbox');
    await bindDialog.getByRole('button', { name: '关闭设置', exact: true }).click();
    console.log('PASS settings binds a Cell project to the workspace through projects get, config set --expect-hash and pf init');

    const ids = new Map();
    for (const exchange of exchanges) {
      const id = await createSession(page, 'project', exchange.harness);
      ids.set(exchange.harness, id);
      const model = page.getByRole('button', { name: '选择模型', exact: true });
      const effort = page.getByRole('button', { name: '选择 Effort', exact: true });
      const pi = exchange.harness === 'pi';
      await model.click();
      await page.getByRole('option', { name: pi ? /^Pi Standard fixture$/ : /^Claude Opus Fixture/ }).click();
      await effort.click();
      await page.getByRole('option', { name: pi ? '极高' : '最高', exact: true }).click();
      await check(effort).toHaveText(pi ? 'Effort 极高' : 'Effort 最高');
      // Before the runtime reports, the model title names only the requested model.
      await check(model).not.toHaveAttribute('title', /运行时/);
      const permission = page.getByRole('button', { name: /^会话权限，/ });
      if (pi) {
        const piPermissions = await page.request.get(`${origin}/api/sessions/${id}/permissions`);
        assert.equal(piPermissions.status(), 200);
        const { available } = await piPermissions.json();
        if (available.includes('read-only')) {
          await permission.click();
          const piMenu = page.getByRole('menu', { name: /Pi.*会话权限/i });
          await check(piMenu.getByRole('menuitemradio', { name: '只读', exact: true })).toBeVisible();
          await check(piMenu.getByRole('menuitemradio', { name: '项目内授权', exact: true })).toBeVisible();
          await page.keyboard.press('Escape');
        } else await check(permission).toBeDisabled();
      } else {
        await permission.click();
        const permissionMenu = page.getByRole('menu', { name: 'Claude Code · 会话权限', exact: true });
        await check(permissionMenu.getByRole('menuitemradio')).toHaveCount(1);
        await permissionMenu.getByRole('menuitemradio', { name: /按需确认/ }).click();
        await check(permission).toHaveAccessibleName(/^会话权限，已请求 按需确认，/);
      }
      await sendOpeningStream(page, id, exchange.prompt);
      await verifyExchange(page, exchange);
      if (!pi) await check(permission).toHaveAccessibleName('会话权限，已请求 按需确认，当前生效 按需确认');
      await check(model).toHaveAttribute('title', pi ? /；运行时 fixture \/ pi-standard · Effort 高$/ : /；运行时 fixture-opus · Effort 未报告$/);
      await effort.click();
      await page.getByRole('option', { name: '低', exact: true }).click();
      await check(model).toHaveAttribute('title', pi ? /；运行时 fixture \/ pi-standard · Effort 低$/ : /；运行时 fixture-opus · Effort 低$/);
      console.log(`PASS ${exchange.harness} sends with saved Composer selections and shows runtime receipts`);
      console.log(`PASS ${exchange.harness} first send watches on the authenticated page stream and shows exact user/assistant text`);
    }

    console.log('PASS permission picker exposes only evidenced profiles and displays the Claude runtime acknowledgement');

    const tablist = page.getByRole('tablist', { name: '会话标签', exact: true });
    const initialTabs = await tablist.getByRole('tab').count();
    for (const name of ['在 project 新建会话', '新建普通对话']) {
      await page.getByRole('button', { name, exact: true }).click();
      await check(tablist.getByRole('tab')).toHaveCount(initialTabs + 1);
      await check(page.getByRole('dialog', { name: '新建会话', exact: true })).toHaveCount(0);
      const createdTab = tablist.getByRole('tab', { selected: true });
      await check(createdTab).toHaveText(/新会话|新对话|未命名会话/);
      await createdTab.locator('..').getByRole('button', { name: /关闭/ }).click();
      await check(tablist.getByRole('tab')).toHaveCount(initialTabs);
    }
    console.log('PASS sidebar workspace and ordinary chat plus buttons create tabs directly');

    const piId = ids.get('pi');
    await page.getByRole('button', { name: new RegExp(`^${exchanges[0].prompt} `) }).click();
    await page.getByRole('button', { name: `关闭 ${exchanges[1].prompt}`, exact: true }).click();
    await page.getByLabel('窗格布局', { exact: true }).click();
    await page.getByRole('button', { name: '左右分屏', exact: true }).click();
    await page.getByRole('button', { name: new RegExp(`^${exchanges[1].prompt} `) }).click();
    const panes = page.getByRole('region', { name: '会话窗格', exact: true });
    await check(panes).toHaveCount(2);
    const leftComposer = panes.nth(0).getByRole('textbox', { name: '消息', exact: true });
    const rightComposer = panes.nth(1).getByRole('textbox', { name: '消息', exact: true });
    // Remounted panes start without a watch; one send in each watches its session on the page's existing stream.
    const splitStreams = countStreams(page);
    for (let index = 0; index < exchanges.length; index++) {
      const pane = panes.nth(index);
      await pane.getByRole('textbox', { name: '消息', exact: true }).fill(`分屏 ${index + 1}`);
      const result = await postResponse(page, `/api/agent/${ids.get(exchanges[index].harness)}`, 'prompt',
        () => pane.getByRole('button', { name: '发送', exact: true }).click());
      assert.equal(result.status(), 200);
      await check(pane.getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
    }
    await check(page.getByText(/实时事件已连接/)).toHaveCount(2);
    splitStreams.stop();
    assert.deepEqual(splitStreams.counts, { streams: 0, watches: 2 });
    await leftComposer.fill('左侧草稿');
    await rightComposer.fill('右侧草稿');
    await check(leftComposer).toHaveValue('左侧草稿');
    await check(rightComposer).toHaveValue('右侧草稿');
    await rightComposer.fill('');
    await leftComposer.fill('');
    await panes.nth(1).getByRole('button', { name: '关闭窗格', exact: true }).click();
    await check(panes).toHaveCount(1);
    console.log('PASS split panes keep independent drafts and two session watches on one page stream');

    await page.getByRole('button', { name: new RegExp(`^${exchanges[0].prompt} `) }).click();
    await send(page, piId, 'browser-queue');
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('请在本轮结束后执行');
    const queued = await postResponse(page, `/api/agent/${piId}`, 'prompt', () => page.getByRole('button', { name: '后续消息', exact: true }).click());
    assert.equal(queued.status(), 200);
    assert.equal(queued.request().postDataJSON().streamingBehavior, 'followUp');
    await check(page.getByText(/等待投递 1 条/)).toBeVisible();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('先完成当前工具步骤');
    const guided = await postResponse(page, `/api/agent/${piId}`, 'prompt', () => page.getByRole('button', { name: '引导', exact: true }).click());
    assert.equal(guided.status(), 200);
    assert.equal(guided.request().postDataJSON().streamingBehavior, 'steer');
    await check(page.getByText(/等待投递 2 条/)).toBeVisible();
    const stopped = await postResponse(page, `/api/agent/${piId}`, 'abort', () => page.getByRole('button', { name: '停止', exact: true }).click());
    assert.equal(stopped.status(), 200);
    await check(page.getByText('已暂停', { exact: true })).toBeVisible();
    await check(page.getByRole('button', { name: '恢复', exact: true })).toBeVisible();
    await check(page.getByText(/等待投递/)).toHaveCount(0);
    console.log('PASS Pi browser steer, follow-up, native queue size and stop');

    await page.getByRole('button', { name: new RegExp(`^${exchanges[1].prompt} `) }).click();
    const claudeId = ids.get('claude');
    await send(page, claudeId, 'approve');
    const permission = page.getByRole('button', { name: '允许一次', exact: true });
    await check(permission).toBeVisible();
    const answered = await postResponse(page, `/api/agent/${claudeId}`, 'extension_ui_response', () => permission.click());
    assert.equal(answered.status(), 200);
    await check(permission).toBeHidden();
    await verifyExchange(page, { prompt: 'approve', reply: '你好，allow' });
    console.log('PASS Claude permission answer reaches native CLI');

    await send(page, claudeId, 'tool sequence');
    const tools = page.getByRole('region', { name: '工具活动' });
    await check(tools.getByText('已完成', { exact: true }).first()).toBeVisible();
    await check(tools.getByText('结果未知', { exact: true })).toBeVisible();
    const missingFile = tools.locator('summary').filter({ hasText: 'not found' });
    await check(missingFile.getByText('失败', { exact: true })).toBeVisible();
    await missingFile.click();
    const toolResult = missingFile.locator('..').getByLabel('工具结果', { exact: true });
    await check(toolResult).toBeVisible();
    await check(toolResult).toHaveText('not found');
    await check(page.getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
    console.log('PASS Claude live tool completion, error output, and unknown result');

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=';
    const fileInput = page.locator('.session-attachments input[type=file]');
    const pendingAttachments = page.getByRole('list', { name: '待发送附件', exact: true });
    await fileInput.setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await check(pendingAttachments.getByRole('listitem').filter({ hasText: 'pixel.png' })).toBeVisible();
    await check(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('');
    const sent = await postResponse(page, `/api/agent/${claudeId}`, 'prompt', () => page.getByRole('button', { name: '发送', exact: true }).click());
    assert.equal(sent.status(), 200);
    assert.deepEqual(sent.request().postDataJSON(), { type: 'prompt', message: '', images: [{ type: 'image', mimeType: 'image/png', data: png }] });
    await verifyImageExchange(page, '你好，received 1 image(s)');
    await check(pendingAttachments).toHaveCount(0);
    console.log('PASS browser sends an image-only prompt through the workstation to Claude; the history shows the picture and zooms it');

    const uploaded = page.waitForResponse(response => /^\/api\/sessions\/[^/]+\/uploads$/.test(new URL(response.url()).pathname) &&
      response.request().method() === 'POST');
    await fileInput.setInputFiles({ name: 'review notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment content\n') });
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    const upload = await uploaded;
    assert.equal(upload.status(), 200);
    const attachmentPath = (await upload.json()).path;
    assert.match(attachmentPath, /^\.polyforge-attachments\/[a-f0-9-]{36}-review_notes\.txt$/);
    assert.equal(await readFile(join(project, attachmentPath), 'utf8'), 'attachment content\n');
    // The draft stays empty: the file is a pending attachment that the send appends as @path.
    await check(pendingAttachments.getByRole('listitem').filter({ hasText: 'review notes.txt' })).toBeVisible();
    await check(composer).toHaveValue('');
    await page.getByRole('button', { name: '移除附件 review notes.txt', exact: true }).click();
    await check(pendingAttachments).toHaveCount(0);
    console.log('PASS browser uploads an ordinary file into the workspace and keeps it as a pending attachment');

    await page.getByRole('button', { name: '文件', exact: true }).click();
    const files = page.getByRole('complementary', { name: '文件', exact: true });
    await files.getByRole('button', { name: 'docs', exact: true }).click();
    await files.getByRole('button', { name: 'README.md', exact: true }).click();
    await check(files.getByRole('tab', { name: 'README.md', exact: true })).toHaveAttribute('aria-selected', 'true');
    const preview = files.locator('.file-view');
    await check(preview).toContainText('这是会话工作区里的文件。');
    await preview.getByRole('button', { name: '插入草稿', exact: true }).click();
    await check(composer).toHaveValue(/@docs\/README\.md/);
    await composer.fill('');
    // 「能编辑」: the source is edited in place and saved into the session's directory (files.ts PUT file-text).
    const readme = join(project, 'docs', 'README.md');
    await preview.getByRole('button', { name: '源码', exact: true }).click();
    const editor = preview.getByRole('textbox', { name: '编辑 README.md', exact: true });
    await editor.focus();
    await page.keyboard.press('Control+End');
    await page.keyboard.type('主机上保存的改动。');
    await check(preview.getByRole('img', { name: '未保存' })).toBeVisible();
    await page.keyboard.press('Control+s');
    await check(preview.getByRole('img', { name: '未保存' })).toHaveCount(0);
    assert.equal(await readFile(readme, 'utf8'), '# 主机验收\n\n这是会话工作区里的文件。\n主机上保存的改动。');
    // Written elsewhere meanwhile: the next save is refused and 重新载入 shows the file as it is now.
    await writeFile(readme, '# 别处的改动\n');
    await page.keyboard.type('！');
    await page.keyboard.press('Control+s');
    const conflict = preview.getByRole('alert').filter({ hasText: '文件已在别处改动' });
    await check(conflict).toBeVisible();
    assert.equal(await readFile(readme, 'utf8'), '# 别处的改动\n');
    await conflict.getByRole('button', { name: '重新载入', exact: true }).click();
    await check(editor).toHaveValue('# 别处的改动\n');
    console.log('PASS browser edits a session file in the files panel, saves it to the host, and refuses a stale save');
    await files.getByRole('button', { name: '关闭文件栏', exact: true }).click();
    console.log('PASS browser reads the session file tree, previews an authorized file, and inserts its reference');

    assert.equal((await page.request.get(`${origin}/api/memory?profile=memory-e2e&project=another-project`)).status(), 403);
    await page.getByRole('button', { name: '工单', exact: true }).click();
    await check(page.getByRole('complementary', { name: '工单', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '记忆', exact: true }).click();
    await check(page.getByRole('heading', { name: '记忆', exact: true })).toBeVisible();
    await check(page.getByRole('complementary', { name: '工单', exact: true })).toHaveCount(0);
    // The memory page starts in the session's workspace, the only one registered; its memories live in the memory-e2e
    // Cell's project, picked in the one 项目 dropdown (radio buttons under the workspace's name).
    const memoryScope = page.getByRole('group', { name: '数据范围', exact: true });
    await check(memoryScope.getByRole('combobox')).toHaveCount(0);
    await memoryScope.getByRole('button', { name: /^项目：/ }).click();
    await memoryScope.getByRole('radio', { name: 'memory-e2e.sandbox', exact: true }).click();
    await page.getByRole('searchbox', { name: '搜索记忆标题或正文' }).fill('部署');
    const memoryList = page.getByRole('region', { name: '记忆列表' });
    await memoryList.getByRole('button', { name: /部署检查表/ }).click();
    const memoryDetail = page.getByRole('region', { name: '记忆详情' });
    await check(memoryDetail.getByText('确认主机健康后再切换。', { exact: true })).toBeVisible();
    await memoryDetail.getByRole('button', { name: '引用到当前会话', exact: true }).click();
    await check(memoryDetail.getByRole('button', { name: '取消引用', exact: true })).toBeVisible();
    // The sidebar's row of the active (Claude) session leaves the memory page (no 「返回会话」, owner 2026-12-02).
    await sidebar.getByRole('button', { name: / Claude Code$/ }).click();
    await check(page.getByRole('list', { name: '已附上的记忆', exact: true })).toContainText('已附上记忆 · 部署检查表');
    await check(composer).toHaveValue('');
    await page.getByRole('button', { name: '移除记忆引用 部署检查表', exact: true }).click();
    await check(page.getByRole('list', { name: '已附上的记忆', exact: true })).toHaveCount(0);
    console.log('PASS browser searches authorized project memory and attaches it to the active session as a removable reference');

    await page.getByRole('button', { name: '工单入口', exact: true }).click();
    await check(page.getByRole('heading', { name: '工单队列', exact: true })).toBeVisible();
    await check(page.getByRole('complementary', { name: '工单', exact: true })).toHaveCount(0);
    const workList = page.getByRole('region', { name: '工单列表', exact: true });
    await workList.getByRole('button', { name: /验证工单与运行侧栏/ }).click();
    await check(page.getByRole('region', { name: '工单详情', exact: true })).toContainText('验证工单详情来自主机。');
    await page.getByRole('button', { name: '打开运行工单', exact: true }).click();
    const runningJobPane = page.getByRole('complementary', { name: '工单', exact: true });
    await check(runningJobPane.getByText('从这里继续吗？', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '工单入口', exact: true }).click();
    await page.getByRole('navigation', { name: '工作分类', exact: true }).getByRole('button', { name: '任务', exact: true }).click();
    const taskList = page.getByRole('region', { name: '任务列表', exact: true });
    await taskList.getByRole('button', { name: /验证测试任务/ }).click();
    await check(page.getByRole('region', { name: '任务详情', exact: true })).toContainText('任务结论');
    await sidebar.getByRole('button', { name: / Claude Code$/ }).click();
    await check(composer).toBeVisible();
    console.log('PASS sidebar work navigation opens a full page with item and task details');

    const settings = await page.request.get(`${origin}/api/settings`);
    assert.equal(settings.status(), 200);
    const settingsState = await settings.json();
    assert.equal(settingsState.version, '0.2.6-e2e');
    assert.equal(settingsState.cells[0].id, 'fixture-cell');
    // The lanes left the settings for the rail's 工作流 page (dev.28 WF design §8): the workspace's lane set, as pf judges it.
    assert.equal(Object.hasOwn(settingsState, 'workflows'), false);
    await sidebar.getByRole('button', { name: '工作流', exact: true }).click();
    await check(page.getByRole('navigation', { name: '工作流列表', exact: true }).getByRole('region', { name: '内置工作流', exact: true })
      .locator('.wf-row strong')).toHaveText(['fixture-lane']);
    const lanes = await page.request.get(`${origin}/api/workflows?${new URLSearchParams({ workspace: project })}`);
    assert.equal(lanes.status(), 200);
    assert.deepEqual((await lanes.json()).builtin.map(row => [row.name, row.steps, row.ok]), [['fixture-lane', 1, true]]);
    await sidebar.getByRole('button', { name: / Claude Code$/ }).click();
    await check(composer).toBeVisible();
    console.log('PASS settings returns authorized Cell fixtures, and the 工作流 page lists the lane set pf judges');

    // Settings → 主机 has two layers (IMGUPD, dev.27): 「镜像版本」 (this host runs from a source tree, no image) and
    // 「Bundle 版本」, whose popover checks as it opens. This host is not run by the Bundle (no
    // components/selection.json): it has no update check (owner Q8 #16, dev.25) and answers 502 without asking pf.
    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    const stationSettings = page.getByRole('dialog', { name: '设置', exact: true });
    await stationSettings.getByRole('navigation', { name: '常规分类', exact: true }).getByRole('button', { name: '主机', exact: true }).click();
    await check(stationSettings).toContainText('开发环境（无主机镜像）');
    const callsBeforeCheck = (await pfCalls()).length;
    await stationSettings.locator('button[aria-haspopup="dialog"]', { hasText: '检查更新' }).click();
    const versionPanel = page.getByRole('dialog', { name: 'Bundle 版本', exact: true });
    await check(versionPanel.getByRole('alert')).toHaveText('无法读取主机版本或频道。');
    await check(versionPanel.getByRole('button', { name: '更新', exact: true })).toHaveCount(0);
    assert.deepEqual((await pfCalls()).slice(callsBeforeCheck).filter(call => call.argv.includes('components')), []);
    await page.keyboard.press('Escape');
    await check(versionPanel).toBeHidden();
    await stationSettings.getByRole('button', { name: '关闭设置', exact: true }).click();
    console.log('PASS the version popover of a host not run by the Bundle says it cannot check, without asking pf');

    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
    await settingsDialog.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: 'Harness', exact: true }).click();
    const harnessSettings = settingsDialog.getByRole('region', { name: 'Harness 设置', exact: true });
    const harnessList = harnessSettings.getByRole('navigation', { name: 'Harness 列表', exact: true });
    const piSettings = harnessList.getByRole('button', { name: 'Pi', exact: true });
    const claudeSettings = harnessList.getByRole('button', { name: 'Claude Code', exact: true });
    const detail = harnessSettings.getByRole('region', { name: 'Harness 详情', exact: true });
    const authorization = detail.getByRole('region', { name: '授权状态（登录）', exact: true });
    const nativeLogin = authorization.getByRole('region', { name: 'Claude Code 本机登录', exact: true });
    await check(piSettings).toHaveAttribute('aria-pressed', 'true');
    await check(nativeLogin).toHaveCount(0);
    // 添加连接 opens a blank form in place, its first tab the third-party API; Enter adds it.
    await authorization.getByRole('button', { name: '添加连接', exact: true }).click();
    const connectionEditor = authorization.getByRole('group', { name: '添加连接', exact: true });
    await check(connectionEditor.getByRole('tab', { name: '第三方 API', exact: true })).toHaveAttribute('aria-selected', 'true');
    const fixtureModelKey = 'demo-model-e2e-only-credential';
    await connectionEditor.getByLabel('显示名称', { exact: true }).fill('测试第三方连接');
    await connectionEditor.getByLabel('接口地址', { exact: true }).fill('https://model.fixture.invalid/v1');
    await connectionEditor.getByLabel('API Key', { exact: true }).fill(fixtureModelKey);
    const connectionSaved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/settings/connections');
    await connectionEditor.getByLabel('显示名称', { exact: true }).press('Enter');
    const connectionReceipt = await connectionSaved;
    assert.equal(connectionReceipt.status(), 200);
    assert.deepEqual(connectionReceipt.request().postDataJSON().models, []);
    await check(connectionEditor).toHaveCount(0);
    const connectionIndex = await page.request.get(`${origin}/api/settings/connections`);
    assert.equal(connectionIndex.status(), 200);
    const connectionIndexText = await connectionIndex.text();
    assert.ok(!connectionIndexText.includes(fixtureModelKey));
    const addedConnection = JSON.parse(connectionIndexText).connections.find(row => row.name === '测试第三方连接');
    assert.ok(addedConnection?.hasApiKey);
    assert.deepEqual(addedConnection.models, []);
    const savedPiConnection = authorization.getByRole('region', { name: '连接 测试第三方连接', exact: true });
    await check(savedPiConnection).toBeVisible();
    // 添加模型: the host cannot reach this gateway's list, so the model ID is typed by hand and added at once.
    const modelGroup = detail.getByRole('region', { name: '已配置连接 · 测试第三方连接', exact: true });
    await modelGroup.getByRole('button', { name: '添加模型', exact: true }).click();
    const picker = modelGroup.getByRole('group', { name: '测试第三方连接 · 选择模型', exact: true });
    await check(picker.getByRole('alert')).toContainText('无法读取模型列表');
    const modelSaved = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/settings/connections');
    await picker.getByLabel('手动输入模型 ID', { exact: true }).fill('fixture-third-party');
    await picker.getByLabel('手动输入模型 ID', { exact: true }).press('Enter');
    const modelReceipt = await modelSaved;
    assert.equal(modelReceipt.status(), 200);
    assert.deepEqual(modelReceipt.request().postDataJSON(), {
      action: 'set-models', id: addedConnection.id, version: addedConnection.version, add: [{ id: 'fixture-third-party' }],
    });
    await check(modelGroup.locator('summary')).toContainText('fixture-third-party');
    console.log('PASS browser adds a Pi connection in place and its first model by hand without returning its API key');

    await claudeSettings.click();
    await check(claudeSettings).toHaveAttribute('aria-pressed', 'true');
    await check(savedPiConnection).toHaveCount(0);
    await check(nativeLogin.getByText('未登录', { exact: true })).toBeVisible();
    await nativeLogin.getByRole('button', { name: '开始登录', exact: true }).click();
    await check(nativeLogin.getByRole('link', { name: nativeAuthorizeUrl, exact: true })).toHaveAttribute('href', nativeAuthorizeUrl);
    const code = nativeLogin.getByLabel('一次性授权输入', { exact: true });
    await code.fill(nativeAuthorizeCode);
    await nativeLogin.getByRole('button', { name: '提交', exact: true }).click();
    await check(nativeLogin.getByText('已登录', { exact: true })).toBeVisible();
    await check(code).toHaveCount(0);
    assert.equal(await readFile(join(claudeConfig, 'fixture-login'), 'utf8'), 'signed-in');
    console.log('PASS Claude native login runs in the workstation PTY from the selected Harness authorization section');

    await piSettings.click();
    await check(nativeLogin).toHaveCount(0);
    await check(savedPiConnection).toBeVisible();
    const defaults = detail.getByRole('region', { name: '默认值', exact: true });
    const defaultModel = defaults.getByRole('combobox', { name: /新会话默认模型/ });
    const defaultEffort = defaults.getByRole('combobox', { name: /新会话默认 Effort/ });
    const piDefault = JSON.stringify(['fixture', 'pi-standard']);
    // Each default saves on change, one after the other, while the select already shows it: a new session reads what the
    // host saved, so wait for both saves (a quick model-then-Effort change keeps both).
    const defaultSaved = field => page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/settings/session-defaults' && response.request().postDataJSON()?.field === field);
    const modelDefaultSaved = defaultSaved('model');
    await defaultModel.selectOption(piDefault);
    await check(defaultModel).toHaveValue(piDefault);
    const effortDefaultSaved = defaultSaved('effort');
    await defaultEffort.selectOption('high');
    await check(defaultEffort).toHaveValue('high');
    for (const saved of [await modelDefaultSaved, await effortDefaultSaved]) assert.equal(saved.status(), 200);
    await settingsDialog.getByRole('button', { name: '关闭设置', exact: true }).click();

    const newPi = await createSession(page, 'project', 'pi');
    async function getOptions(sessionId) {
      const response = await page.request.post(`${origin}/api/agent/${sessionId}`, {
        headers: { origin }, data: { type: 'get_harness_options' },
      });
      assert.equal(response.status(), 200);
      return response.json();
    }
    const beforeFirst = await getOptions(newPi);
    assert.deepEqual(beforeFirst.requested, { model: { provider: 'fixture', id: 'pi-standard' }, effort: 'high' });
    assert.equal((await getOptions(piId)).requested.effort, 'low');
    await page.getByRole('tablist', { name: '会话标签' }).getByRole('tab', { selected: true }).locator('..').getByRole('button', { name: /关闭/ }).click();
    await page.getByRole('button', { name: new RegExp(`^${exchanges[1].prompt} `) }).click();
    console.log('PASS settings defaults initialize new sessions without changing existing session picks');

    await page.getByRole('button', { name: 'Shell', exact: true }).click();
    const shell = page.getByRole('complementary', { name: 'Shell', exact: true });
    // Opening Shell starts 「终端 1」 by itself.
    await check(shell.getByRole('status')).toHaveText('已连接');
    const shellInput = shell.locator('.xterm-helper-textarea');
    await shellInput.focus();
    await page.keyboard.type("printf '%s%s\\n' 'SHELL-' 'E2E-OK'");
    await page.keyboard.press('Enter');
    await check(shell.locator('.xterm-rows')).toContainText('SHELL-E2E-OK');
    await shell.getByRole('button', { name: '关闭 Shell 栏', exact: true }).click();
    console.log('PASS Shell opens the real local PTY and displays command output');

    await page.getByRole('button', { name: '团队消息', exact: true }).click();
    const team = page.getByRole('complementary', { name: '团队消息', exact: true });
    const teamScope = team.getByRole('group', { name: '数据范围', exact: true });
    await teamScope.getByRole('button', { name: /^AIHub：/ }).click();
    await teamScope.getByRole('radio', { name: 'messages-e2e', exact: true }).click();
    await team.getByRole('region', { name: '联系人分组' }).getByRole('button', { name: /测试同事/ }).click();
    const teamHistory = team.getByRole('list', { name: '会话消息', exact: true });
    await check(teamHistory.getByText('请确认主机升级安排。', { exact: true })).toBeVisible();
    // Opening the conversation acknowledges the newest shown message through POST …/read; reading is pure.
    await check.poll(async () => (await readFile(join(root, 'team-acks.jsonl'), 'utf8').catch(() => '')).trim())
      .toBe(JSON.stringify(['conv_fixture1', '--seq', '1']));
    await check(page.getByRole('button', { name: '团队消息', exact: true })).not.toHaveAccessibleDescription(/未读/);
    await team.getByRole('button', { name: '引用到会话草稿', exact: true }).click();
    await check(composer).toHaveValue(/测试同事[\s\S]*请确认主机升级安排。/);
    await team.getByRole('textbox', { name: '给 测试同事 的消息', exact: true }).fill('升级安排已核对。');
    const teamReply = await postResponse(page, '/api/team-messages', null, () => team.getByRole('button', { name: '回复', exact: true }).click());
    assert.equal(teamReply.status(), 200);
    const teamRequest = teamReply.request();
    const teamKey = (await teamRequest.allHeaders())['idempotency-key'];
    assert.match(teamKey ?? '', /^[a-f0-9-]{36}$/);
    // The replay names the same Cell and workspace (?profile&workspace) as the browser's send.
    assert.equal(new URL(teamRequest.url()).searchParams.get('profile'), 'messages-e2e');
    const replayedReply = await page.request.post(teamRequest.url(), {
      headers: { origin, 'idempotency-key': teamKey }, data: teamRequest.postDataJSON(),
    });
    assert.equal(replayedReply.status(), 200);
    assert.deepEqual(await replayedReply.json(), await teamReply.json());
    await check(teamHistory.getByText('升级安排已核对。', { exact: true })).toBeVisible();
    const archivedReplies = (await readFile(join(root, 'team-messages.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(archivedReplies.map(message => message.text), ['升级安排已核对。']);
    await team.getByRole('button', { name: '关闭团队消息栏', exact: true }).click();
    await composer.fill('');
    console.log('PASS browser reads and quotes team messages and sends exactly one explicit reply through fixture pf');

    await send(page, claudeId, 'browser-steer');
    const steerButton = page.getByRole('button', { name: '引导', exact: true });
    await check(steerButton).toBeVisible();
    await check(page.getByRole('button', { name: '后续消息', exact: true })).toBeDisabled();
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('先确认目录');
    await check(page.getByRole('button', { name: '停止', exact: true })).toBeEnabled();
    const steered = await postResponse(page, `/api/agent/${claudeId}`, 'prompt', () => steerButton.click());
    assert.equal(steered.status(), 200);
    assert.equal(steered.request().postDataJSON().streamingBehavior, 'steer');
    await verifyExchange(page, { prompt: '先确认目录', reply: '引导已处理：先确认目录' });
    console.log('PASS browser Claude steer is attributed, acknowledged and displayed');

    // The page keeps its UI state on the workstation, not in the browser profile.
    await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
    const clientStatePath = join(root, 'state', 'client-state.json');
    await check.poll(async () => JSON.parse(await readFile(clientStatePath, 'utf8').catch(() => '{}')).theme).toBe('dark');
    assert.ok(JSON.parse(await readFile(clientStatePath, 'utf8')).paneLayout, 'the pane layout is saved with the theme');
    // The only browser storage the page writes is the tab's own list of running terminals to attach again after a
    // reload (WorkspaceShell keepTabs, keyed by host name): 「终端 1」 above still runs with the Shell panel closed.
    const storage = await page.evaluate(() => ({
      local: Object.keys(localStorage),
      session: Object.fromEntries(Object.keys(sessionStorage).map(key => [key, JSON.parse(sessionStorage.getItem(key))])),
    }));
    assert.deepEqual(storage.local, []);
    assert.deepEqual(Object.keys(storage.session), [`polyforge.workspace-shell.${new URL(origin).host}`]);
    const keptTerminals = Object.values(storage.session)[0];
    assert.equal(keptTerminals.length, 1);
    assert.deepEqual(Object.keys(keptTerminals[0]).sort(), ['host', 'n']);
    assert.equal(keptTerminals[0].n, 1);
    assert.match(keptTerminals[0].host, /^[A-Za-z0-9_-]{1,128}$/);
    await originalContext.close();
    page = undefined;
    assert.deepEqual(await stopService(), { code: 0, signal: null }, 'first service must exit before restart');
    await startService();
    // A fresh context is what the desktop app's memory-only profile starts with after a restart.
    await openBrowser();
    // The theme sits on the document element (useDocumentTheme), so dialogs and their backdrops follow it too.
    await check(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await login(page, password, { restored: true });
    await check(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    console.log('PASS a fresh browser context gets the theme and panes back from the restarted workstation');
    for (const exchange of exchanges) {
      const id = ids.get(exchange.harness);
      const history = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${id}`);
      await page.getByRole('button', { name: new RegExp(`^${exchange.prompt} `) }).click();
      assert.equal((await history).status(), 200);
      await verifyExchange(page, exchange);
      console.log(`PASS ${exchange.harness} exact user/assistant history after service restart in a fresh browser context`);
    }

    await verifyExchange(page, { prompt: 'approve', reply: '你好，allow' });
    const restoredTools = page.getByRole('region', { name: '工具活动' });
    await check(restoredTools.getByText('已完成', { exact: true }).first()).toBeVisible();
    await check(restoredTools.getByText('失败', { exact: true }).first()).toBeVisible();
    await check(restoredTools.getByText('结果未知', { exact: true }).first()).toBeVisible();
    await verifyImageExchange(page, '你好，received 1 image(s)');
    console.log('PASS tool history and the sent picture survive workstation restart');

    await sendOpeningStream(page, claudeId, 'recall');
    await verifyExchange(page, { prompt: 'recall', reply: `你好，remembered ${exchanges[1].prompt}` });
    const frames = (await readFile(claudeLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const launches = frames.filter(frame => frame.kind === 'launch');
    assert.deepEqual(launches.map(frame => frame.args.slice(-2)), [['--session-id', claudeId], ['--resume', claudeId]]);
    console.log('PASS Claude resumes the original native transcript on the first send after restart');

    // A user message's own actions (pi-web): 新会话 forks before it, 从此处编辑 continues the same session from before it.
    const userMessage = text => page.getByRole('region', { name: '会话历史' }).locator('article[data-role="user"]')
      .filter({ has: page.getByText(text, { exact: true }) });
    for (const [exchange, anchor] of [[exchanges[0], 'browser-queue'], [exchanges[1], 'approve']]) {
      const sourceId = ids.get(exchange.harness);
      const sourceUrl = `${origin}/api/sessions/${sourceId}`;
      const before = await (await page.request.get(sourceUrl)).json();
      await page.getByRole('button', { name: new RegExp(`^${exchange.prompt} `) }).click();
      await userMessage(anchor).hover();
      const created = await postResponse(page, `/api/agent/${sourceId}`, 'fork',
        () => userMessage(anchor).getByRole('button', { name: '新会话', exact: true }).click());
      assert.equal(created.status(), 200);
      const anchorRow = before.context.entryIds[before.context.messages.findIndex(message => message.role === 'user' &&
        JSON.stringify(message.content).includes(anchor))];
      assert.equal(created.request().postDataJSON().entryId, anchorRow);
      const { sessionId } = await created.json();
      assert.ok(sessionId && sessionId !== sourceId);
      await verifyExchange(page, exchange);
      const transcript = page.getByRole('region', { name: '会话历史' });
      await check(transcript.getByText(anchor, { exact: true })).toHaveCount(0);
      const child = await (await page.request.get(`${origin}/api/sessions/${sessionId}`)).json();
      assert.equal(child.sessionId, sessionId);
      assert.deepEqual(await (await page.request.get(sourceUrl)).json(), before);
      console.log(`PASS ${exchange.harness} browser fork preserves the prefix, creates a new session, and preserves source history`);

      // The fork's tab is open: edit its first prompt in place.
      await userMessage(exchange.prompt).hover();
      await userMessage(exchange.prompt).getByRole('button', { name: '从此处编辑', exact: true }).click();
      const input = page.getByRole('textbox', { name: '消息', exact: true });
      await check(input).toHaveValue(exchange.prompt);
      const rewritten = `改写：${exchange.prompt}`;
      await input.fill(rewritten);
      const edited = await postResponse(page, `/api/agent/${sessionId}`, 'prompt',
        () => page.getByRole('button', { name: '发送', exact: true }).click());
      assert.equal(edited.request().postDataJSON().editOf, child.context.entryIds[0]);
      if (exchange.harness === 'pi') {
        assert.equal(edited.status(), 200);
        await verifyExchange(page, { prompt: rewritten, reply: `Pi fixture 回复：${rewritten}` });
        await check(transcript.getByText(exchange.prompt, { exact: true })).toHaveCount(0);
        const continued = await (await page.request.get(`${origin}/api/sessions/${sessionId}`)).json();
        assert.deepEqual(continued.context.messages.map(message => message.role), ['user', 'assistant']);
        console.log('PASS pi 从此处编辑 continues the same session from before the edited prompt');
      } else {
        // Claude keeps the conversation up to an entry before the prompt; a first prompt has none.
        assert.equal(edited.status(), 409);
        assert.equal((await edited.json()).accepted, false);
        await check(page.getByRole('alert').filter({ hasText: '新会话' })).toBeVisible();
        await check(input).toHaveValue(rewritten);
        await check(transcript.getByText(exchange.prompt, { exact: true })).toBeVisible();
        console.log('PASS claude 从此处编辑 refuses a first prompt and keeps the draft and the history');
      }
    }

    await page.getByRole('link', { name: 'aihub', exact: true }).click();
    await check(page).toHaveURL(`${origin}/app/aihub`);
    await page.getByRole('button', { name: '查看全部工单', exact: true }).click();
    await page.getByRole('table', { name: '工单队列', exact: true }).getByRole('button', { name: /#286/ }).click();
    const [workPage] = await Promise.all([page.context().waitForEvent('page'), page.getByRole('link', { name: '在 Polyforge 中处理' }).click()]);
    await check(workPage).toHaveURL(`${origin}/app/?work-item=wi_fixture1`);
    const pending = workPage.getByRole('complementary', { name: '工单', exact: true });
    await check(pending.getByText('从这里继续吗？', { exact: true })).toBeVisible();
    await pending.getByRole('textbox', { name: '答复原文', exact: true }).fill('确认继续执行。');
    const sentAnswer = await postResponse(workPage, '/api/polyforge/answer', null,
      () => pending.getByRole('button', { name: '提交答复', exact: true }).click());
    assert.equal(sentAnswer.status(), 200);
    assert.equal((await sentAnswer.json()).ack.delivered, true);
    await workPage.close();
    await page.getByRole('button', { name: '刷新执行状态', exact: true }).click();
    await check(page.getByRole('heading', { name: '答复回执', exact: true })).toBeVisible();
    await check(page.getByText('构建 · 已投递', { exact: true })).toBeVisible();
    await check(page.getByText('从这里继续吗？', { exact: true })).toHaveCount(0);
    console.log('PASS independent AIHub queue opens the matching workstation item and reads its recorded delivery receipt');
    await page.goto(`${origin}/app/`);
    // The reload reopens this workstation's last panes and tabs.
    await check(page.getByRole('tab', { selected: true }).first()).toBeVisible();
    // The selected fixture model must exist in Pi's literal provider snapshot to offer a restricted profile.
    const modelsPath = join(piConfig, 'models.json');
    const modelConfig = JSON.parse(await readFile(modelsPath, 'utf8'));
    const testProvider = { baseUrl: 'https://fixture.invalid/v1', api: 'openai-completions', apiKey: 'local-fixture-only',
      models: [{ id: 'pi-standard' }] };
    await writeFile(modelsPath, JSON.stringify({ ...modelConfig, providers: { ...modelConfig.providers, fixture: testProvider } }));
    const isolatedPi = await createSession(page, 'project', 'pi');
    const profiles = await page.request.get(`${origin}/api/sessions/${isolatedPi}/permissions`);
    assert.equal(profiles.status(), 200);
    if ((await profiles.json()).available.includes('read-only')) {
      const isolatedPermission = page.getByRole('button', { name: /^会话权限，/ });
      await isolatedPermission.click();
      await page.getByRole('menuitemradio', { name: '只读', exact: true }).click();
      await check(isolatedPermission).toHaveAccessibleName('会话权限，已请求 只读，当前生效 未报告');
      const stored = await page.request.get(`${origin}/api/sessions/${isolatedPi}/permissions`);
      assert.equal((await stored.json()).requested, 'read-only');
      await writeFile(modelsPath, JSON.stringify(modelConfig));
      await page.reload();
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === `/api/sessions/${isolatedPi}/permissions`);
      await page.getByRole('complementary', { name: '会话导航', exact: true }).getByRole('button', { name: '新会话 Pi', exact: true }).first().click();
      assert.equal((await refreshed).status(), 200);
      await isolatedPermission.click();
      const restore = page.getByRole('menuitem', { name: '恢复原生默认权限', exact: true });
      await check(restore).toBeEnabled();
      await restore.click();
      await check(isolatedPermission).toHaveAccessibleName(/^会话权限，已请求 未报告，/);
      console.log('PASS browser saves Pi read-only and can clear it after the selected model becomes unavailable');
    }

    // Signing out is on Settings → 主机 (the station menu lists workstations only).
    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    const signOutSettings = page.getByRole('dialog', { name: '设置', exact: true });
    await signOutSettings.getByRole('navigation', { name: '常规分类', exact: true }).getByRole('button', { name: '主机', exact: true }).click();
    await signOutSettings.getByRole('button', { name: '退出登录', exact: true }).click();
    await check(page.getByRole('heading', { name: '连接主机', exact: true })).toBeVisible();
    assert.ok(!(await page.context().cookies()).some(cookie => cookie.name === 'pi_web_session'));
    console.log('PASS logout clears the workstation session cookie');
  } catch (error) {
    if (page && !page.isClosed()) {
      const text = await page.locator('body').innerText({ timeout: 1_000 }).catch(() => '');
      console.error('Browser at failure:', text.slice(0, 2_000));
    }
    await evidence.fail(error);
    throw error;
  } finally {
    try {
      const results = await Promise.allSettled([
        browser?.close(),
        stopService().then(result => {
          if (result) assert.deepEqual(result, { code: 0, signal: null }, 'service shutdown');
        }),
        proxy?.listening && closeServer(proxy),
      ]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

await run();
