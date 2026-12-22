// carries: apps/desktop/src/renderer/*, apps/desktop/src/shared/*, packages/ui/src/**, apps/station/*
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { configFile } from '@polyforge/settings';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer as httpServer, request } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { expectBooted } from './boot-marker.mjs';
import { smokeEvidence } from './smoke-evidence.mjs';

const clientDir = fileURLToPath(new URL('../', import.meta.url));
const serviceDir = fileURLToPath(new URL('../../station/src/', import.meta.url));
const repoDir = fileURLToPath(new URL('../../../', import.meta.url));
const host = '127.0.0.1';
const timeout = 10_000;
const check = expect.configure({ timeout });
const mainPane = (page) => page.locator('.shell-center');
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

/** The engine's GET /status on its unix socket: the HTTP status, 0 while nothing answers. */
function engineStatus(socketPath) {
  return new Promise(resolve => {
    const req = request({ socketPath, path: '/status', headers: { connection: 'close' } }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', () => resolve(0));
    req.end();
  });
}

/** One request of the owner's own pf on the engine's unix socket (no token: the default Cell): the status and JSON answer. */
function engineCall(socketPath, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers = { connection: 'close', ...(data === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) };
    const req = request({ socketPath, method, path, headers }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => text += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(text) }); } catch { reject(new Error(`engine ${method} ${path}: ${res.statusCode} ${text}`)); }
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

// The station runs its engine in process: every pf call of the pages is the real TS pf over
// the real engine's Router, and each Cell's AIHub business reaches a fake AIHub here. Each Cell has its own AIHub (the
// engine refuses two Cells on one AIHub server, and one directory's project in two Cells) with its own projects:
// default runs polyforge's work items (its key is an AIHub admin's), memory-e2e keeps sandbox's memory, messages-e2e
// holds the team conversation of teamroom, the project the test binds it to.
const owner = 'usr_e2e';
const peer = 'usr_colleague';
const conversation = 'conv_fixture1';
const createdAt = '2026-11-29T12:00:00Z';
const hubProjects = {
  default: [{ id: 'prj_polyforge', name: 'polyforge', members: [{ user_id: owner, role: 'maintainer' }] }],
  'memory-e2e': [{ id: 'prj_fixture1', name: 'sandbox', members: [{ user_id: owner, role: 'writer' }, { user_id: peer, role: 'writer' }] }],
  'messages-e2e': [{ id: 'prj_team', name: 'teamroom', members: [{ user_id: owner, role: 'writer' }, { user_id: peer, role: 'writer' }] }],
};
const displayNames = { [peer]: '测试同事' };
const memoryItem = { id: 'mem_fixture1', project_id: 'prj_fixture1', title: '部署检查表', type: 'doc.design', updated_at: '2026-11-29T12:00:00Z' };
// Running at AIHub but without a holder reporting progress to this fixture.
const workRow = { id: 'wi_fixture1', slug: 'polyforge#286', project: 'polyforge', goal: '验证工单与运行侧栏', status: 'running',
  bundle_name: 'quick-fix', created_at: '2026-11-29T16:00:00Z', content: '# 工单正文\n验证工单详情来自主机。' };
const progressPath = `/api/v1/work-items/${workRow.id}/progress-query`;
const initialMessage = { id: 'msg_fixture1', seq: 1, sender_id: peer, conversation_id: conversation, created_at: createdAt, text: '请确认主机升级安排。' };

// The AIHub 大盘's work items (polyforge, the default Cell), filed when its part of the run starts: one for this station's
// own engine to claim — its fix step parks it on a question for the owner —, 26 running on another machine (with workRow,
// 27: two pages of 执行), one paused on a machine whose heartbeat stopped, one parked, two ready to be
// claimed — the first filed by the key's user, so 只看我的 counts it — and one registered ticket without a workflow, which
// no queue counts.
const remoteMachine = 'm-remote-1';
const staleMachine = 'm-remote-2';
const stepQuestion = '请确认：要继续修复吗？';
const claimableItem = 'wi_dash301';
function dashboardItems(now) {
  const ago = minutes => new Date(now - minutes * 60_000).toISOString();
  const row = (n, status, goal, more = {}) => ({ id: `wi_dash${n}`, slug: `polyforge#${n}`, project: 'polyforge', project_id: 'prj_polyforge', goal,
    content: `# ${goal}\n大盘端到端的工单。`, status, bundle_name: 'develop', attrs: null, labels: [], priority: 'P2', reporter: peer,
    created_at: `2026-11-30T10:${String(n % 60).padStart(2, '0')}:00Z`, updated_at: ago(5), ...more });
  const held = (machine, minutes) => ({ assignee: peer, session_machine: machine, session_started_at: ago(minutes) });
  return [
    row(301, 'ready', '本机认领后暂停', { bundle_name: 'fixture-lane', reporter: owner, created_at: ago(1), updated_at: ago(1),
      content: '# 修复运行侧栏\n大盘端到端的工单。\n\n## 验收\n- 暂停后释放执行槽，答复后继续修复。\n\n## 分析\n检查本机认领和恢复时的步骤状态。' }),
    ...Array.from({ length: 26 }, (_, index) => row(401 + index, 'running', `他机运行 ${index + 1}`,
      { ...held(remoteMachine, 60 + index), ...(index < 2 ? { reporter: owner } : {}) })),
    row(310, 'paused', '持有机器失联的暂停工单', { ...held(staleMachine, 600), updated_at: ago(300) }),
    row(311, 'parked', '等待处理的搁置工单', { updated_at: ago(200) }),
    row(312, 'ready', '等待认领一', { reporter: owner, updated_at: ago(10) }),
    row(313, 'ready', '等待认领二', { updated_at: ago(40) }),
    row(314, 'ready', '只登记的工单', { bundle_name: null }),
  ];
}
/** The fake AIHub's cursor of the page that ends with the work item `id`. */
const hubCursor = id => Buffer.from(id).toString('base64url');

/** One fake AIHub's answer to a request of `cell`'s engine: [status, JSON body] or [status, text, content type]. */
function hubAnswer(hubs, cell, method, path, query, body) {
  const projects = hubProjects[cell];
  const project = name => projects.find(row => row.name === decodeURIComponent(name));
  const missing = what => [404, { code: 'CORE-404', detail: `${what} not found` }];
  let match;
  // The engine's heartbeat (the station's machine row; no machine_face_version: no cross-machine face). This AIHub keeps
  // live summaries (dev.31: telemetry_version 1), so the station's next beats carry its jobs; it keeps the last one.
  if (method === 'POST' && path === '/api/v1/machines/heartbeat') {
    const beat = hubs.beats[cell] = JSON.parse(body);
    if (beat.live) hubs.live[cell] = { machine: beat.machine_id, receivedAt: Date.now(), summary: beat.live };
    return [200, { registered: true, machine_id: beat.machine_id, operator_id: owner, telemetry_version: 1 }];
  }
  // The fleet's live view (dev.31): the machines whose summary this AIHub keeps — the beats of this Cell's station; the
  // other machines of the work items never beat here, as hosts of a version that sends none —, each job on one of this
  // AIHub's work items, narrowed by project (name or id) and mine (the station's operator is the key's user). The
  // default Cell's key is an admin's unscoped one: every kept machine, with its operator, slots and drain.
  if (method === 'GET' && path === '/api/v1/fleet/live') {
    const admin = cell === 'default';
    const mine = query.get('mine') ?? '';
    const kept = hubs.live[cell];
    const machines = !kept || (query.get('machine') && query.get('machine') !== kept.machine) ? [] : [kept].flatMap(({ machine, receivedAt, summary }) => {
      const jobs = (summary.jobs ?? []).flatMap(job => {
        const row = cell === 'default' ? hubs.items.find(item => item.id === job.wi) : undefined;
        const id = projects.find(item => item.name === row?.project)?.id;
        const wanted = !query.get('project') || [row?.project, id].includes(query.get('project'));
        const ran = !mine || mine === 'ran' || mine === 'any' || (mine === 'reported' && row?.reporter === owner) || (mine === 'assigned' && row?.assignee === owner);
        return row && wanted && ran ? [{ ...job, project: row.project, slug: row.slug }] : [];
      });
      if (!jobs.length && (!admin || query.get('project') || mine)) return [];
      const age = Math.floor((Date.now() - receivedAt) / 1000);
      return [{ machine_id: machine, received_at: new Date(receivedAt).toISOString(), as_of: summary.as_of, age_seconds: age, stale: age > 120, jobs,
        ...(admin ? { operator_id: owner, slots: summary.slots, drain: summary.drain } : {}) }];
    });
    return [200, { as_of: new Date().toISOString(), ...(mine ? { mine } : {}), stale_after_seconds: 120, drop_after_seconds: 300, admin_view: admin, machines }];
  }
  if (method === 'GET' && path === '/api/v1/me') {
    return [200, { id: owner, display_name: 'E2E', user_type: 'human', role: cell === 'default' ? 'admin' : 'member' }];
  }
  if (method === 'GET' && (match = /^\/api\/v1\/projects\/([^/]+)\/ready-queue$/.exec(path))) {
    const items = cell === 'default' ? hubs.items.filter(row => row.project === match[1] && row.status === 'ready') : [];
    return [200, { items }];
  }
  if (method === 'GET' && path === '/api/v1/projects') {
    return [200, { items: projects.map(({ members, ...row }) => ({ ...row, status: 'active' })), total: projects.length }];
  }
  if (method === 'GET' && (match = /^\/api\/v1\/projects\/([^/]+)\/members$/.exec(path))) {
    const row = project(match[1]);
    return row ? [200, { contacts: row.members.filter(member => member.user_id !== owner).map(member => ({ id: member.user_id, display_name: displayNames[member.user_id] })) }]
      : missing(`project ${match[1]}`);
  }
  // The workflow registry (dev.31): the station reads a project's installs when it claims a work item filed with no
  // lane pin and for the lane reads of its drain, the 工作流 page each mapped AIHub's catalog (the tombstones too) and
  // each mapped project's installs — this AIHub has the registry, no public workflow, and no project installs anything.
  if (method === 'GET' && path === '/api/v1/workflows') return [200, []];
  if (method === 'GET' && (match = /^\/api\/v1\/projects\/([^/]+)\/workflows$/.exec(path))) {
    return project(match[1]) ? [200, { installs: [] }] : missing(`project ${match[1]}`);
  }
  if (method === 'GET' && (match = /^\/api\/v1\/projects\/([^/]+)$/.exec(path))) {
    const row = project(match[1]);
    return row ? [200, { ...row, status: 'active' }] : missing(`project ${match[1]}`);
  }
  // Memory: memory-e2e keeps one sandbox memory.
  if (method === 'GET' && path === '/api/v1/memories/search') {
    return [200, { items: cell === 'memory-e2e' && query.get('project') === 'sandbox' ? [memoryItem] : [], next_cursor: '' }];
  }
  if (method === 'GET' && cell === 'memory-e2e' && path === `/api/v1/memories/${memoryItem.id}`) {
    return query.get('format') === 'content' ? [200, '确认主机健康后再切换。', 'text/plain; charset=utf-8'] : [200, memoryItem];
  }
  // Work items: default holds hubs.items. Its lists filter by project, status, workflow and (dev.31) mine — the key's
  // user filed it, is its assignee or operates the machine of its session: this Cell's station —, newest first, `limit` a
  // page with the cursor of the next, the applied mine echoed; a summary row has no body but says who filed and claimed
  // the work item and where it runs.
  const full = path === '/api/v1/work-items';
  if (method === 'GET' && (full || path === '/api/v1/work-items/summary')) {
    const wanted = (name, value) => !query.get(name) || query.get(name) === value;
    const mine = query.get('mine');
    const operated = row => Boolean(row.session_machine) && row.session_machine === hubs.beats[cell]?.machine_id;
    const owned = row => !mine || ((mine === 'reported' || mine === 'any') && row.reporter === owner) ||
      ((mine === 'assigned' || mine === 'any') && row.assignee === owner) || ((mine === 'ran' || mine === 'any') && operated(row));
    const found = cell !== 'default' ? [] : hubs.items.filter(row => wanted('project', row.project) && wanted('status', row.status) &&
      wanted('bundle', row.bundle_name) && owned(row)).sort((a, b) => a.created_at !== b.created_at ? (a.created_at < b.created_at ? 1 : -1) : (a.id < b.id ? 1 : -1));
    const rest = found.slice(query.get('after') ? found.findIndex(row => hubCursor(row.id) === query.get('after')) + 1 : 0);
    const page = rest.slice(0, Number(query.get('limit') ?? rest.length));
    const summary = ({ content, attrs, labels, project_id, ...row }) => ({ ...row, assignee: row.assignee ?? null });
    return [200, { items: full ? page : page.map(summary), total: found.length, next_cursor: rest.length > page.length ? hubCursor(page.at(-1).id) : '',
      ...(mine ? { mine } : {}) }];
  }
  if (cell === 'default' && (match = /^\/api\/v1\/work-items\/([^/]+)(\/claim|\/session-verify|\/session-end|\/session-attach|\/attrs|\/comments)?$/.exec(path))) {
    const row = hubs.items.find(item => [item.id, encodeURIComponent(item.slug)].includes(match[1]));
    if (row && method === 'GET' && !match[2]) return [200, row];
    if (row && method === 'POST' && match[2] === '/comments') {
      hubs.comments.push(JSON.parse(body).body);
      return [200, {}];
    }
    // A claim retry pins the same snapshot. A pause keeps the holder; only that session may attach again.
    if (row && method === 'POST' && match[2]) {
      const { session_id, machine_id, lane_pin, status } = JSON.parse(body);
      const held = hubs.sessions.get(row.id);
      const same = held && held.session === session_id;
      const at = new Date().toISOString();
      if (match[2] === '/claim' && row.status === 'ready' && !held && session_id && machine_id && lane_pin) {
        hubs.sessions.set(row.id, { session: session_id, machine: machine_id });
        Object.assign(row, { status: 'running', assignee: owner, session_machine: machine_id, session_started_at: at, updated_at: at, lane_pin });
      } else if (match[2] === '/session-verify') {
        return [200, { work_item_id: row.id, matches: Boolean(same), status: row.status, clean_pause: false }];
      } else if (same && match[2] === '/session-end' && row.status === 'running') {
        Object.assign(row, { status, updated_at: at });
        return [200, row];
      } else if (same && held.machine === machine_id && match[2] === '/session-attach' && row.status === 'paused') {
        Object.assign(row, { status: 'running', updated_at: at });
      } else if (!(same && held.machine === machine_id && match[2] === '/claim' && row.status === 'running' &&
          JSON.stringify(lane_pin) === JSON.stringify(row.lane_pin))) return [409, { code: 'CORE-409', detail: 'holder conflict' }];
      return [200, { claim: { work_item_id: row.id, machine_id, bundle_name: row.bundle_name, claimed_at: row.session_started_at, repos: [] }, work_item: row }];
    }
    // The step the work item is at, marked by the engine as each step starts.
    if (row && method === 'PATCH' && match[2] === '/attrs') {
      const { key, value } = JSON.parse(body);
      row.attrs = { ...row.attrs, [key]: value };
      return [200, row];
    }
  }
  // Machines, an admin's read: the Cell's station as its last heartbeat told it, and every other machine that holds a
  // work item — staleMachine's heartbeat stopped a quarter of an hour ago.
  if (method === 'GET' && path === '/api/v1/machines') {
    if (cell !== 'default') return [403, { code: 'AUTH-403', detail: 'admin only' }];
    const { machine_id: station, runtime_version, mode, launcher, role } = hubs.beats[cell];
    const machines = [...new Set([station, ...hubs.items.flatMap(row => row.session_machine ?? [])])].map(id => {
      const age = id === staleMachine ? 900 : id === station ? 5 : 20;
      return { id, operator_id: id === station ? owner : peer, ...(id === station ? { runtime_version, mode, launcher, role } : { runtime_version: 'dev', role: 'runner' }),
        live_wi_ids: id === station ? hubs.beats[cell].live_wi_ids : hubs.items.filter(row => row.session_machine === id).map(row => row.id),
        last_heartbeat_at: new Date(Date.now() - age * 1000).toISOString(), heartbeat_age_seconds: age, stale: id === staleMachine };
    });
    return [200, { machines, stale_after_seconds: 180, count: machines.length }];
  }
  // Team messages: only messages-e2e has conversations.
  if (cell === 'messages-e2e') {
    const last = hubs.sent.length + 1;
    if (method === 'GET' && path === '/api/v1/conversations') {
      return [200, { conversations: [{ id: conversation, kind: 'direct', members: [owner, peer], member_names: displayNames, unread: 1, last_seq: last }] }];
    }
    if (method === 'GET' && path === `/api/v1/conversations/${conversation}/messages`) return [200, { messages: [initialMessage, ...hubs.sent], last_seq: last }];
    if (method === 'POST' && path === '/api/v1/messages/ack') return [200, { ok: true }];
    if (method === 'POST' && path === '/api/v1/messages') {
      const { to, text } = JSON.parse(body);
      if (to !== peer) return [400, { code: 'CORE-400', detail: 'fixture: one direct conversation with ' + peer }];
      const message = { id: `msg_fixture${last + 1}`, seq: last + 1, sender_id: owner, conversation_id: conversation, created_at: createdAt, text };
      hubs.sent.push(message);
      return [200, message];
    }
  }
  if (method === 'GET' && path === '/api/v1/conversations') return [200, { conversations: [] }];
  // The read-only relay uses POST. No remote holder is connected; do not return a made-up snapshot.
  if (cell === 'default' && method === 'POST' && path === progressPath && !query.size &&
      body === JSON.stringify({ work_item: workRow.id })) return missing(`progress for ${workRow.id}`);
  // A work item's detail reads its own run notes: none on any of default's work items.
  if (method === 'GET' && cell === 'default' && (match = /^\/api\/v1\/work-items\/([^/]+)\/notes$/.exec(path)) &&
    hubs.items.some(item => item.id === match[1])) return [200, { notes: [], tickets: [] }];
  hubs.unexpected.push(`${cell} ${method} ${path}`);
  return [404, { code: 'CORE-404', detail: `fixture AIHub: no ${method} ${path}` }];
}

/**
 * One fake AIHub per Cell on its own loopback port. `requests` logs every request (`<cell> <METHOD> <path>?<query>
 * <body>`) for the assertions on what the engine sent, `keys` each Cell's Authorization headers, `unexpected` the
 * requests no fixture answers, `items` the default Cell's work items, `beats` each Cell's last heartbeat and `live` the
 * last live summary each Cell's station sent.
 */
async function startHubs() {
  const hubs = { urls: {}, servers: [], requests: [], keys: new Set(), sent: [], unexpected: [], items: [workRow],
    sessions: new Map(), comments: [], beats: {}, live: {} };
  for (const cell of Object.keys(hubProjects)) {
    const server = httpServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const url = new URL(req.url, 'http://hub.invalid');
        hubs.requests.push(`${cell} ${req.method} ${url.pathname}${url.search} ${body}`.trimEnd());
        hubs.keys.add(`${cell} ${req.headers.authorization}`);
        const [status, answer, type = 'application/json'] = hubAnswer(hubs, cell, req.method, url.pathname, url.searchParams, body);
        res.writeHead(status, { 'content-type': type }).end(typeof answer === 'string' ? answer : JSON.stringify(answer));
      });
    });
    hubs.urls[cell] = `http://${host}:${await listen(server)}`;
    hubs.servers.push(server);
  }
  return hubs;
}

async function writeCells(file, hubs) {
  await file.update('host', { default_models: ['pi:fixture/pi-standard'] }, file.read('host'));
  for (const [hub, key] of [['default', 'default'], ['memory-e2e', 'memory'], ['messages-e2e', 'messages']]) {
    await file.update({ hub }, { server: hubs.urls[hub], api_key: `fixture-key-${key}`, user_id: owner }, file.read({ hub }));
  }
}

/**
 * The engine's lanes (--workflows-dir; it refuses to start when one does not load): a fixture lane of two steps
 * (fix → review) written here, with the shared steps, skills and fragments it resolves (_shared).
 */
async function prepareLanes(lanes) {
  await cp(join(repoDir, 'workflows', '_butler'), join(lanes, '_butler'), { recursive: true });
  await cp(join(repoDir, 'workflows', '_shared'), join(lanes, '_shared'), { recursive: true });
  const lane = join(lanes, 'fixture-lane');
  const steps = join(lane, 'steps');
  await mkdir(steps, { recursive: true });
  await writeFile(join(lane, 'LANE.md'), `---
format: 1
lane: fixture-lane
summary: Workstation fixture lane
max_rework: 2
steps:
  - id: fix
    run: session
    brief: steps/fix.md
  - id: review
    run: session
    brief: steps/review.md
    back: [fix]
---
Fix, then review. Return to fix on review failure.
`);
  await writeFile(join(steps, 'fix.md'), '# Fix\n\nFix the change and hand off.\n');
  await writeFile(join(steps, 'review.md'), '# Review\n\nReview the change and hand off.\n');
  return 2;
}

async function prepareFixtures(root) {
  const fixtures = fileURLToPath(new URL('../../../packages/session/src/adapters/fixtures/', import.meta.url));
  const pi = join(root, 'pi.mjs');
  const claude = join(root, 'claude.mjs');
  // The existing Pi fixture only echoes the user role. Add one assistant frame
  // to its normal RPC turn in this copy so the browser can verify both roles.
  const source = await readFile(join(fixtures, 'pi.mjs'), 'utf8');
  const afterEcho = '      process.stdout.write(bytes.subarray(cut));';
  assert.equal(source.split(afterEcho).length, 2, 'Pi fixture must contain one echo insertion point');
  const defaultTail = `      send({ type: 'agent_end' });
      send({ type: 'agent_settled', aborted: false });
      respond({ disposition: 'started' });
      break;`;
  assert.equal(source.split(defaultTail).length, 2, 'Pi fixture must contain one default-response insertion point');
  const project = new URL('./workstation-project.mjs', import.meta.url).href;
  const args = JSON.stringify([join(repoDir, 'apps/pf/src/main.ts'), join(root, 'turns.jsonl'), claimableItem, stepQuestion]);
  await writeFile(pi, source.replace(afterEcho, `${afterEcho}
      let __projectTurn = false;
      if (process.env.PF_ACTOR === 'butler' || process.env.PF_STEP) {
        __projectTurn = true;
        respond({ disposition: 'started' });
        const { projectTurn } = await import('${project}');
        if (projectTurn(...${args}, command.message) === 'hold') break;
      }
      const content = [{ type: 'text', text: 'Pi fixture 回复：' + command.message }];
      persistMessage('assistant', content);
      send({ type: 'message_end', message: { role: 'assistant', content } });`).replace(defaultTail, `      send({ type: 'agent_end' });
      send({ type: 'agent_settled', aborted: false });
      if (!__projectTurn) respond({ disposition: 'started' });
      break;`), { mode: 0o700 });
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
  return { pi, claude };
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
  const field = settings.getByLabel('主机密钥');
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
  const center = page.locator('.shell-center');
  await center.getByLabel('消息', { exact: true }).fill(prompt);
  const click = () => center.getByRole('button', { name: '发送', exact: true }).click();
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
  const message = mainPane(page).getByRole('region', { name: '会话历史' })
    .locator(`article[data-role="${role}"]:not([data-streaming])`).getByText(text, { exact: true });
  await check(message).toBeVisible();
  assert.equal(await message.textContent(), text);
}

async function verifyExchange(page, { prompt, reply }) {
  await transcript(page, 'user', prompt);
  await transcript(page, 'assistant', reply);
  await check(mainPane(page).getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
}

/**
 * An image-only prompt as the history shows it (history-images.ts): the picture the workstation kept, read from its image
 * route, which zooms on a click and closes on Esc; then the reply.
 */
async function verifyImageExchange(page, reply) {
  const picture = mainPane(page).getByRole('region', { name: '会话历史' }).getByRole('list', { name: '消息图片', exact: true })
    .getByRole('button', { name: '放大查看：消息图片 1', exact: true });
  await check(picture).toBeVisible();
  await expect.poll(() => picture.locator('img').evaluate(image => image.naturalWidth), { timeout }).toBe(1);
  await picture.click();
  const zoom = page.getByRole('dialog', { name: '图片预览：消息图片 1', exact: true });
  await check(zoom).toBeVisible();
  await page.keyboard.press('Escape');
  await check(zoom).toBeHidden();
  await transcript(page, 'assistant', reply);
  await check(mainPane(page).getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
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
  const root = await realpath(await mkdtemp(join(tmpdir(), 'polyforge-workstation-e2e-')));
  // A failure leaves screenshots and logs in evidence/workstation-e2e/ (smoke-evidence.mjs, README「失败证据」).
  const evidence = smokeEvidence('workstation-e2e');
  const password = randomBytes(24).toString('hex');
  // No workspace exists in the settings until the page registers it.
  const workspace = join(root, 'workspace');
  const project = join(workspace, 'project');
  const web = join(root, 'web');
  // Pi and Claude keep their configuration in the default places under the service's HOME, which the station's start
  // precondition wants on the state volume (station-preflight.ts). pf's Host and Cell files live there too
  // (~/.config/polyforge), and the engine's data dir, socket and built-in lanes beside it: nothing reads this machine's
  // own HOME, config or station.
  const home = join(root, 'state', 'home');
  const configDir = join(home, '.config', 'polyforge');
  const data = join(root, 'data');
  const socket = join(root, 'station.sock');
  const laneDir = join(root, 'workflows');
  // Where the engine's capsules clone from and push to (--git-remote-base): one bare repository per work item it claims.
  const gitRemotes = join(root, 'hub-git');
  const claudeConfig = join(home, '.claude');
  const piConfig = join(home, '.pi', 'agent');
  const claudeLog = join(root, 'claude.jsonl');
  let hubs, proxy, service, browser, page;

  async function stopService() {
    if (!service) return;
    const { child, exited } = service;
    service = undefined;
    // SIGTERM drains the engine (W72) beside the pages; the launcher waits 65 s for it.
    const force = setTimeout(() => child.kill('SIGKILL'), 30_000);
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
    const { pi, claude } = await prepareFixtures(root);
    hubs = await startHubs();
    const configPath = join(configDir, 'config.toml');
    const file = configFile(configPath);
    await writeCells(file, hubs);
    const laneSteps = await prepareLanes(laneDir);
    async function turns() {
      const text = await readFile(join(root, 'turns.jsonl'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const events = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      const failure = events.find(e => e.error);
      if (failure) throw new Error(failure.error);
      return events;
    }
    // The engine runs git for a capsule: git alone joins the station's PATH, and the capsule's commits get an author.
    const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    await mkdir(join(root, 'bin'));
    await symlink(git, join(root, 'bin', 'git'));
    const claimable = join(gitRemotes, `${claimableItem}.git`);
    execFileSync(git, ['init', '--bare', '--quiet', claimable], { timeout });
    execFileSync(git, ['--git-dir', claimable, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { timeout });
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

    // The station as the launcher starts it (launcher/components.mjs startStation): the engine's launch flags, the
    // engine in process; ready once the pages listen and the engine's socket answers GET /status.
    async function startService() {
      const child = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', 'src.ts',
        '--config', configPath, '--data-dir', data, '--workflows-dir', laneDir, '--git-remote-base', gitRemotes,
        '--pi-bin', pi, '--heartbeat-every', '1s'], {
        cwd: serviceDir, stdio: ['ignore', 'pipe', 'pipe'], env: {
          // Node's directory, the fixtures', then the system's (python3, flock, sh beside a Node that is not /usr/bin's)
          PATH: `${dirname(process.execPath)}:${join(root, 'bin')}:/usr/bin:/bin`,
          GIT_AUTHOR_NAME: 'E2E', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'E2E', GIT_COMMITTER_EMAIL: 'e2e@example.invalid',
          HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'),
          POLYFORGE_DATA_DIR: data,
          PF_DAEMON_SOCKET: socket,
          PF_STATION_PASSWORD: password,
          PF_STATION_ORIGIN: origin,
          PF_STATION_PORT: String(port),
          PF_STATION_WORKSPACE: workspace,
          PF_STATION_STATE: join(root, 'state'),
          PF_STATION_WEB: web,
          PF_STATION_PI: pi,
          PF_STATION_PI_FIXTURE_TRANSCRIPT: '1',
          PF_STATION_CLAUDE: claude,
          // No Bundle's pf: this host runs from a source tree (settings-service.ts installedBundle).
          PF_STATION_PF: join(root, 'absent-pf'),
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
        (async () => {
          await check.poll(() => stdout).toContain(`Workstation listening on ${host}:${port}\n`);
          await expect.poll(() => engineStatus(socket), { timeout: 60_000 }).toBe(200);
        })(),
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
    assert.deepEqual(Object.fromEntries(harnesses.map(({ id, state }) => [id, state])), { pi: 'ready', claude: 'ready', antigravity: 'missing' });
    console.log('PASS workstation detects both existing harnesses without installing');

    // Register by path before selecting projects so all bindings use the page's version.
    const sidebar = page.getByRole('complementary', { name: '会话导航', exact: true });
    await sidebar.getByRole('button', { name: '添加工作空间', exact: true }).click();
    const addDialog = page.getByRole('dialog', { name: '添加工作空间', exact: true });
    const projectReal = await realpath(project);
    const pathField = addDialog.getByLabel('目录路径');
    await pathField.fill(project);
    await addDialog.getByRole('button', { name: '转到', exact: true }).click();
    await check(pathField).toHaveValue(projectReal);
    const currentFix = addDialog.getByRole('option').filter({ has: page.locator('.workspace-add-dir-name', { hasText: /^\.$/ }) })
      .getByRole('button', { name: '固定', exact: true });
    const added = await postResponse(page, '/api/workspaces/register', null, () => currentFix.click());
    assert.equal(added.status(), 200);
    assert.deepEqual(added.request().postDataJSON(), { path: projectReal });
    await check(addDialog.locator('.workspace-add-location')).toHaveText(`主机位置：${projectReal}`);
    await addDialog.getByRole('button', { name: '完成', exact: true }).click();
    const registered = () => file.read({ workspace: project });
    assert.equal(registered().value.name, 'project');
    assert.deepEqual(registered().value.project ?? {}, {});
    await sidebar.getByRole('button', { name: '设置', exact: true }).click();
    const initDialog = page.getByRole('dialog', { name: '设置', exact: true });
    await initDialog.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: '工作空间', exact: true }).click();
    await initDialog.getByRole('navigation', { name: '工作空间列表', exact: true }).getByRole('button', { name: /^project/ }).click();
    const initDetail = initDialog.getByRole('region', { name: '工作空间详情' });
    await initDetail.getByRole('tab', { name: '项目绑定', exact: true }).click();
    for (const [hub, name] of [['default', 'polyforge'], ['memory-e2e', 'sandbox']]) {
      const binding = initDetail.getByRole('region', { name: `AIHub ${hub}`, exact: true });
      const [reply] = await Promise.all([
        page.waitForResponse(r => new URL(r.url()).pathname === '/api/workspaces/binding' && r.request().method() === 'PUT'),
        binding.getByRole('checkbox', { name: new RegExp(`^${name}`) }).check(),
      ]);
      assert.equal(reply.status(), 200);
      assert.equal((await reply.json()).init.memoryPolicy, 'unchanged');
      assert.equal(registered().value.project[name].hub, hub);
      await check(binding.getByRole('checkbox', { name: new RegExp(`^${name}`) })).toBeChecked();
    }
    await initDetail.getByRole('tab', { name: '维护', exact: true }).click();
    await initDetail.getByRole('button', { name: '重新初始化', exact: true }).click();
    await check(initDetail.getByRole('list', { name: '初始化结果' }).getByRole('listitem'))
      .toHaveText([/^AIHub default已初始化。$/, /^AIHub memory-e2e已初始化。$/]);
    await initDialog.getByRole('button', { name: '关闭设置', exact: true }).click();
    await check(sidebar.getByTitle(project, { exact: true })).toContainText('default·polyforge memory-e2e·sandbox');
    const policies = () => Object.values(registered().value.project).filter(row => row.memory_policy).map(row => row.hub).sort();
    assert.deepEqual(policies(), []);
    assert.match(await readFile(join(project, 'AGENTS.md'), 'utf8'), /^<!-- polyforge:managed:version="1\.0" -->\n<!-- polyforge:layout -->\n/);
    for (const dir of ['capsules', 'scratch/raw', 'scratch/tasks', 'scratch/sessions']) assert.ok((await stat(join(project, dir))).isDirectory(), dir);
    assert.equal((await stat(configPath)).mode & 0o777, 0o600);
    console.log('PASS the add dialog registers a directory and 维护 initializes each mapped connection');

    const bindMark = hubs.requests.length;
    const bindingHash = async () => {
      const index = await page.request.get(`${origin}/api/workspaces`);
      assert.equal(index.status(), 200);
      return (await index.json()).cells.find(row => row.profile === 'messages-e2e').configHash;
    };
    const unbound = await bindingHash();
    assert.ok(unbound);
    const beforeBinding = registered();
    await sidebar.getByRole('button', { name: '设置', exact: true }).click();
    const bindDialog = page.getByRole('dialog', { name: '设置', exact: true });
    // Workspaces are a settings page of their own (dev.30).
    await bindDialog.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: '工作空间', exact: true }).click();
    await bindDialog.getByRole('navigation', { name: '工作空间列表', exact: true }).getByRole('button', { name: /^project/ }).click();
    // Its bindings are the workspace's 项目绑定 tab (dev.31 SETLAYOUT).
    await bindDialog.getByRole('region', { name: '工作空间详情' }).getByRole('tab', { name: '项目绑定', exact: true }).click();
    const messagesCell = bindDialog.getByRole('region', { name: '工作空间详情' }).getByRole('region', { name: 'AIHub messages-e2e', exact: true });
    // The Cell's projects are ticked in place: a tick saves.
    const [bound] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/workspaces/binding' && response.request().method() === 'PUT'),
      messagesCell.getByRole('checkbox', { name: /^teamroom/ }).check(),
    ]);
    assert.equal(bound.status(), 200);
    await check(messagesCell.getByRole('checkbox', { name: /^teamroom/ })).toBeChecked();
    await check(messagesCell.getByRole('alert')).toHaveCount(0);
    // Binding checks the repos before submit, then reconcile reads the AIHub project settings.
    assert.equal(hubs.requests.slice(bindMark).filter(line => line === 'messages-e2e GET /api/v1/projects/teamroom').length, 2);
    assert.equal(bound.request().postDataJSON().expectHash, unbound);
    const updated = (await bound.json()).configHash;
    assert.notEqual(updated, unbound);
    assert.equal(updated, await bindingHash());
    assert.notEqual(registered().cas, beforeBinding.cas);
    assert.equal(registered().value.project.teamroom.hub, 'messages-e2e');
    // Binding writes only the hub mapping; project memory policy lives in AIHub settings, not config.toml.
    assert.deepEqual(policies(), []);
    assert.deepEqual(Object.keys(registered().value.project.teamroom), ['hub']);
    const staleBinding = await page.request.put(`${origin}/api/workspaces/binding`, {
      headers: { origin }, data: { ...bound.request().postDataJSON(), projects: [] },
    });
    assert.equal(staleBinding.status(), 409);
    assert.equal(updated, await bindingHash());
    assert.equal(registered().value.project.teamroom.hub, 'messages-e2e');
    await bindDialog.getByRole('button', { name: '关闭设置', exact: true }).click();
    console.log('PASS settings validates the project, binds with the version read, writes only the hub mapping and refuses a stale edit');

    const ids = new Map();
    for (const exchange of exchanges) {
      const id = await createSession(page, 'project', exchange.harness);
      ids.set(exchange.harness, id);
      const model = mainPane(page).getByRole('button', { name: '选择模型', exact: true });
      const effort = mainPane(page).getByRole('button', { name: '选择 Effort', exact: true });
      const pi = exchange.harness === 'pi';
      await model.click();
      await page.getByRole('option', { name: pi ? /^Pi Standard fixture$/ : /^Claude Opus Fixture/ }).click();
      await effort.click();
      await page.getByRole('option', { name: pi ? '极高' : '最高', exact: true }).click();
      await check(effort).toHaveText(pi ? 'Effort 极高' : 'Effort 最高');
      // Before the runtime reports, the model title names only the requested model.
      await check(model).not.toHaveAttribute('title', /运行时/);
      const permission = mainPane(page).getByRole('button', { name: /^会话权限，/ });
      // The menu is the host's preset table for this harness (GET …/permissions): the presets by name and strength
      // tag, all startable here (Pi's under the policy extension); a preset this host cannot start would be listed, not
      // choosable, with the host's own reason.
      const permissionsRead = await page.request.get(`${origin}/api/sessions/${id}/permissions`);
      assert.equal(permissionsRead.status(), 200);
      const table = await permissionsRead.json();
      const caption = preset => preset.tag ? `${preset.label} · ${preset.tag}` : preset.label;
      assert.deepEqual(table.presets.map(preset => [preset.id, caption(preset)]), [['allow-all', '全部放行'], ['ask', '按需确认 · 软约束'],
        ['guard', '防误操作 · 软约束']]);
      assert.deepEqual(table.presets.filter(preset => preset.available).map(preset => preset.id), ['allow-all', 'ask', 'guard']);
      assert.equal(table.requested.id, 'allow-all');
      assert.equal(table.active, null);
      await permission.click();
      const permissionMenu = page.getByRole('menu', { name: `${pi ? 'pi' : 'Claude Code'} · 会话权限`, exact: true });
      await check(permissionMenu.getByRole('menuitemradio')).toHaveCount(3);
      for (const preset of table.presets) {
        const item = permissionMenu.getByRole('menuitemradio', { name: caption(preset), exact: true });
        await check(item).toHaveAttribute('aria-checked', String(preset.id === 'allow-all'));
        if (preset.available) {
          await check(item).not.toHaveAttribute('aria-disabled', 'true');
          await check(item).toHaveAttribute('aria-description', preset.description);
        } else {
          assert.ok(preset.reason, `${exchange.harness} ${preset.id} is refused with a reason`);
          await check(item).toHaveAttribute('aria-disabled', 'true');
          await check(item).toHaveAttribute('aria-description', `${preset.description}本机不可用：${preset.reason}`);
        }
      }
      if (pi) await page.keyboard.press('Escape');
      else {
        await permissionMenu.getByRole('menuitemradio', { name: '按需确认 · 软约束', exact: true }).click();
        await check(permission).toHaveAccessibleName(/^会话权限，已请求 按需确认 · 软约束，/);
      }
      await sendOpeningStream(page, id, exchange.prompt);
      await verifyExchange(page, exchange);
      if (!pi) await check(permission).toHaveAccessibleName('会话权限，已请求 按需确认 · 软约束，当前生效 按需确认 · 软约束');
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
    for (const name of ['在 project 新建会话', '新建对话']) {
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
    await check(mainPane(page).getByText(/实时事件已连接/)).toHaveCount(2);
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
    // 排队 waits in the page for the turn's end (Pi's as Claude's): nothing goes to the host, and 撤销 takes it out.
    let queuedPosts = 0;
    const countQueued = request => { if (request.method() === 'POST' && request.postData()?.includes('请在本轮结束后执行')) queuedPosts++; };
    page.on('request', countQueued);
    await mainPane(page).getByRole('textbox', { name: '消息', exact: true }).fill('请在本轮结束后执行');
    await mainPane(page).getByRole('button', { name: '排队', exact: true }).click();
    const queue = mainPane(page).getByRole('region', { name: '待发送', exact: true });
    const held = queue.getByRole('listitem').filter({ hasText: '请在本轮结束后执行' });
    await check(held).toHaveAttribute('data-state', 'held');
    await check(held.getByRole('status')).toHaveCount(0);
    await held.getByRole('button', { name: '撤销', exact: true }).click();
    await check(held).toHaveCount(0);
    page.off('request', countQueued);
    assert.equal(queuedPosts, 0);
    await mainPane(page).getByRole('textbox', { name: '消息', exact: true }).fill('先完成当前工具步骤');
    const guided = await postResponse(page, `/api/agent/${piId}`, 'prompt', () => mainPane(page).getByRole('button', { name: '引导', exact: true }).click());
    assert.equal(guided.status(), 200);
    assert.equal(guided.request().postDataJSON().streamingBehavior, 'steer');
    const piSteer = queue.getByRole('listitem').filter({ hasText: '先完成当前工具步骤' });
    await check(piSteer).toHaveAttribute('data-state', 'delivered');
    await check(piSteer.getByRole('status')).toHaveCount(0);
    const stopped = await postResponse(page, `/api/agent/${piId}`, 'abort', () => mainPane(page).getByRole('button', { name: '停止', exact: true }).click());
    assert.equal(stopped.status(), 200);
    await check(mainPane(page).getByText('已暂停', { exact: true })).toBeVisible();
    await check(mainPane(page).getByRole('button', { name: '恢复', exact: true })).toBeVisible();
    // Stopped before Pi took it in: it says so, to be retried or taken back.
    await check(queue.getByRole('listitem').getByRole('alert')).toHaveText(['未送达：回合已停止，这条消息没有送达。']);
    await piSteer.getByRole('button', { name: '撤销', exact: true }).click();
    await check(queue).toHaveCount(0);
    console.log('PASS Pi browser steer, follow-up, the send queue and stop');

    await page.getByRole('button', { name: new RegExp(`^${exchanges[1].prompt} `) }).click();
    const claudeId = ids.get('claude');
    await send(page, claudeId, 'approve');
    const permission = mainPane(page).getByRole('button', { name: '允许一次', exact: true });
    await check(permission).toBeVisible();
    const answered = await postResponse(page, `/api/agent/${claudeId}`, 'extension_ui_response', () => permission.click());
    assert.equal(answered.status(), 200);
    await check(permission).toBeHidden();
    await verifyExchange(page, { prompt: 'approve', reply: '你好，allow' });
    console.log('PASS Claude permission answer reaches native CLI');

    await send(page, claudeId, 'tool sequence');
    const tools = mainPane(page).getByRole('region', { name: '工具活动' });
    await check(tools.getByText('已完成', { exact: true }).first()).toBeVisible();
    await check(tools.getByText('结果未知', { exact: true })).toBeVisible();
    const missingFile = tools.locator('summary').filter({ hasText: 'not found' });
    await check(missingFile.getByText('失败', { exact: true })).toBeVisible();
    await missingFile.click();
    const toolResult = missingFile.locator('..').getByLabel('工具结果', { exact: true });
    await check(toolResult).toBeVisible();
    await check(toolResult).toHaveText('not found');
    await check(mainPane(page).getByRole('status').filter({ hasText: /^空闲$/ })).toBeVisible();
    console.log('PASS Claude live tool completion, error output, and unknown result');

    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=';
    const fileInput = mainPane(page).locator('.session-attachments input[type=file]');
    const pendingAttachments = mainPane(page).getByRole('list', { name: '待发送附件', exact: true });
    await fileInput.setInputFiles({ name: 'pixel.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await check(pendingAttachments.getByRole('listitem').filter({ hasText: 'pixel.png' })).toBeVisible();
    await check(mainPane(page).getByRole('textbox', { name: '消息', exact: true })).toHaveValue('');
    const sent = await postResponse(page, `/api/agent/${claudeId}`, 'prompt', () => mainPane(page).getByRole('button', { name: '发送', exact: true }).click());
    assert.equal(sent.status(), 200);
    assert.deepEqual(sent.request().postDataJSON(), { type: 'prompt', message: '', images: [{ type: 'image', mimeType: 'image/png', data: png }] });
    await verifyImageExchange(page, '你好，received 1 image(s)');
    await check(pendingAttachments).toHaveCount(0);
    console.log('PASS browser sends an image-only prompt through the workstation to Claude; the history shows the picture and zooms it');

    const uploaded = page.waitForResponse(response => /^\/api\/sessions\/[^/]+\/uploads$/.test(new URL(response.url()).pathname) &&
      response.request().method() === 'POST');
    await fileInput.setInputFiles({ name: 'review notes.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment content\n') });
    const composer = mainPane(page).getByRole('textbox', { name: '消息', exact: true });
    const upload = await uploaded;
    assert.equal(upload.status(), 200);
    const attachmentPath = (await upload.json()).path;
    assert.match(attachmentPath, /^\.polyforge-attachments\/[a-f0-9-]{36}-review_notes\.txt$/);
    assert.equal(await readFile(join(project, attachmentPath), 'utf8'), 'attachment content\n');
    // The draft stays empty: the file is a pending attachment that the send appends as @path.
    await check(pendingAttachments.getByRole('listitem').filter({ hasText: 'review notes.txt' })).toBeVisible();
    await check(composer).toHaveValue('');
    await mainPane(page).getByRole('button', { name: '移除附件 review notes.txt', exact: true }).click();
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
    await page.getByRole('button', { name: '运行态', exact: true }).click();
    await check(page.getByRole('complementary', { name: '运行态', exact: true })).toBeVisible();
    await page.getByRole('button', { name: '记忆', exact: true }).click();
    await check(page.getByRole('heading', { name: '记忆', exact: true })).toBeVisible();
    await check(page.getByRole('complementary', { name: '运行态', exact: true })).toHaveCount(0);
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
    await check(page.getByRole('heading', { level: 1, name: '工单', exact: true })).toBeAttached();
    await check(page.getByRole('complementary', { name: '运行态', exact: true })).toHaveCount(0);
    const workList = page.getByRole('region', { name: '工单列表', exact: true });
    await workList.getByRole('button', { name: /验证工单与运行侧栏/ }).click();
    const workDetail = page.getByRole('region', { name: '工单详情', exact: true });
    await check(workDetail).toContainText('验证工单详情来自主机。');
    // The merged step view (ui#21) reads the run ledger alone: a work item this host holds no run of
    // says so, and none of its per-step settings render here — the dashboard keeps the Hub-asked view.
    await check(workDetail.getByRole('region', { name: '执行步骤', exact: true })
      .getByText('本机没有此工单的运行记录，没有可读的执行步骤。', { exact: true })).toBeVisible();
    await check(workDetail.getByRole('region', { name: '步骤设置', exact: true })).toHaveCount(0);
    assert.deepEqual(hubs.unexpected, []);
    await page.getByRole('navigation', { name: '工作分类', exact: true }).getByRole('button', { name: '任务', exact: true }).click();
    // The engine's task list: no task ran on this station.
    await check(page.getByRole('region', { name: '任务列表', exact: true })).toContainText('暂无任务');
    await sidebar.getByRole('button', { name: / Claude Code$/ }).click();
    await check(composer).toBeVisible();
    console.log('PASS sidebar work navigation opens a full page with the AIHub item and the engine\'s execution and task state');

    const settings = await page.request.get(`${origin}/api/settings`);
    assert.equal(settings.status(), 200);
    const settingsState = await settings.json();
    // pf run from source carries no release stamp (__PF_VERSION__): the engine's version is dev.
    assert.equal(settingsState.version, 'dev');
    assert.deepEqual(settingsState.cells.map(cell => [cell.id, cell.state]), [['default', 'serving'], ['memory-e2e', 'serving'], ['messages-e2e', 'serving']]);
    // The lanes left the settings for the rail's 工作流 page (dev.28 WF design §8): the workspace's lane set, as pf judges it.
    assert.equal(Object.hasOwn(settingsState, 'workflows'), false);
    await sidebar.getByRole('button', { name: '工作流', exact: true }).click();
    const installedLane = page.getByRole('navigation', { name: '工作流列表', exact: true }).getByRole('region', { name: '已安装', exact: true })
      .getByRole('button');
    await check(installedLane).toHaveCount(1);
    await check(installedLane).toContainText('fixture-lane');
    await check(installedLane).toContainText('内置');
    const selection = new URLSearchParams({ workspace: project, project: 'polyforge' });
    const lanes = await page.request.get(`${origin}/api/lanes?${selection}`);
    assert.equal(lanes.status(), 200);
    assert.deepEqual((await lanes.json()).lanes.map(row => [row.name, row.source]), [['fixture-lane', 'factory']]);
    selection.set('name', 'fixture-lane');
    const definition = await page.request.get(`${origin}/api/lanes/read?${selection}`);
    assert.equal(definition.status(), 200);
    assert.equal((await definition.json()).header.steps.length, laneSteps);
    await sidebar.getByRole('button', { name: / Claude Code$/ }).click();
    await check(composer).toBeVisible();
    console.log('PASS settings returns the engine\'s Cells, and the 工作流 page lists the lane set pf judges');

    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    const settingsDialog = page.getByRole('dialog', { name: '设置', exact: true });
    await settingsDialog.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: 'Harness', exact: true }).click();
    const harnessSettings = settingsDialog.getByRole('region', { name: 'Harness 设置', exact: true });
    const harnessList = harnessSettings.getByRole('navigation', { name: 'Harness 列表', exact: true });
    const piSettings = harnessList.getByRole('button', { name: 'Pi', exact: true });
    const claudeSettings = harnessList.getByRole('button', { name: 'Claude Code', exact: true });
    const detail = harnessSettings.getByRole('region', { name: 'Harness 详情', exact: true });
    const authorization = detail.getByRole('region', { name: '授权状态（登录）', exact: true });
    const nativeLogin = authorization.getByRole('region', { name: 'Claude Code 登录', exact: true });
    await check(piSettings).toHaveAttribute('aria-pressed', 'true');
    await check(nativeLogin).toHaveCount(0);
    // 添加连接 opens a blank third-party form in place (a preset provider's key is 「添加 API Key」); Enter adds it.
    await authorization.getByRole('button', { name: '添加连接', exact: true }).click();
    const connectionEditor = authorization.getByRole('group', { name: '添加连接', exact: true });
    await check(connectionEditor.getByRole('tab')).toHaveCount(0);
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
    // A Harness's tabs (dev.31 SETLAYOUT): 安装与登录 (its authorization), 模型, 默认值.
    const harnessTab = name => detail.getByRole('tab', { name, exact: true });
    // 选择模型: the host cannot reach this gateway's list, so the model ID is typed by hand and added at once.
    await harnessTab('模型').click();
    const modelGroup = detail.getByRole('region', { name: '已配置连接 · 测试第三方连接', exact: true });
    await modelGroup.getByRole('button', { name: '选择模型', exact: true }).click();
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
    // The model's own row (its <summary>); the picker stays open, its failed read keeps a 「详情」 summary of its own.
    await check(modelGroup.locator('.pf-settings-model-row summary')).toContainText('fixture-third-party');
    console.log('PASS browser adds a Pi connection in place and its first model by hand without returning its API key');

    await harnessTab('安装与登录').click();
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
    await harnessTab('默认值').click();
    const defaults = detail.getByRole('region', { name: '默认值', exact: true });
    const defaultModel = defaults.getByRole('combobox', { name: /新会话默认模型/ });
    const defaultEffort = defaults.getByRole('combobox', { name: /新会话默认思考档位/ });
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

    await page.getByRole('button', { name: '终端', exact: true }).click();
    const shell = page.getByRole('complementary', { name: '终端', exact: true });
    // Opening Shell starts 「终端 1」 by itself.
    await check(shell.getByRole('status')).toHaveText('已连接');
    const shellInput = shell.locator('.xterm-helper-textarea');
    await shellInput.focus();
    await page.keyboard.type("printf '%s%s\\n' 'SHELL-' 'E2E-OK'");
    await page.keyboard.press('Enter');
    await check(shell.locator('.xterm-rows')).toContainText('SHELL-E2E-OK');
    await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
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
    await check.poll(() => hubs.requests.filter(line => line.startsWith('messages-e2e POST /api/v1/messages/ack ')))
      .toEqual([`messages-e2e POST /api/v1/messages/ack ${JSON.stringify({ conversation_id: conversation, seq: 1 })}`]);
    // The page knows its owner from the Cell's AIHub (whoami): this Cell's file names no user_id.
    assert.ok(hubs.requests.includes('messages-e2e GET /api/v1/me'));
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
    assert.deepEqual(hubs.sent.map(message => message.text), ['升级安排已核对。']);
    await team.getByRole('button', { name: '关闭团队消息栏', exact: true }).click();
    await composer.fill('');
    console.log('PASS browser reads and quotes team messages and sends exactly one explicit reply to the Cell\'s AIHub');

    await send(page, claudeId, 'browser-steer');
    const steerButton = mainPane(page).getByRole('button', { name: '引导', exact: true });
    await check(steerButton).toBeVisible();
    await check(mainPane(page).getByRole('button', { name: '排队', exact: true })).toBeDisabled();
    await mainPane(page).getByRole('textbox', { name: '消息', exact: true }).fill('先确认目录');
    await check(mainPane(page).getByRole('button', { name: '停止', exact: true })).toBeEnabled();
    const steered = await postResponse(page, `/api/agent/${claudeId}`, 'prompt', () => steerButton.click());
    assert.equal(steered.status(), 200);
    assert.equal(steered.request().postDataJSON().streamingBehavior, 'steer');
    await verifyExchange(page, { prompt: '先确认目录', reply: '引导已处理：先确认目录' });
    console.log('PASS browser Claude steer is attributed, acknowledged and displayed');

    // The page keeps its UI state on the workstation, not in the browser profile.
    await page.getByRole('button', { name: /^主题：/ }).click();
    await page.getByRole('menu', { name: '主题', exact: true }).getByRole('menuitemradio', { name: '深色', exact: true }).click();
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
    const restoredTools = mainPane(page).getByRole('region', { name: '工具活动' });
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
    const userMessage = text => mainPane(page).getByRole('region', { name: '会话历史' }).locator('article[data-role="user"]')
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
      const transcript = mainPane(page).getByRole('region', { name: '会话历史' });
      await check(transcript.getByText(anchor, { exact: true })).toHaveCount(0);
      const child = await (await page.request.get(`${origin}/api/sessions/${sessionId}`)).json();
      assert.equal(child.sessionId, sessionId);
      assert.deepEqual(await (await page.request.get(sourceUrl)).json(), before);
      console.log(`PASS ${exchange.harness} browser fork preserves the prefix, creates a new session, and preserves source history`);

      // The fork's tab is open: edit its first prompt in place.
      await userMessage(exchange.prompt).hover();
      await userMessage(exchange.prompt).getByRole('button', { name: '从此处编辑', exact: true }).click();
      const input = page.locator('.shell-center').getByRole('textbox', { name: '消息', exact: true });
      await check(input).toHaveValue(exchange.prompt);
      const rewritten = `改写：${exchange.prompt}`;
      await input.fill(rewritten);
      const edited = await postResponse(page, `/api/agent/${sessionId}`, 'prompt',
        () => page.locator('.shell-center').getByRole('button', { name: '发送', exact: true }).click());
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
        // The refused message stays where it went with the reason, 重试 and 改后重发; 改后重发 puts the
        // draft and its staged edit back in the composer.
        const refused = transcript.locator('article[data-pending]').filter({ hasText: rewritten });
        await check(refused.getByRole('alert').filter({ hasText: '新会话' })).toBeVisible();
        await check(input).toHaveValue('');
        await check(transcript.getByText(exchange.prompt, { exact: true })).toBeVisible();
        await refused.getByRole('button', { name: '改后重发', exact: true }).click();
        await check(refused).toHaveCount(0);
        await check(input).toHaveValue(rewritten);
        await check(userMessage(exchange.prompt)).toHaveAttribute('data-editing', 'true');
        console.log('PASS claude 从此处编辑 refuses a first prompt, keeps the message with 改后重发 and the history');
      }
    }

    // A10: submit wakes the project butler. Only its run start claims the item; fix asks, then the butler pauses it.
    const filed = dashboardItems(Date.now());
    const localItem = filed[0];
    hubs.items.push(...filed);
    const queued = await engineCall(socket, 'POST', `/jobs/${localItem.id}/claim`, {});
    assert.deepEqual([queued.status, queued.json.state, queued.json.accepted, queued.json.work_item_id],
      [200, 'queued', true, localItem.id], JSON.stringify(queued.json));
    const engineJobs = async () => (await engineCall(socket, 'GET', '/status')).json.jobs.map(job => [job.work_item_id, job.status]);
    const watch = async () => (await engineCall(socket, 'GET', `/jobs/${localItem.id}/watch`)).json;
    await expect.poll(async () => {
      const events = await turns();
      return [events.find(e => e.started)?.started, localItem.status, hubs.comments.length, events.find(e => e.sent)?.question];
    }, { timeout: 60_000 }).toEqual([localItem.id, 'paused', 1, stepQuestion]);
    assert.equal(localItem.lane_pin.name, 'fixture-lane');
    const paused = await watch();
    assert.equal(paused.job.status, 'needs_owner');
    assert.deepEqual(paused.events.map(e => e.kind), ['run.opened', 'step.started', 'step.handed_off', 'decision']);
    const decision = paused.events.at(-1).body;
    assert.deepEqual([decision.action, decision.why], ['park', stepQuestion]);
    const question = (await turns()).find(e => e.sent);
    assert.equal(question?.question, stepQuestion);
    const inbox = await engineCall(socket, 'GET', '/msg/inbox?project=polyforge&for=owner&unread=true');
    assert.deepEqual(inbox.json.map(m => [m.id, m.ref.wi, m.text]), [[question.sent, localItem.id, stepQuestion]]);
    assert.match(hubs.comments[0], new RegExp(`ledgerSeq=${paused.last_seq}\\b`));
    await expect.poll(async () => [await engineJobs(), hubs.live.default?.summary.slots.busy,
      hubs.beats.default.live_wi_ids ?? []], { timeout: 30_000 }).toEqual([[], 0, []]);
    const stationMachine = (await engineCall(socket, 'GET', '/status')).json.machine_id;
    assert.equal(localItem.session_machine, stationMachine);

    const dashReads = [];
    const noteDashRead = sent => {
      const { pathname } = new URL(sent.url());
      if (pathname.startsWith('/api/dashboard')) dashReads.push(`${sent.method()} ${pathname}`);
    };
    page.on('request', noteDashRead);
    const dashMark = hubs.requests.length;
    // What the station sent its AIHub since then that is not a read, the engine's own heartbeat and session check aside.
    const hubWrites = () => hubs.requests.slice(dashMark).filter(line => line.startsWith('default ') && !line.startsWith('default GET ') &&
      !line.startsWith('default POST /api/v1/machines/heartbeat ') && !line.startsWith(`default POST /api/v1/work-items/${localItem.id}/session-verify `));
    const rail = page.getByRole('complementary', { name: '会话导航', exact: true });
    const dash = page.getByRole('main', { name: 'AIHub', exact: true });
    const dashTab = name => dash.getByRole('navigation', { name: 'AIHub 子页', exact: true }).getByRole('button', { name, exact: true });
    const metric = name => dash.getByRole('region', { name, exact: true }).locator('.dash-metric-value');
    const lens = dash.getByRole('group', { name: '视角', exact: true });
    const dashList = dash.getByRole('table', { name: '执行列表', exact: true });
    const dashRows = dashList.locator('tbody tr:not(.dash-group)');
    const dashStatus = name => dash.getByRole('group', { name: '状态', exact: true }).getByRole('button', { name });
    const pager = dash.locator('.dash-pager');
    const dashSettings = page.getByRole('dialog', { name: '设置', exact: true });
    const dashSettingsAt = dashSettings.getByRole('navigation', { name: '设置分类', exact: true }).locator('[aria-current="page"]');
    // AIHub's 连接, 项目 and 用户 are the tabs of one page on a desktop (dev.31 SETLAYOUT): 详情, 项目, 用户.
    const dashSettingsTab = dashSettings.getByRole('tablist', { name: 'AIHub 页签', exact: true }).locator('[aria-selected="true"]');
    // Nothing on the page writes: no operation button, none named for a change, and none of the words a page may not say.
    const expectReadOnly = async () => {
      await check(dash.locator('.dash-loading')).toHaveCount(0);
      await check(dash.locator('.dash-op')).toHaveCount(0);
      await check(dash.getByRole('button', { name: /保存|删除|添加|新建|编辑|修改|创建|提交/ })).toHaveCount(0);
      const text = await dash.innerText();
      for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.ok(!text.includes(word), `the AIHub page says ${word}`);
    };

    // 运行态势: the page opens on the first AIHub, and — its key being an AIHub admin's — on 运维视角.
    await rail.getByRole('button', { name: 'AIHub', exact: true }).click();
    await check(dash.getByRole('combobox', { name: 'AIHub', exact: true })).toHaveValue('default');
    await check(dash.getByText('以 E2E 身份（管理员）')).toBeVisible();
    await check(lens.getByRole('button', { name: '运维视角', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await check(dashTab('运行态势')).toHaveAttribute('aria-current', 'page');
    await check(metric('运行中')).toHaveText('27');
    await check(metric('排队深度')).toHaveText('2');
    await check(metric('排队已等待')).toHaveText(/^p50 1\d 分钟$/);
    await check(dash.getByRole('region', { name: '排队已等待', exact: true })).toContainText(/p95 4\d 分钟/);
    await check(metric('等待答复')).toHaveCount(0);
    await check(metric('机器失联')).toHaveText('1');
    const attention = dash.getByRole('region', { name: /^需要关注/ });
    await check(attention.getByRole('heading')).toHaveText('需要关注（3）');
    await check(attention.locator('.dash-row .dash-ref')).toHaveText(['#310', '#311', '#301']);
    await check(attention.locator('li').nth(0).locator('.dash-tag')).toHaveText(['持有机器已失联', '暂停']);
    await check(attention.locator('li').nth(1).locator('.dash-tag')).toHaveText(['搁置']);
    await check(attention.locator('li').nth(2).locator('.dash-tag')).toHaveText(['暂停']);
    const byProject = dash.getByRole('region', { name: '项目分布', exact: true }).getByRole('row', { name: /^polyforge/ });
    await check(byProject.getByRole('cell')).toHaveText(['27', '2', '1', '已绑定']);
    await expectReadOnly();

    // 执行 at 运行中 (dev.31): every running work item at once — one read at the AIHub, no cursor —, the longest-running
    // first and 25 a page here, each with what its host's live summary says: the other machine sends none (its version
    // says so).
    await dashTab('执行').click();
    await check(dashStatus(/^运行中/)).toHaveText('运行中 27');
    await check(dashRows).toHaveCount(25);
    await check(pager.locator('span')).toHaveText('第 1–25 条，共 27 条');
    await check(dashList.locator('td[data-label="机器"]').filter({ hasText: remoteMachine })).toHaveCount(25);
    await check(dashRows.first().locator('td[data-label="步骤"]')).toHaveText('—该机器版本不上报（dev）');
    await pager.getByRole('button', { name: '下一页', exact: true }).click();
    await check(pager.locator('span')).toHaveText('第 26–27 条，共 27 条');
    await check(dashRows).toHaveCount(2);
    await check(dashList.getByRole('row', { name: /#301/ })).toHaveCount(0);
    await check(dashList.getByRole('row', { name: /#286/ })).toBeVisible();
    const runningReads = hubs.requests.slice(dashMark).filter(line => line.startsWith('default GET /api/v1/work-items?'))
      .map(line => new URL(line.split(' ')[2], 'http://hub.invalid').searchParams).filter(query => query.get('status') === 'running');
    assert.deepEqual([...new Set(runningReads.map(query => `limit=${query.get('limit')} after=${query.get('after')}`))], ['limit=200 after=null']);
    assert.ok(hubs.requests.slice(dashMark).some(line => line.startsWith('default GET /api/v1/fleet/live')), 'the page read the live view');
    await pager.getByRole('button', { name: '上一页', exact: true }).click();
    await check(dashRows).toHaveCount(25);
    await expectReadOnly();
    await dashStatus(/^暂停/).click();
    await check(dashRows).toHaveCount(2);
    await check(dashRows.locator('.dash-ref')).toHaveText(['#310', '#301']);
    await check(dashRows.locator('td[data-label="机器"]')).toHaveText([staleMachine, stationMachine]);
    await check(dashRows.locator('.dash-tag')).toHaveText(['失联']);
    // A paused session retains its machine; a parked ticket has no holder.
    await dashStatus(/^搁置/).click();
    await check(dashRows.locator('.dash-ref')).toHaveText(['#311']);
    await check(dashRows.first().locator('td[data-label="机器"]')).toHaveText('—');
    // The queue lists what can run, the longest wait first: the registered ticket #314 has no workflow. provenance-ok: #314 is this suite's fixture work item in its fake AIHub, not a work item reference.
    await dashStatus(/^就绪/).click();
    await check(dashStatus(/^就绪/)).toHaveText('就绪（可执行） 2');
    await check(dashRows.locator('.dash-ref')).toHaveText(['#313', '#312']);
    await expectReadOnly();

    // 执行池: an admin's key reads every machine — this station (its heartbeat), the other one and the stale one.
    await dashTab('执行池').click();
    const machines = dash.getByRole('table', { name: '机器', exact: true });
    const machineRow = id => machines.getByRole('row').filter({ has: page.getByRole('rowheader', { name: id, exact: true }) });
    await check(dash.locator('.dash-summary')).toContainText('3 台机器 · 失联 1');
    await check(machineRow(staleMachine).locator('td[data-label="心跳"]')).toHaveText(/^失联 /);
    await check(machineRow(remoteMachine).locator('td[data-label="正在执行"]')).toHaveText('26 张 ›');
    await expectReadOnly();
    // 「N 张 ›」 filters running jobs by machine. A paused ticket occupies no slot.
    await check(machineRow(stationMachine).getByRole('button', { name: /张 ›$/ })).toHaveCount(0);
    await machineRow(remoteMachine).getByRole('button', { name: '26 张 ›', exact: true }).click();
    await check(dashTab('执行')).toHaveAttribute('aria-current', 'page');
    await check(pager.locator('span')).toHaveText('第 1–25 条，共 26 条');
    await check(dashList.getByRole('row', { name: /#286/ })).toHaveCount(0);
    await dash.getByRole('button', { name: `清除「仅看：机器：${remoteMachine}」`, exact: true }).click();
    await check(pager.locator('span')).toHaveText('第 1–25 条，共 27 条');

    // 项目: the project's members, where this host maps it and its latest work items; changes are 「去设置 ›」.
    await dashTab('项目').click();
    await dash.getByRole('navigation', { name: '项目列表', exact: true }).getByRole('button', { name: /^polyforge/ }).click();
    const projectDetail = dash.getByRole('region', { name: '项目详情', exact: true });
    await check(projectDetail).toContainText('我的角色 维护者 · 成员 1 · 仓库 0');
    await check(projectDetail.locator('.dash-bind .dash-good')).toHaveText(project);
    await check(projectDetail.getByRole('heading', { name: '最近工单（20）', exact: true })).toBeVisible();
    await expectReadOnly();
    await projectDetail.getByRole('button', { name: '去设置 › 项目', exact: true }).click();
    await check(dashSettingsAt).toHaveText('AIHub');
    await check(dashSettings.getByRole('tablist', { name: 'AIHub 页签', exact: true })).toHaveCount(0);
    const dashProjectPage = dashSettings.getByRole('region', { name: 'AIHub 详情', exact: true });
    await check(dashProjectPage.getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
    await check(dashProjectPage.getByRole('tablist', { name: 'polyforge 设置', exact: true }).getByRole('tab', { name: '概况', exact: true }))
      .toHaveAttribute('aria-selected', 'true');
    await dashSettings.getByRole('button', { name: '关闭设置', exact: true }).click();
    await dash.getByRole('button', { name: '管理 AIHub 连接 ›', exact: true }).click();
    await check(dashSettingsAt).toHaveText('AIHub');
    await check(dashSettingsTab).toHaveText('详情');
    await dashSettings.getByRole('button', { name: '关闭设置', exact: true }).click();

    // 只看我的 (the AIHub's mine=any): what the key's user filed, was assigned or runs on this station — the claimed work
    // item and two of the other machine's running, #312 waiting in the queue. provenance-ok: #312 is this suite's fixture work item in its fake AIHub, not a work item reference.
    await dashTab('运行态势').click();
    await lens.getByRole('button', { name: '只看我的', exact: true }).click();
    await check(lens.getByRole('button', { name: '只看我的', exact: true })).toHaveAccessibleDescription('我提的、指派给我的、在我的机器上跑的。');
    await check(metric('我的运行中')).toHaveText('2');
    await check(metric('我的就绪')).toHaveText('1');
    await check(metric('待我答复')).toHaveCount(0);
    await expectReadOnly();
    await lens.getByRole('button', { name: '运维视角', exact: true }).click();
    await check(metric('运行中')).toHaveText('27');

    // A10: the owner's question lives in the mailbox, not the read-only dashboard.
    await dashTab('执行').click();
    await dashStatus(/^暂停/).click();
    await dashList.getByRole('row', { name: /#301/ }).getByRole('button').click();
    const dashDetail = dash.getByRole('region', { name: '工单详情', exact: true });
    await check(dashDetail.getByRole('heading', { level: 3 })).toHaveText('#301 本机认领后暂停');
    await check(dashDetail.locator('.dash-detail-head .dash-tag')).toHaveText('已暂停');
    await check(dashDetail).toContainText('大盘端到端的工单。');
    await check(dashDetail.locator('.dash-empty')).toHaveText('此工单当前不在执行，没有可读的步骤。');
    await check(dashDetail.locator('.dash-question')).toHaveCount(0);
    await expectReadOnly();
    // Up to here the page only read: every /api/dashboard* request was a GET, each route but a local job's progress (this
    // station has no running steps) was asked, and the station asked the AIHub for nothing but reads (its
    // engine's own heartbeat and session check aside).
    page.off('request', noteDashRead);
    assert.deepEqual([...new Set(dashReads)].sort(), ['GET /api/dashboard', 'GET /api/dashboard/active', 'GET /api/dashboard/item',
      'GET /api/dashboard/machines', 'GET /api/dashboard/project']);
    assert.deepEqual(hubWrites(), []);
    console.log('PASS the AIHub page reads this station\'s AIHub: 运行态势, 执行 with the live view, 执行池, 项目, both lenses and 去设置, GET only');

    // pf answer must reach the project mailbox, reattach the holder and resume the very same step session.
    const writesBefore = hubWrites().length;
    const answerMark = hubs.requests.length;
    const replied = await promisify(execFile)(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning',
      '--input-type=module', '-e', `import { main } from ${JSON.stringify(join(repoDir, 'apps/pf/src/main.ts'))}; await main(process.argv.slice(1));`,
      '--', '--json', '--profile', 'default', 'answer', localItem.id, '--text=继续修复。'], { cwd: project, timeout: 60_000, env: {
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data,
      PF_DAEMON_SOCKET: socket } });
    const ack = JSON.parse(replied.stdout);
    assert.deepEqual([ack.disposition, ack.kind, ack.step], ['resume', 'message', 'fix'], JSON.stringify(ack));
    // Each step, decision and resume consumes one round.
    await expect.poll(async () => [await engineJobs(), (await turns()).filter(e => e.step).map(e => e.opening)],
      { timeout: 60_000 }).toEqual([[[localItem.id, 'running']], [`Language: English.\n\n${localItem.id} · fix@1`, `${localItem.id} · fix@4`]]);
    const resumed = await watch();
    assert.deepEqual(resumed.events.slice(paused.last_seq).map(e => e.kind), ['run.resumed', 'step.started']);
    assert.ok(paused.events[1].body.session);
    assert.equal(resumed.events.at(-1).body.session, paused.events[1].body.session);
    const events = await turns();
    const { reply } = events.find(e => e.reply);
    assert.equal(events.findLast(e => e.step)?.note, '继续修复。');
    assert.equal(ack.id, `reply:${question.sent}`);
    assert.deepEqual([reply.id, reply.ref.wi, reply.by, reply.text], [ack.id, localItem.id, owner, '继续修复。']);
    assert.equal(localItem.status, 'running');
    assert.deepEqual(hubWrites().slice(writesBefore).map(line => line.split(' ').slice(1, 3).join(' ')), [
      `POST /api/v1/work-items/${localItem.id}/session-attach`, `PATCH /api/v1/work-items/${localItem.id}/attrs`,
      `PATCH /api/v1/work-items/${localItem.id}/attrs`]);
    const operations = hubs.requests.slice(answerMark).map(line => line.split(' ')[2]);
    const ticketPath = `/api/v1/work-items/${localItem.id}`;
    assert.ok(operations.slice(0, operations.indexOf(`${ticketPath}/session-attach`)).includes(`${ticketPath}/session-verify`));
    assert.equal(localItem.attrs.current_step.step, 'fix');
    await rail.getByRole('button', { name: new RegExp(`^${exchanges[1].prompt} `) }).first().click();
    await check(page.locator('.shell-center').getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
    console.log('PASS project butler starts the submitted ticket, asks the owner, frees the slot and resumes fix on reply (A10)');

    await page.goto(`${origin}/app/`);
    // The reload reopens this workstation's last panes and tabs.
    await check(page.getByRole('tab', { selected: true }).first()).toBeVisible();

    // Every Cell reached only its own AIHub, with only its own key, and asked nothing the fixtures do not answer.
    assert.deepEqual([...hubs.keys].sort(), ['default Bearer fixture-key-default', 'memory-e2e Bearer fixture-key-memory',
      'messages-e2e Bearer fixture-key-messages']);
    assert.deepEqual(hubs.unexpected, []);
    // Nothing asks an AIHub for run notes across work items: nobody concludes a note.
    assert.equal(hubs.requests.some(line => / GET \/api\/v1\/notes/.test(line)), false);
    console.log('PASS each Cell talks to its own AIHub with its own key');

    // Signing out is 此主机's 「退出此浏览器」, asked first (the station menu lists workstations only).
    await page.getByRole('button', { name: '设置', exact: true }).first().click();
    const signOutSettings = page.getByRole('dialog', { name: '设置', exact: true });
    await signOutSettings.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: '主机', exact: true }).click();
    await signOutSettings.getByRole('navigation', { name: '主机分类', exact: true }).getByRole('button', { name: '此主机', exact: true }).click();
    await signOutSettings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
    await page.getByRole('dialog', { name: '退出此浏览器？', exact: true }).getByRole('button', { name: '退出', exact: true }).click();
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
      // The AIHubs close after the engine stopped: its shutdown may still reach them.
      results.push(...await Promise.allSettled((hubs?.servers ?? []).map(server => closeServer(server))));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

await run();
