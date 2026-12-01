import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const password = 'fixture-secret';
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
const seeds = [
  { id: 'seed-pi', harness: undefined, name: 'Pi 历史', context: [user('历史提问'), assistant('Pi 历史回答')] },
  { id: 'seed-claude', harness: 'claude', name: 'Claude 历史', context: [user('Claude 历史问题'), assistant('Claude 历史回答')] },
  { id: 'seed-unknown', harness: 'other', name: '未知会话', context: [assistant('未知引擎历史')] },
];
const baseRows = structuredClone(seeds);

// Workspaces (wave2 C): the workstation root, its registration, pf's mappings per Cell and the
// directories on its disk the add dialog lists. `reset({ workspaces })` overrides any part of it.
const workspaceRoot = '/fixture';
function fixtureWorkspaces(options = {}) {
  return {
    list: structuredClone(options.list ?? [{ path: '/fixture/work', name: 'work', bindings: [] }]),
    unregistered: structuredClone(options.unregistered ?? []),
    cells: structuredClone(options.cells ?? [{ profile: 'default', state: 'serving', configHash: 'sha-1' }]),
    unavailable: options.unavailable,
    // PF_STATION_WORKSPACE_HOST: where the root lives on the machine that runs the workstation (null: not named).
    hostRoot: options.hostRoot ?? null,
    // Plain directories under the root (registered paths and every ancestor are directories too).
    directories: new Set(options.directories ?? ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner', '/fixture/readonly']),
    readonly: new Set(options.readonly ?? ['/fixture/readonly']),
    // Project candidates per Cell; `{ reason }` answers candidates: null.
    candidates: options.candidates ?? { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] },
    // Projects that pass `pf projects get`.
    known: new Set(options.known ?? ['polyforge', 'sandbox', 'docs']),
    // Cells whose mapping write pf refuses when a workspace is added (the add answers bindingErrors).
    bindingFailures: options.bindingFailures ?? [],
    // The next N pf init runs fail with this text.
    initFailures: options.initFailures ?? 0,
    initError: options.initError ?? 'pf: init: open /fixture/x/AGENTS.md: permission denied',
  };
}
const insideOf = (path, parent) => path === parent || path.startsWith(`${parent}/`);

export function createFixture({ tls, assets } = {}) {
  const makeServer = tls ? listener => httpsServer(tls, listener) : httpServer;
  let rows, streams, calls, next, claude, reject, eventFailures, offline, losePrompt, loseAnswer;
  let job, jobQuestion, jobMode, harnesses, clientState, spaces, stationIssue, deleteRefusals;
  function reset(options = {}) {
    for (const page of streams?.values() ?? []) page.response.end();
    eventFailures = 0;
    offline = false;
    streams = new Map();
    calls = [];
    const fixtureRows = options.empty ? [] : structuredClone(baseRows);
    rows = new Map(fixtureRows.map(row => [row.id, { ...row, cwd: '/fixture/work', running: false }]));
    // Extra listed sessions `{ id, name, cwd, harness?, modified? }`, and last-activity times of the seeds.
    for (const row of options.sessions ?? []) rows.set(row.id, { ...row, context: [user(row.name)], running: false });
    for (const [id, modified] of Object.entries(options.modified ?? {})) if (rows.has(id)) rows.get(id).modified = modified;
    spaces = fixtureWorkspaces(options.workspaces);
    // The workstation's failed start precondition, as GET /api/sessions reports it.
    stationIssue = options.stationIssue;
    if (options.pagination && rows.has('seed-pi')) rows.get('seed-pi').older = [user('更早的 Pi 记录')];
    // Context usage the lease reports for seed-pi, and a native time on its first prompt.
    if (options.usage && rows.has('seed-pi')) rows.get('seed-pi').contextUsage = options.usage;
    // The statistics that lease reports next to it, as `usageStats`.
    if (options.usageStats && rows.has('seed-pi')) rows.get('seed-pi').usageStats = options.usageStats;
    if (options.timestamp && rows.has('seed-pi')) rows.get('seed-pi').context[0].timestamp = options.timestamp;
    next = 0;
    claude = options.claude ?? true;
    harnesses = options.harnesses && new Map(['pi', 'claude'].map(id => {
      const initial = options.harnesses[id];
      return [id, typeof initial === 'object' ? { id, ...initial } : { id, state: initial ?? 'missing' }];
    }));
    reject = options.reject ?? false;
    // How many session deletes the workstation refuses before it accepts one (DELETE /api/sessions/<id>).
    deleteRefusals = options.deleteRefusals ?? 0;
    // The page's saved UI state, like the workstation's client-state.json; `clientState` seeds it.
    clientState = structuredClone(options.clientState ?? {});
    losePrompt = options.losePrompt ?? false;
    loseAnswer = options.loseAnswer ?? false;
    jobMode = options.jobMode;
    job = jobMode && {
      wi: 'wi_fixture1', slug: 'polyforge#999', profile: 'public', status: 'needs_input',
    };
    jobQuestion = { id: 'ask-1', step: 'build', question: '请确认下一步。', askedAt: '2026-11-29T12:00:00Z' };
  }
  reset();

  const json = (response, value, status = 200, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(value));
  };
  const event = (response, value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
  function loseResponse(response) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"success":');
    setTimeout(() => response.destroy(), 25);
  }
  // Page event streams (GET /api/stream), like the workstation's event-stream.ts: id → { response, channels }, a
  // channel being { session } for a watch or { terminal } for a terminal. A session's events go to every channel watching it.
  const watchers = id => [...streams.values()].flatMap(page => [...page.channels]
    .filter(([, channel]) => channel.session === id).map(([name]) => ({ page, name })));
  const emit = (id, value) => { for (const { page, name } of watchers(id)) event(page.response, { channel: name, event: value }); };
  let pageSerial = 0;
  function streamRoute(response, method, pathname, input) {
    // Every page's terminals, as the workstation counts them and closes them all before an update.
    if (pathname === '/api/workstation/terminals' && (method === 'GET' || method === 'DELETE')) {
      const terminals = [...streams.values()].flatMap(page => [...page.channels]
        .filter(([, channel]) => channel.terminal).map(([name]) => ({ page, name })));
      if (method === 'GET') return json(response, { running: terminals.length }) ?? true;
      for (const { page, name } of terminals) {
        page.channels.delete(name);
        event(page.response, { channel: name, event: { type: 'exit', code: null, reason: 'update' } });
        event(page.response, { channel: name, end: true });
      }
      return json(response, { ok: true, closed: terminals.length }) ?? true;
    }
    if (pathname === '/api/stream' && method === 'GET') {
      const id = `page-${++pageSerial}`;
      streams.set(id, { response, channels: new Map() });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.on('close', () => streams.delete(id));
      event(response, { type: 'stream', id });
      return true;
    }
    const [, id, action] = /^\/api\/stream\/([\w-]+)\/(watch|shell|close)$/.exec(pathname) ?? [];
    if (!action || method !== 'POST') return false;
    const page = streams.get(id);
    if (!page) return json(response, { error: 'Event stream not found.' }, 404) ?? true;
    const name = input?.channel;
    const send = value => event(page.response, { channel: name, event: value });
    const refuse = (status, error) => json(response, { error }, status) ?? true;
    if (action === 'close') {
      page.channels.delete(name);
      return json(response, { ok: true }) ?? true;
    }
    if (action === 'watch') {
      if (eventFailures > 0) {
        eventFailures--;
        return refuse(503, 'Fixture stream unavailable');
      }
      const row = rows.get(input?.session);
      if (!row) return refuse(404, 'Session not found.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.session).length >= 4) return refuse(429, 'An event stream watches at most 4 sessions.');
      page.channels.set(name, { session: row.id });
      send({ type: 'connected', sessionId: row.id, isStreaming: row.running });
      if (row.dialog) send(row.dialog);
      if (row.running) send({ type: 'message_start', message: assistant('流式') });
      return json(response, { ok: true }) ?? true;
    }
    // A fake terminal: a prompt naming its directory (HOME, `~`, without a session; else the session's), then its
    // input echoed. A stream runs at most 4.
    const base64 = text => Buffer.from(text).toString('base64');
    if (input?.type === 'open') {
      const row = input.session === undefined ? undefined : rows.get(input.session);
      if (input.session !== undefined && !row) return refuse(404, 'Session not found.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.terminal).length >= 4) return refuse(429, '每个窗口最多运行 4 个终端。');
      page.channels.set(name, { terminal: row?.id ?? 'home' });
      send({ type: 'ready' });
      send({ type: 'output', data: base64(`${row?.cwd ?? '~'} $ `) });
      return json(response, { ok: true }) ?? true;
    }
    if (!page.channels.get(name)?.terminal) return refuse(404, 'Terminal not found.');
    if (input.type === 'input') send({ type: 'output', data: base64(String(input.data).replaceAll('\r', '\r\n')) });
    return json(response, { ok: true }) ?? true;
  }
  function end(row, aborted = false) {
    if (row.dialog) emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
    row.dialog = undefined;
    row.running = row.awaiting = false;
    emit(row.id, { type: 'agent_end' });
    emit(row.id, { type: 'agent_settled', aborted });
    emit(row.id, { type: 'prompt_done', aborted });
  }

  const matchSpace = cwd => spaces.list.filter(item => insideOf(cwd, item.path)).sort((a, b) => b.path.length - a.path.length)[0]?.path;
  function index() {
    return { root: workspaceRoot, hostRoot: spaces.hostRoot, workspaces: spaces.list, unregistered: spaces.unregistered, cells: spaces.cells,
      ...(spaces.unavailable ? { unavailable: spaces.unavailable } : {}) };
  }
  function init(profile) {
    if (spaces.initFailures > 0) {
      spaces.initFailures--;
      return { ok: false, profile, error: spaces.initError };
    }
    return { ok: true, profile, notesFile: 'AGENTS.md', memoryPolicy: profile ? 'inserted' : 'unmapped' };
  }
  // The workspace routes of wave2-plan-v2 §2, on fixture state.
  function workspaceRoute(response, method, pathname, searchParams, input) {
    // A directory exists when it, or one below it, is listed or registered.
    const known = path => [...spaces.directories, ...spaces.list.map(item => item.path)].some(item => insideOf(item, path));
    const registered = path => spaces.list.find(item => item.path === path);
    // Like the workstation (workspaces.ts folders): registered workspaces and pf mappings below a folder keep it out.
    const keyed = () => [...spaces.list, ...spaces.unregistered].map(item => item.path);
    if (pathname === '/api/workspaces' && method === 'GET') return json(response, index());
    if (pathname === '/api/workspaces/folders' && method === 'GET') {
      const names = [...new Set([...spaces.directories, ...spaces.list.map(item => item.path)]
        .filter(item => item.startsWith(`${workspaceRoot}/`)).map(item => item.slice(workspaceRoot.length + 1).split('/')[0]))]
        .filter(name => !name.startsWith('.') && !registered(`${workspaceRoot}/${name}`)).sort();
      return json(response, { truncated: false, folders: names.map(name => {
        const path = `${workspaceRoot}/${name}`;
        return { name, state: keyed().some(other => other !== path && insideOf(other, path)) ? 'contains' : spaces.readonly.has(path) ? 'readonly' : 'free' };
      }) });
    }
    if (pathname === '/api/workspaces' && method === 'POST') {
      // Like the workstation (workspaces.ts add): every check comes first and a refusal changes nothing.
      const { name, create, bindings } = input ?? {};
      if (Object.keys(input ?? {}).sort().join(',') !== 'bindings,create,name' || typeof create !== 'boolean' || !Array.isArray(bindings)) {
        return json(response, { error: '需要 name、create 与 bindings。' }, 400);
      }
      if (typeof name !== 'string' || !name.trim() || name.length > 64 || name.startsWith('.') || /["/\\\p{Cc}]/u.test(name)) {
        return json(response, { error: '名称须为 1–64 个字符，不含斜杠、反斜杠、引号或控制字符，也不能以 . 开头。' }, 400);
      }
      const path = `${workspaceRoot}/${name}`;
      if (create && known(path)) return json(response, { error: '已存在同名文件夹或文件。' }, 409);
      if (!create && !known(path)) return json(response, { error: '文件夹不存在。' }, 409);
      if (!create && spaces.readonly.has(path)) return json(response, { error: '主机对该文件夹没有写权限。' }, 403);
      if (registered(path)) return json(response, { error: '该文件夹已登记为工作空间。' }, 409);
      if (spaces.list.some(item => insideOf(item.path, path))) return json(response, { error: '工作空间不能与已登记的工作空间互相嵌套。' }, 409);
      if (spaces.unregistered.some(item => item.path !== path && insideOf(item.path, path))) {
        return json(response, { error: '工作空间不能与 AIHub 已映射的目录互相嵌套。' }, 409);
      }
      const problems = bindings.flatMap(({ profile, projects }) => {
        const cell = spaces.cells.find(item => item.profile === profile);
        if (cell?.state !== 'serving' && cell?.state !== 'degraded') return [`AIHub ${profile} 当前不可写。`];
        if (cell.unreadable) return [`当前无法读取 AIHub ${profile} 的配置。`];
        const missing = projects.filter(project => !spaces.known.has(project));
        return missing.length ? [`无法通过 AIHub ${profile} 读取项目 ${missing.join('、')}。`] : [];
      });
      if (problems.length) return json(response, { error: [...problems, '未做任何更改。'].join('\n') }, 422);
      if (create) spaces.directories.add(path);
      const mapped = spaces.unregistered.filter(item => item.path === path).map(({ profile, projects }) => ({ profile, projects }));
      spaces.unregistered = spaces.unregistered.filter(item => item.path !== path);
      const failed = bindings.filter(item => spaces.bindingFailures.includes(item.profile));
      const written = bindings.filter(item => !failed.includes(item)).map(({ profile, projects }) => ({ profile, projects }));
      for (const { profile } of written) {
        const cell = spaces.cells.find(item => item.profile === profile);
        cell.configHash = `${cell.configHash}+`;
      }
      const workspace = { path, name, bindings: [...mapped.filter(item => !written.some(row => row.profile === item.profile)), ...written] };
      spaces.list.push(workspace);
      const profiles = workspace.bindings.map(item => item.profile);
      return json(response, { workspace, init: profiles.length ? profiles.map(init) : [init(null)], ...(failed.length ? { bindingErrors:
        failed.map(({ profile }) => ({ profile, error: `config ${profile}: [workspace."${path}"] refused by fixture`, code: 'CORE-400' })) } : {}) });
    }
    if (pathname === '/api/workspaces' && method === 'PATCH') {
      const workspace = registered(input?.path);
      if (!workspace) return json(response, { error: 'Workspace not found.' }, 404);
      if (typeof input.name !== 'string' || !input.name.trim()) return json(response, { error: 'Invalid name.' }, 400);
      workspace.name = input.name;
      return json(response, index());
    }
    if (pathname === '/api/workspaces' && method === 'DELETE') {
      const workspace = registered(searchParams.get('path'));
      if (!workspace) return json(response, { error: 'Workspace not found.' }, 404);
      if (workspace.bindings.length) {
        // Like the workstation: a Cell whose only workspace this is is named up front (workspaces.ts lastMapping).
        const only = workspace.bindings.map(item => item.profile).filter(profile =>
          [...spaces.list.flatMap(item => item.bindings), ...spaces.unregistered].filter(row => row.profile === profile).length === 1);
        return json(response, { error: only.length ? only.map(profile => profile === 'default'
          ? '这是 AIHub default 唯一的工作空间，请先为它绑定其他工作空间。'
          : `这是 AIHub ${profile} 唯一的工作空间，请先为它绑定其他工作空间，或移除该 AIHub。`).join('\n')
          : `AIHub ${workspace.bindings.map(item => item.profile).join('、')} 仍映射此目录，请先清空其项目再移除。`,
        profiles: workspace.bindings.map(item => item.profile) }, 409);
      }
      spaces.list = spaces.list.filter(item => item !== workspace);
      return json(response, { removed: true });
    }
    if (pathname === '/api/workspaces/init' && method === 'POST') {
      if (!registered(input?.path)) return json(response, { error: 'Workspace not found.' }, 404);
      return json(response, { init: init(input.profile ?? null) });
    }
    if (pathname === '/api/workspaces/projects' && method === 'GET') {
      const profile = searchParams.get('profile');
      if (!spaces.cells.some(cell => cell.profile === profile)) return json(response, { error: 'Unknown Cell.' }, 400);
      const candidates = spaces.candidates[profile];
      return json(response, Array.isArray(candidates) ? { candidates } : { candidates: null, reason: candidates?.reason ?? 'unavailable' });
    }
    if (pathname === '/api/workspaces/binding' && method === 'PUT') {
      const { path, profile, projects, expectHash } = input ?? {};
      const workspace = registered(path);
      const cell = spaces.cells.find(item => item.profile === profile);
      if (!workspace || !cell) return json(response, { error: 'Workspace or Cell not found.' }, 404);
      const checks = projects.map(name => ({ name, ok: spaces.known.has(name) }));
      if (checks.some(item => !item.ok)) return json(response, { error: 'AIHub 中找不到部分项目。', projects: checks }, 422);
      if (expectHash !== cell.configHash) {
        return json(response, { error: 'config: the config file changed since it was read (CORE-409)', code: 'CORE-409', source: 'pf' }, 409);
      }
      // Like the workstation: pf keeps at least one workspace per Cell (workstation/service/workspaces.ts lastMapping).
      const mappings = [...spaces.list.flatMap(item => item.bindings.map(row => ({ ...row, path: item.path }))), ...spaces.unregistered]
        .filter(row => row.profile === profile);
      if (!projects.length && mappings.length === 1 && mappings[0].path === path) {
        return json(response, { error: profile === 'default'
          ? '这是 AIHub default 唯一的工作空间，请先为它绑定其他工作空间。'
          : `这是 AIHub ${profile} 唯一的工作空间，请先为它绑定其他工作空间，或移除该 AIHub。`, cell: profile }, 409);
      }
      cell.configHash = `${cell.configHash}+`;
      workspace.bindings = [...workspace.bindings.filter(item => item.profile !== profile), ...(projects.length ? [{ profile, projects }] : [])];
      return json(response, { workspace, init: init(profile) });
    }
    return json(response, { error: 'Unsupported fixture workspace endpoint' }, 404);
  }

  return makeServer(async (request, response) => {
    try {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      const method = request.method;
      const input = ['POST', 'PATCH', 'PUT'].includes(method) ? JSON.parse((await Array.fromAsync(request)).join('') || 'null') : null;
      if (pathname === '/__fixture/reset' && method === 'POST') { reset(input ?? {}); return json(response, { ok: true }); }
      if (pathname === '/__fixture/trace' && method === 'GET') return json(response, calls);
      // The open page streams and their channels.
      if (pathname === '/__fixture/streams' && method === 'GET') {
        return json(response, [...streams.values()].map(page => Object.fromEntries(page.channels)));
      }
      if (pathname === '/__fixture/harness-finish' && method === 'POST') {
        const row = harnesses?.get(input?.harness);
        if (row?.updateStatus === 'updating') {
          row.state = 'ready';
          row.updateStatus = input.error ? 'failed' : row.version === input.version ? 'up-to-date' : 'updated';
          row.error = input.error;
          if (!input.error) row.version = input.version;
          return json(response, { ok: true });
        }
        if (row?.state !== 'installing') return json(response, { error: 'Fixture harness is not installing' }, 409);
        row.state = input.error ? 'failed' : 'ready';
        row.error = input.error;
        row.version = input.error ? undefined : '0.1.0-fixture';
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/job-question' && method === 'POST') {
        jobQuestion = { ...jobQuestion, id: 'ask-2', question: '请回答更新后的问题。' };
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/release' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        const reply = assistant('流式回答完成');
        row.context.push(reply);
        emit(row.id, { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: '流式回答完成' } });
        emit(row.id, { type: 'message_end', message: reply });
        end(row);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/dialog' && method === 'POST') {
        const row = rows.get(input.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        row.awaiting = true;
        if (row.dialog) emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
        row.dialog = { type: 'extension_ui_request', ...input.dialog };
        emit(row.id, row.dialog);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/emit' && method === 'POST') {
        if (!rows.has(input?.id)) return json(response, { error: 'Fixture session not found' }, 404);
        // Like the workstation's meta.json, the lease keeps the last reported usage and its statistics, whole.
        if (input.event?.type === 'context_usage') {
          const { usedTokens, contextWindow, stats } = input.event;
          rows.get(input.id).contextUsage = { usedTokens, contextWindow };
          rows.get(input.id).usageStats = stats;
        }
        emit(input.id, input.event);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/drop' && method === 'POST') {
        eventFailures = input?.failures ?? 0;
        if (input?.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        // A dropped connection: every page stream watching the session ends, with all its channels.
        for (const { page } of watchers(input?.id)) page.response.end();
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/outage' && method === 'POST') {
        offline = input.offline;
        if (input.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        return json(response, { ok: true });
      }
      if (pathname.startsWith('/api/')) {
        // The call trace records the workstation commands; saving UI state is not one of them.
        if (pathname !== '/api/client-state') calls.push({ method, pathname, type: input?.type, harness: input?.harness, action: input?.action,
          ...(input?.editOf !== undefined ? { editOf: input.editOf } : {}),
          ...(pathname.startsWith('/api/stream/') ? { session: input?.session, channel: input?.channel } : {}),
          ...(input?.type === 'extension_ui_response' || pathname === '/api/polyforge/answer' ? { answer: input } : {}) });
        if (offline) return json(response, { error: 'Fixture workstation unavailable' }, 503);
        // The workstation's browser login (service/station.ts, auth.ts): only the session cookie authenticates.
        const auth = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
        if (pathname === '/api/web-auth') {
          // The token stays fixed (specs wrapping this fixture match it), so signing out only expires the cookie.
          const cookie = (value, age) => `pi_web_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${tls ? '; Secure' : ''}`;
          if (method === 'GET') return json(response, { enabled: true, authenticated: auth });
          if (method === 'DELETE') return json(response, { ok: true }, 200, { 'set-cookie': cookie('', 0) });
          if (method !== 'POST') return json(response, { error: 'Method not allowed.' }, 405);
          if (input?.password !== password) return json(response, { error: 'Incorrect workstation password.' }, 401);
          return json(response, { ok: true }, 200, { 'set-cookie': cookie('fixture.token', 43200) });
        }
        if (!auth) return json(response, { error: 'Authentication required' }, 401);
        if (pathname === '/api/client-state') {
          if (method === 'GET') return json(response, { state: clientState });
          if (method !== 'PATCH' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, { error: 'Invalid client state' }, 400);
          for (const [key, value] of Object.entries(input)) {
            if (value === null) delete clientState[key];
            else clientState[key] = value;
          }
          return json(response, { state: clientState });
        }
        if (pathname === '/api/harnesses' && harnesses) {
          const snapshot = () => ({ harnesses: [...harnesses.values()] });
          if (method === 'GET') return json(response, snapshot());
          if (method === 'POST') {
            const row = harnesses.get(input?.harness);
            if (!row) return json(response, { error: 'Unknown fixture harness' }, 400);
            if (input.action === 'update') {
              if (row.state !== 'ready') return json(response, { error: 'Fixture harness is not ready' }, 409);
              row.state = 'installing';
              row.updateStatus = 'updating';
              delete row.error;
              return json(response, snapshot(), 202);
            }
            if (row.state === 'ready') return json(response, snapshot());
            row.state = 'installing';
            delete row.updateStatus;
            delete row.error;
            return json(response, snapshot(), 202);
          }
        }
        if (pathname === '/api/polyforge/cards' && method === 'GET') {
          return json(response, { pfPresent: true, cards: job ? [{ job, goal: '验证桌面工单栏', currentStep: 'build' }] : [] });
        }
        if (pathname === '/api/polyforge/running' && method === 'GET') {
          return json(response, { running: job && ['running', 'needs_input'].includes(job.status) ? 1 : 0 });
        }
        if (pathname === '/api/polyforge/watch' && method === 'GET') {
          if (searchParams.get('wi') !== job?.wi || searchParams.get('profile') !== job?.profile) return json(response, { status: null });
          return json(response, { status: {
            wi: job.wi, slug: job.slug, workflowStatus: 'running', currentStep: 'build',
            steps: [{ name: 'build', status: job.status }, { name: 'review', status: 'queued' }],
            ...(jobQuestion ? { pendingQuestion: jobQuestion } : {}),
          } });
        }
        if (pathname === '/api/polyforge/answer' && method === 'POST') {
          if (!jobQuestion || input?.wi !== job?.wi || input?.profile !== job?.profile) return json(response, { ok: false, error: 'Wrong test target' }, 400);
          if (jobMode === 'lost') return loseResponse(response);
          const askAt = jobQuestion.askedAt;
          jobQuestion = undefined;
          job.status = 'running';
          return json(response, { ok: true, ack: {
            kind: 'reply', askAt, at: '2026-11-29T12:01:00Z', delivered: true, step: 'build',
          } });
        }
        if (pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')) {
          return workspaceRoute(response, method, pathname, searchParams, input);
        }
        // The data views' reads answer for the Cell·项目 pairs the requested workspace maps (one memory and one work
        // item per pair), so a view shows data exactly when its scope has pairs.
        const memoryId = /^\/api\/memory\/(mem_[\w-]+)$/.exec(pathname)?.[1];
        if ((memoryId || ['/api/memory', '/api/polyforge/work-items', '/api/polyforge/tasks'].includes(pathname)) && method === 'GET') {
          const workspace = spaces.list.find(item => item.path === searchParams.get('workspace'));
          if (!workspace) return json(response, { error: 'Workspace not registered.' }, 404);
          const pairs = workspace.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })))
            .filter(pair => [...searchParams].every(([key, value]) => key === 'workspace' || key === 'q' || pair[key] === value));
          const memory = ({ project }) => ({ id: `mem_${project}`, title: `${project} 的发布约定`, project, type: 'doc.decision',
            updatedAt: '2026-11-29T12:00:00Z' });
          if (memoryId) {
            const pair = pairs.find(({ project }) => memoryId === `mem_${project}`);
            return pair ? json(response, { memory: { ...memory(pair), text: '发布前核对升级章节。' } }) : json(response, { error: 'Memory not found.' }, 404);
          }
          if (pathname === '/api/polyforge/tasks') return json(response, { tasks: [], pairs });
          if (pathname === '/api/memory') return json(response, { items: pairs.map(memory) });
          return json(response, { pairs, items: pairs.map(({ profile, project }, at) => ({ id: `wi_fixture${at + 10}`, slug: `${project}#${at + 10}`,
            project, profile, goal: `检查 ${project} 的发布说明`, status: 'queued' })) });
        }
        if (pathname === '/api/claude') return claude === 'unknown'
          ? json(response, { error: 'No capability probe' }, 404) : json(response, { available: claude });
        if (pathname === '/api/sessions') {
          return json(response, {
            sessions: [...rows.values()].filter(row => row.context.length || row.harness === 'claude')
              .map(({ id, cwd, name, context, harness, modified }) => ({ id, cwd, name, harness, firstMessage: context[0]?.content[0].text,
                workspace: matchSpace(cwd) ?? null, general: cwd === workspaceRoot, ...(modified ? { modified } : {}) })),
            defaultCwd: workspaceRoot,
            ...(stationIssue ? { stationIssue } : {}),
            runningSessionIds: [...rows.values()].filter(row => row.running).map(row => row.id),
            awaitingSessionIds: [...rows.values()].filter(row => row.awaiting).map(row => row.id),
          });
        }
        if (pathname === '/api/agent/new' && input?.type === 'ensure_session' && ['claude', 'pi'].includes(input.harness)) {
          if (harnesses && harnesses.get(input.harness).state !== 'ready') return json(response, { error: 'Fixture harness is not ready' }, 409);
          const id = `fixture-${++next}`;
          rows.set(id, { id, harness: input.harness, cwd: input.cwd, context: [], running: false });
          return json(response, { success: true, sessionId: id, ...(input.harness === 'claude' ? { harness: 'claude' } : {}) });
        }
        if (streamRoute(response, method, pathname, input)) return;
        const [, family, id, resource] = /^\/api\/(agent|sessions)\/([^/]+)(?:\/([^/]+))?$/.exec(pathname) ?? [];
        const row = rows.get(id);
        if (family === 'sessions' && !resource && method === 'DELETE') {
          // The workstation deletes only a session nobody used; it refuses any other and deletes nothing.
          const refuse = (status, error) => json(response, { error, ok: false, outcome: 'refused' }, status);
          if (!row) return refuse(404, 'Session not found.');
          if (deleteRefusals > 0) {
            deleteRefusals--;
            return refuse(409, '会话正在运行，不能删除。');
          }
          if (row.running || row.awaiting) return refuse(409, '会话正在运行，不能删除。');
          if (row.context.length) return refuse(409, '会话已有消息，不能删除。');
          rows.delete(id);
          for (const { page, name } of watchers(id)) {
            page.channels.delete(name);
            event(page.response, { channel: name, end: true });
          }
          return json(response, { ok: true, sessionId: id });
        }
        if (!row) return json(response, { error: 'Session not found' }, 404);
        if (family === 'sessions' && method === 'GET') {
          const oldestEntryId = row.older ? 'fixture-tail' : undefined;
          if (resource === 'context' && row.older && new URL(request.url, 'http://localhost').searchParams.get('before') === oldestEntryId) {
            return json(response, { before: oldestEntryId, context: { messages: row.older, entryIds: ['fixture-older'], hasMore: false } });
          }
          return json(response, { sessionId: id, context: {
            messages: row.context, entryIds: row.context.map((_, index) => `entry-${index}`), hasMore: Boolean(row.older), oldestEntryId,
          } });
        }
        if (resource === 'lease' && method === 'POST') {
          return json(response, { success: true, running: row.running, awaitingInput: row.awaiting === true,
            ...(row.contextUsage ? { contextUsage: row.contextUsage } : {}), ...(row.usageStats ? { usageStats: row.usageStats } : {}) });
        }
        if (input?.type === 'abort') { end(row, true); return json(response, { success: true, data: null }); }
        if (input?.type === 'resume') return json(response, { success: true });
        if (input?.type === 'extension_ui_response') {
          if (loseAnswer) {
            loseAnswer = false;
            return loseResponse(response);
          }
          if (input.id === row.dialog?.id) {
            row.dialog = undefined;
            row.awaiting = false;
            emit(id, { type: 'extension_ui_closed', id: input.id });
          }
          return json(response, { success: true, data: null });
        }
        if (input?.type === 'prompt' && typeof input.message === 'string') {
          if (reject) return json(response, { accepted: false, error: 'Fixture rejected prompt' }, 400);
          if (!watchers(id).length) return json(response, { error: 'Open SSE before submitting' }, 409);
          if (input.editOf !== undefined) {
            // 「从此处编辑」: the history continues from before that user message (entry ids are positions).
            const at = /^entry-(\d+)$/.exec(String(input.editOf));
            if (!at || row.context[Number(at[1])]?.role !== 'user') {
              return json(response, { accepted: false, error: 'Fork point was not found on the active branch.' }, 404);
            }
            row.context.splice(Number(at[1]));
          }
          const turn = user(input.message);
          row.running = true;
          row.awaiting = input.message.includes('权限');
          row.context.push(turn);
          emit(id, { type: 'agent_start' });
          emit(id, { type: 'message_end', message: turn });
          emit(id, { type: 'message_start', message: { role: 'assistant', content: [] } });
          emit(id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '流式' } });
          if (losePrompt) {
            losePrompt = false;
            end(row);
            return loseResponse(response);
          }
          return json(response, { success: true, data: null });
        }
        return json(response, { error: 'Unsupported fixture endpoint' }, 404);
      }
      if (assets && (pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname))) {
        const body = await readFile(join(assets, pathname === '/' ? 'index.html' : pathname));
        const mime = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        response.writeHead(200, { 'content-type': `${mime}; charset=utf-8` });
        return response.end(body);
      }
      return json(response, { error: 'Not found' }, 404);
    } catch (error) {
      if (response.headersSent) response.end();
      else json(response, { error: String(error) }, 500);
    }
  });
}
