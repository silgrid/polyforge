import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFileSync, mkdirSync } from 'node:fs';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { RunsScope } from '@polyforge/contract';
import type { LinksReply, RunsReply, TasksReply, TeamReply, TicketsReply, TrailReply, TurnsReply, WorkReply } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { recordTicketSession } from '@polyforge/execution';
import type { Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../../src/station.ts';
import { fakeStation, ok, refuse, type FakeReply } from '../station-fake.ts';

const password = 'dashboard-test-password';
const origin = 'http://127.0.0.1:39991';

function stubAdapter(): Adapter {
  return {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
          input.onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
          input.onEvent({ type: 'agent_settled' });
        },
        async abort() {
          input.onEvent({ type: 'agent_settled', aborted: true });
        },
        close() {},
      };
    },
  };
}

async function bootDashboardStation(t: TestContext, opts: {
  workItems?: Record<string, FakeReply>;
  teamLinks?: Record<string, FakeReply>;
} = {}) {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'pf-dash-http-'));
  const workspace = join(root, 'work');
  const wsOne = join(workspace, 'mall');
  const wsTwo = join(workspace, 'shared');
  const state = join(root, 'state');
  const web = join(root, 'web');
  await Promise.all([
    mkdir(wsOne, { recursive: true }),
    mkdir(wsTwo, { recursive: true }),
    mkdir(state, { recursive: true }),
    mkdir(web, { recursive: true }),
  ]);
  await writeFile(join(web, 'index.html'), '<!doctype html><title>test</title>');

  const fake = fakeStation({
    cells: {
      team: { server: 'http://team-hub.invalid:1', workspaces: { [wsOne]: ['mall'], [wsTwo]: ['checkout'] } },
      ops: { server: 'http://ops-hub.invalid:1', workspaces: { [wsTwo]: ['api'] } },
      legacy: { server: 'http://legacy-hub.invalid:1' },
      down: { server: 'http://down-hub.invalid:1' },
    },
  });
  t.after(() => fake.close());

  fake.hub('GET', '/api/v1/dashboard/work-items', req => {
    const custom = opts.workItems?.[req.profile];
    if (custom) return custom;
    if (req.profile === 'legacy') return { status: 404, text: '404 page not found' };
    if (req.profile === 'down') return refuse('HTTP-503', 'hub unavailable');
    return ok({
      people: { u1: '林川' },
      projects: ['mall'],
      before: { mall: 2 },
      items: [{
        id: 'wi_101',
        slug: 'mall#1',
        goal: '上线首页',
        project: 'mall',
        status: 'running',
        created_at: '2026-12-30T00:00:00Z',
        updated_at: '2026-12-31T01:00:00Z',
        started_at: '2026-12-30T02:00:00Z',
        reporter: 'u1',
        assignee: 'u1',
      }],
    });
  });

  fake.hub('GET', '/api/v1/dashboard/links', req => {
    const custom = opts.teamLinks?.[req.profile];
    if (custom) return custom;
    if (req.profile === 'legacy') return { status: 404, text: '404 page not found' };
    if (req.profile === 'down') return refuse('HTTP-503', 'hub unavailable');
    return ok({
      people: [{ id: 'u1', name: '林川', since: '2026-12-20T00:00:00Z', busy: 1 }],
      nodes: [
        { id: 'p:u1', kind: 'person', name: '林川' },
        { id: 'a:写代码', kind: 'agent', name: '写代码', harness: 'claude' },
      ],
      starts: [{ at: '2026-12-31T01:00:00Z', person: 'u1', from: 'p:u1', to: 'a:写代码', project: 'mall', count: 1 }],
      letters: [],
    });
  });

  const config = readConfig({
    PF_STATION_PASSWORD: password,
    PF_STATION_ORIGIN: origin,
    PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace,
    PF_STATION_WEB: web,
    PF_STATION_PF: join(root, 'absent-pf'),
  });
  config.factoryWorkflows = join(import.meta.dirname, '../../../../workflows');
  config.pfCalls = fake.pf;

  const adapter = stubAdapter();
  const station = createStation({ config, adapters: { pi: adapter, claude: adapter } });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  t.after(async () => {
    await station.close();
    await rm(root, { recursive: true, force: true });
  });

  const port = (station.server.address() as AddressInfo).port;
  const hostHeader = config.origin.host;

  function rawRequest(path: string, { method = 'GET', cookie = '', body, acceptEncoding }: {
    method?: string; cookie?: string; body?: unknown; acceptEncoding?: string;
  } = {}) {
    return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: any }>((resolve, reject) => {
      const headers: Record<string, string> = { host: hostHeader, origin: config.origin.origin };
      if (cookie) headers.cookie = cookie;
      if (acceptEncoding) headers['accept-encoding'] = acceptEncoding;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          const text = res.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text ? JSON.parse(text) : null });
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  const login = await rawRequest('/api/web-auth', { method: 'POST', body: { password } });
  assert.equal(login.status, 200);
  const cookies = login.headers['set-cookie'];
  const cookie = (Array.isArray(cookies) ? cookies : [cookies ?? '']).map(item => item.split(';', 1)[0]).join('; ');

  const get = (path: string) => rawRequest(path, { cookie });
  const anon = (path: string) => rawRequest(path);

  return { station, fake, state, wsOne, wsTwo, get, anon };
}

test('unauthenticated callers cannot read any of the nine dashboard endpoints and removed endpoints return 404', async t => {
  const f = await bootDashboardStation(t);
  const now = Date.now();
  const from = now - 3600_000;
  const routes = [
    `/api/dashboard/runs?from=${from}&to=${now}&before=${from - 3600_000}`,
    `/api/dashboard/turns?from=${from}&to=${now}`,
    '/api/dashboard/quota',
    `/api/dashboard/tasks?from=${from}&to=${now}&before=${from - 3600_000}`,
    `/api/dashboard/links?from=${from}&to=${now}`,
    `/api/dashboard/tickets?profile=team&from=${from}&to=${now}&scope=mine`,
    `/api/dashboard/work?from=${from}&to=${now}`,
    '/api/dashboard/ticket?hub=team&wi=wi_101',
    `/api/dashboard/team?profile=team&from=${from}&to=${now}`,
  ];
  for (const route of routes) {
    const res = await f.anon(route);
    assert.equal(res.status, 401, route);
  }
  const dashRoot = '/api/dashboard';
  for (const suffix of ['?profile=team', '/active?profile=team&status=running', '/progress?profile=team&wi=wi_101', '/project?profile=team&project=mall']) {
    const gone = `${dashRoot}${suffix}`;
    const res = await f.get(gone);
    assert.equal(res.status, 404, gone);
  }
});

test('bad query parameters fail at the station entry with 400 and a Chinese message', async t => {
  const f = await bootDashboardStation(t);
  const now = Date.now();
  const bad = [
    '/api/dashboard/runs',
    '/api/dashboard/runs?from=abc&to=100',
    '/api/dashboard/runs?from=-1&to=100',
    '/api/dashboard/runs?from=1.5&to=100',
    '/api/dashboard/runs?from=99999999999999999&to=99999999999999999',
    `/api/dashboard/runs?from=${now}&to=${now - 10}`,
    `/api/dashboard/runs?from=${now - 10}&to=${now}&before=bad`,
    '/api/dashboard/runs?agent=',
    `/api/dashboard/runs?agent=coder&from=${now - 10}&to=${now}`,
    `/api/dashboard/runs?from=${now - 10}&to=${now}&extra=1`,
    '/api/dashboard/turns?from=1',
    '/api/dashboard/quota?extra=1',
    '/api/dashboard/tasks?from=1&to=0',
    '/api/dashboard/links?from=bad&to=10',
    `/api/dashboard/tickets?from=${now - 10}&to=${now}&scope=mine`,
    `/api/dashboard/tickets?profile=Bad&from=${now - 10}&to=${now}&scope=mine`,
    `/api/dashboard/tickets?profile=team&from=${now - 10}&to=${now}&scope=all`,
    '/api/dashboard/work?from=bad&to=10',
    '/api/dashboard/ticket?hub=team',
    '/api/dashboard/ticket?hub=Bad&wi=wi_101',
    '/api/dashboard/ticket?hub=team&wi=bad!',
    `/api/dashboard/team?profile=Bad&from=${now - 10}&to=${now}`,
    `/api/dashboard/team?profile=team&from=${now}&to=${now - 10}`,
  ];
  for (const path of bad) {
    const res = await f.get(path);
    assert.equal(res.status, 400, path);
    assert.match(String(res.body?.error ?? ''), /[\u4e00-\u9fff]/, `${path}: ${JSON.stringify(res.body)}`);
  }
});

test('runs, links, project filtering, handover chains, and AIHub agent start reporting agree over HTTP', async t => {
  const f = await bootDashboardStation(t);
  const { services } = f.station;
  const { store } = services.sessions;

  const teamReports: api.AgentRow[][] = [];
  const opsReports: api.AgentRow[][] = [];
  services.hubs.set('team', {
    projectOf: () => undefined,
    projectsAt: (cwd: string) => cwd === f.wsOne ? ['mall'] : cwd === f.wsTwo ? ['checkout'] : [],
    directory: () => ({}),
    reconcile: async () => {},
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }), placeOf: () => undefined, placeOfSession: () => undefined },
  } as never);
  services.hubs.set('ops', {
    projectOf: () => undefined,
    projectsAt: (cwd: string) => cwd === f.wsTwo ? ['api'] : [],
    directory: () => ({}),
    reconcile: async () => {},
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }), placeOf: () => undefined, placeOfSession: () => undefined },
  } as never);
  services.office.attach('team', {
    version: () => 2, machine: 'm-1', user: () => 'u1', builtin: false,
    client: { async reportAgents({ agents }: { agents: api.AgentRow[] }) { teamReports.push(agents); return { refused: [] }; } },
  } as never);
  services.office.attach('ops', {
    version: () => 2, machine: 'm-1', user: () => 'u1', builtin: false,
    client: { async reportAgents({ agents }: { agents: api.AgentRow[] }) { opsReports.push(agents); return { refused: [] }; } },
  } as never);
  t.after(() => {
    services.office.detach('team');
    services.office.detach('ops');
  });

  const mainSession = store.create('claude', f.wsOne);
  store.update(mainSession, { title: '主会话', firstMessage: 'hi' });

  const oneAgent = store.create('claude', f.wsOne, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  store.update(oneAgent, { title: '写登录', firstMessage: 'start' });

  const child = store.create('pi', f.wsOne, {
    agent: { id: 'review', name: '代码审查', prompt: '' },
    startedBy: oneAgent.id,
  });
  store.update(child, { title: '审登录', firstMessage: 'review' });

  const handedTail = store.create('claude', f.wsOne, {
    agent: { id: 'review', name: '代码审查', prompt: '' },
  });
  store.update(child, { handedTo: handedTail.id });
  store.update(handedTail, { continues: child.id, title: '审登录续', firstMessage: 'continue' });

  const noProjectAgent = store.create('claude', f.wsTwo, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  store.update(noProjectAgent, { title: '跨项目', firstMessage: 'multi' });

  const explicitProjectAgent = store.create('claude', f.wsTwo, {
    agent: { id: 'coder', name: '写代码', prompt: '', project: 'team/mall' },
  });
  store.update(explicitProjectAgent, { title: '指定项目', firstMessage: 'explicit' });

  const now = Date.now() + 60_000;
  const from = now - 3600_000;
  const before = from - 3600_000;

  const runsRes = await f.get(`/api/dashboard/runs?from=${from}&to=${now}&before=${before}`);
  const linksRes = await f.get(`/api/dashboard/links?from=${from}&to=${now}`);
  assert.equal(runsRes.status, 200);
  assert.equal(linksRes.status, 200);

  const runs = runsRes.body as RunsReply;
  const links = linksRes.body as LinksReply;

  assert.equal(runs.runs.length, 4);
  assert.equal(links.starts.length, runs.runs.length);

  const byMallRuns = runs.runs.filter(row => row.project === 'team/mall');
  const byMallLinks = links.starts.filter(row => row.project === 'team/mall');
  assert.equal(byMallRuns.length, 3);
  assert.equal(byMallLinks.length, byMallRuns.length);

  const projectless = runs.runs.find(row => row.session === noProjectAgent.id);
  assert.ok(projectless);
  assert.equal(projectless.project, undefined);
  assert.equal(runs.runs.some(row => row.session === handedTail.id), true);
  assert.equal(runs.runs.some(row => row.session === child.id), false);

  const byAgent = await f.get('/api/dashboard/runs?agent=review');
  assert.equal(byAgent.status, 200);
  assert.deepEqual((byAgent.body as RunsReply).runs.map(row => row.session), [handedTail.id]);

  await services.office.sync('team');
  await services.office.sync('ops');
  const teamSent = teamReports.at(-1) ?? [];
  const opsSent = opsReports.at(-1) ?? [];

  const mainRow = teamSent.find(row => row.id === mainSession.id);
  assert.ok(mainRow);
  assert.equal(mainRow.started_at, undefined);
  assert.equal(mainRow.starter, undefined);

  const oneRow = teamSent.find(row => row.id === oneAgent.id);
  assert.ok(oneRow);
  assert.equal(oneRow.starter, 'user');
  assert.equal(oneRow.agent, '写代码');
  assert.equal(oneRow.project, 'mall');
  assert.ok(oneRow.started_at);

  const headRow = teamSent.find(row => row.id === child.id);
  const tailRow = teamSent.find(row => row.id === handedTail.id);
  assert.ok(headRow);
  assert.ok(tailRow);
  assert.equal(headRow.starter, `agent:${oneAgent.id}`);
  assert.equal(headRow.project, 'mall');
  assert.equal(tailRow.started_at, undefined);
  assert.equal(tailRow.starter, undefined);

  const sharedTeamRow = teamSent.find(row => row.id === noProjectAgent.id);
  const sharedOpsRow = opsSent.find(row => row.id === noProjectAgent.id);
  assert.ok(sharedTeamRow && sharedOpsRow);
  assert.equal(sharedTeamRow.starter, 'user');
  assert.equal(sharedTeamRow.project, undefined);
  assert.equal(sharedOpsRow.starter, 'user');
  assert.equal(sharedOpsRow.project, undefined);

  const explicitTeamRow = teamSent.find(row => row.id === explicitProjectAgent.id);
  const explicitOpsRow = opsSent.find(row => row.id === explicitProjectAgent.id);
  assert.ok(explicitTeamRow && explicitOpsRow);
  assert.equal(explicitTeamRow.starter, 'user');
  assert.equal(explicitTeamRow.project, 'mall');
  assert.equal(explicitOpsRow.started_at, undefined);
  assert.equal(explicitOpsRow.starter, undefined);
  assert.equal(explicitOpsRow.project, undefined);
});

test('stopped or old AIHub isolates failures to its own slice while other hubs and local endpoints work', async t => {
  const f = await bootDashboardStation(t);
  const now = Date.now() + 60_000;
  const from = now - 3600_000;
  const before = from - 3600_000;

  f.station.services.hubs.set('team', {
    projectOf: () => undefined,
    projectsAt: () => ['mall'],
    directory: () => ({}),
    reconcile: async () => {},
    cardFacts: async () => ({ runs: [], manual: [], submitted: [], questions: ['wi_101'], queues: [] }),
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }), placeOf: () => undefined, placeOfSession: () => undefined },
  } as never);

  const [teamTickets, downTickets, oldTickets, teamLinks, downLinks, oldLinks, quotaRes] = await Promise.all([
    f.get(`/api/dashboard/tickets?profile=team&from=${from}&to=${now}&before=${before}&scope=mine`),
    f.get(`/api/dashboard/tickets?profile=down&from=${from}&to=${now}&before=${before}&scope=mine`),
    f.get(`/api/dashboard/tickets?profile=legacy&from=${from}&to=${now}&before=${before}&scope=mine`),
    f.get(`/api/dashboard/team?profile=team&from=${from}&to=${now}`),
    f.get(`/api/dashboard/team?profile=down&from=${from}&to=${now}`),
    f.get(`/api/dashboard/team?profile=legacy&from=${from}&to=${now}`),
    f.get('/api/dashboard/quota'),
  ]);

  assert.equal(teamTickets.status, 200);
  const okTickets = teamTickets.body as TicketsReply;
  assert.equal(okTickets.issue, undefined);
  assert.equal(okTickets.tickets.length, 1);
  assert.equal(okTickets.tickets[0]!.at, 'waiting');

  assert.equal(downTickets.status, 200);
  assert.equal((downTickets.body as TicketsReply).issue?.reason, 'unavailable');

  assert.equal(oldTickets.status, 200);
  assert.deepEqual((oldTickets.body as TicketsReply).issue, { reason: 'old' });

  assert.equal(teamLinks.status, 200);
  assert.equal((teamLinks.body as TeamReply).issue, undefined);
  assert.equal((teamLinks.body as TeamReply).starts.length, 1);

  assert.equal(downLinks.status, 200);
  assert.equal((downLinks.body as TeamReply).issue?.reason, 'unavailable');

  assert.equal(oldLinks.status, 200);
  assert.deepEqual((oldLinks.body as TeamReply).issue, { reason: 'old' });

  assert.equal(quotaRes.status, 200);
  assert.equal(Array.isArray(quotaRes.body.accounts), true);
});

test('tasks merges standalone workflow runs with timer runs, and turns, work, and ticket return local records', async t => {
  const f = await bootDashboardStation(t);
  const { services } = f.station;
  const { store } = services.sessions;
  const now = Date.now();
  const from = now - 3600_000;
  const before = from - 3600_000;

  const timerSession = store.create('claude', f.wsOne, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
    timer: 't-daily',
  });
  mkdirSync(join(f.state, 'turns'), { recursive: true });
  const turnFile = join(f.state, 'turns', '2026-12.jsonl');
  appendFileSync(turnFile, [
    JSON.stringify({ turn: 'turn-0', at: before + 5_000, session: timerSession.id, harness: 'claude', openedBy: 'timer', timer: 't-daily', agent: 'coder', project: 'team/mall' }),
    JSON.stringify({ turn: 'turn-0', at: before + 8_000, how: 'done', model: 'opus' }),
    JSON.stringify({ turn: 'turn-1', at: now - 10_000, session: timerSession.id, harness: 'claude', openedBy: 'timer', timer: 't-daily', agent: 'coder', project: 'team/mall' }),
    JSON.stringify({ turn: 'turn-1', at: now - 4_000, how: 'done', model: 'opus' }),
  ].join('\n') + '\n');

  const wfRun = {
    wi: 'run_1',
    status: 'done',
    held: false,
    step: 'build',
    rework: 0,
    lane: { header: { format: 1, lane: 'nightly', summary: '', steps: [{ id: 'build', run: 'session' }] }, project: RunsScope.project, boundTo: 'team/mall' },
  };
  const wfRunBefore = {
    ...wfRun,
    wi: 'run_2',
  };
  const wfLedger = [
    { seq: 1, at: new Date(now - 20_000).toISOString(), change: { kind: 'run.opened', lane: wfRun.lane } },
    { seq: 2, at: new Date(now - 19_000).toISOString(), change: { kind: 'step.started', step: 'build', session: 'sess-step-1' } },
    { seq: 3, at: new Date(now - 15_000).toISOString(), change: { kind: 'step.handed_off', step: 'build', session: 'sess-step-1' } },
    { seq: 4, at: new Date(now - 14_000).toISOString(), change: { kind: 'decision', action: 'done', why: 'all green' } },
  ];
  const wfLedgerBefore = [
    { seq: 1, at: new Date(before + 10_000).toISOString(), change: { kind: 'run.opened', lane: wfRunBefore.lane } },
    { seq: 2, at: new Date(before + 12_000).toISOString(), change: { kind: 'decision', action: 'done', why: 'ok' } },
  ];
  services.useRuns({
    guard: {
      list: () => [wfRun, wfRunBefore],
      ledger: (wi: string) => wi === 'run_1' ? wfLedger : wi === 'run_2' ? wfLedgerBefore : [],
      placeOf: () => undefined,
      placeOfSession: () => undefined,
      view: () => undefined,
      members: () => ({ agents: {}, woken: {} }),
    },
    projects: { rowFor: () => undefined },
    directory: () => ({}),
    projectOf: () => undefined,
    turnLimits: () => ({}),
    tools: {},
    speak: async () => ({}),
  } as never);

  const main = store.create('claude', f.wsOne);
  store.update(main, { title: '主会话' });
  const worker = store.create('claude', f.wsOne, { agent: { id: 'coder', name: '写代码', prompt: '' }, startedBy: main.id });
  recordTicketSession(f.state, { at: now - 8_000, hub: 'team', wi: 'wi_101', session: main.id, how: 'claim' }, () => {});
  recordTicketSession(f.state, { at: now - 7_000, hub: 'team', wi: 'wi_101', session: worker.id, how: 'start', by: main.id }, () => {});

  const [tasksRes, turnsRes, workRes, trailRes] = await Promise.all([
    f.get(`/api/dashboard/tasks?from=${from}&to=${now}&before=${before}`),
    f.get(`/api/dashboard/turns?from=${from}&to=${now}`),
    f.get(`/api/dashboard/work?from=${from}&to=${now}`),
    f.get('/api/dashboard/ticket?hub=team&wi=wi_101'),
  ]);

  assert.equal(tasksRes.status, 200);
  const tasks = tasksRes.body as TasksReply;
  assert.deepEqual(tasks.runs.map(row => row.kind).sort(), ['timer', 'workflow']);
  assert.equal(tasks.recent.nightly?.length, 2);
  assert.equal(tasks.recent['t-daily']?.length, 2);
  assert.deepEqual(tasks.before['team/mall'], { runs: 2, done: 2 });
  assert.equal(tasks.since, before + 5_000);

  assert.equal(turnsRes.status, 200);
  const turns = turnsRes.body as TurnsReply;
  assert.equal(turns.turns.length, 1);
  assert.equal(turns.turns[0]!.session, timerSession.id);

  assert.equal(workRes.status, 200);
  const work = workRes.body as WorkReply;
  assert.equal(work.work.length, 1);
  assert.equal(work.work[0]!.wi, 'wi_101');
  assert.equal(work.work[0]!.sessions.length, 1);

  assert.equal(trailRes.status, 200);
  const trail = trailRes.body as TrailReply;
  assert.deepEqual(trail.rows.map(row => row.kind), ['claimed', 'start']);
});

test('agent reporting and dashboard agree on projectless workspaces when one bound AIHub is disconnected', async t => {
  const f = await bootDashboardStation(t);
  const { services } = f.station;
  const { store } = services.sessions;

  const teamReports: api.AgentRow[][] = [];
  services.hubs.set('team', {
    projectOf: () => undefined,
    projectsAt: (cwd: string) => cwd === f.wsOne ? ['mall'] : cwd === f.wsTwo ? ['checkout'] : [],
    directory: () => ({}),
    reconcile: async () => {},
    guard: { list: () => [], ledger: () => [], members: () => ({ agents: {}, woken: {} }), placeOf: () => undefined, placeOfSession: () => undefined },
  } as never);
  services.office.attach('team', {
    version: () => 2, machine: 'm-1', user: () => 'u1', builtin: false,
    client: { async reportAgents({ agents }: { agents: api.AgentRow[] }) { teamReports.push(agents); return { refused: [] }; } },
  } as never);
  t.after(() => services.office.detach('team'));

  const sharedAgent = store.create('claude', f.wsTwo, {
    agent: { id: 'coder', name: '写代码', prompt: '' },
  });
  store.update(sharedAgent, { title: '跨 AIHub 排查', firstMessage: 'start' });

  const now = Date.now() + 60_000;
  const runsRes = await f.get(`/api/dashboard/runs?from=${now - 3600_000}&to=${now}`);
  assert.equal(runsRes.status, 200);
  const dashRow = (runsRes.body as RunsReply).runs.find(row => row.session === sharedAgent.id);
  assert.ok(dashRow);
  assert.equal(dashRow.project, undefined);

  await services.office.sync('team');
  const reported = teamReports.at(-1)?.find(row => row.id === sharedAgent.id);
  assert.ok(reported);
  assert.equal(reported.starter, 'user');
  assert.equal(reported.project, dashRow.project);
});

test('local dashboard routes still return 200 when agents.json cannot be parsed', async t => {
  const f = await bootDashboardStation(t);
  await writeFile(join(f.state, 'agents.json'), '{not-json');

  const now = Date.now();
  const from = now - 3600_000;
  const routes = [
    `/api/dashboard/runs?from=${from}&to=${now}`,
    `/api/dashboard/tasks?from=${from}&to=${now}`,
    `/api/dashboard/links?from=${from}&to=${now}`,
    `/api/dashboard/work?from=${from}&to=${now}`,
    `/api/dashboard/usage?at=${from},${now}`,
  ];
  for (const route of routes) {
    const res = await f.get(route);
    assert.equal(res.status, 200, route);
  }
});
