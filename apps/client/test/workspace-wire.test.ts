// carries: apps/client/src/shared/workspace-wire.ts, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts, apps/client/src/renderer/transport.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostUnavailable } from '../src/shared/contract.ts';
import type { Connection } from '../src/shared/contract.ts';
import { PiWeb } from '../src/shared/pi-web.ts';
import { call, workstationTransport } from '../src/renderer/transport.ts';
import {
  bindingResult, initResult, projectCandidates, validFolderName, workspaceAdded, workspaceDeleted, workspaceDeletePlan, workspaceFolders, workspaceIndex,
} from '../src/shared/workspace-wire.ts';
import { Workstation } from '../src/shared/workstation.ts';

const index = {
  root: '/workspace',
  hostRoot: '/home/owner/polyforge/workspace',
  workspaces: [{ path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile: 'default', projects: ['polyforge', 'sandbox'] }] },
    { path: '/workspace/old', name: 'old', bindings: [], disabled: true as const }],
  unregistered: [{ path: '/workspace/legacy', profile: 'team', projects: ['docs'] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'a'.repeat(64) }, { profile: 'team', state: 'invalid', configHash: null },
    // The workstation could not read this Cell's pf config.
    { profile: 'locked', state: 'serving', configHash: null, unreadable: true as const }],
};

test('the workspace index is taken whole or refused', () => {
  assert.deepEqual(workspaceIndex(index), index);
  assert.deepEqual(workspaceIndex({ ...index, unavailable: 'pf 不可读' }).unavailable, 'pf 不可读');
  // A workstation without PF_STATION_WORKSPACE_HOST says null.
  assert.equal(workspaceIndex({ ...index, hostRoot: null }).hostRoot, null);
  for (const broken of [
    { ...index, root: 'workspace' },
    { ...index, hostRoot: undefined },
    { ...index, hostRoot: 'relative' },
    { ...index, hostRoot: '/home/a\nb' },
    { ...index, workspaces: [{ path: '/workspace/x', name: '', bindings: [] }] },
    { ...index, workspaces: [{ path: '/workspace/x', name: 'x', bindings: [{ profile: 'Bad Cell', projects: [] }] }] },
    { ...index, cells: [{ profile: 'default', state: 'gone', configHash: null }] },
    { ...index, cells: [{ profile: 'default', state: 'serving', configHash: null, unreadable: 'yes' }] },
    { ...index, unregistered: undefined },
  ]) assert.throws(() => workspaceIndex(broken), /无效的工作空间数据/);
});

test('init results keep pf\'s own failure text', () => {
  assert.deepEqual(initResult({ ok: true, profile: null, notesFile: '/workspace/x/AGENTS.md', memoryPolicy: 'unmapped' }),
    { ok: true, profile: null, notesFile: '/workspace/x/AGENTS.md', memoryPolicy: 'unmapped' });
  assert.deepEqual(initResult({ ok: false, profile: 'default', error: 'pf: init: permission denied' }),
    { ok: false, profile: 'default', error: 'pf: init: permission denied' });
  assert.throws(() => initResult({ ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'other' }));
});

test('folder names follow the workstation: one segment, no dot folder, quote, backslash or control character', () => {
  for (const name of ['alpha', '新项目', 'a b', 'x'.repeat(64), 'v1.2']) assert.equal(validFolderName(name), true, name);
  for (const name of ['', '   ', '.hidden', '.', '..', 'a/b', 'a\\b', 'quote"d', 'tab\there', 'x'.repeat(65), 7]) {
    assert.equal(validFolderName(name), false, String(name));
  }
});

test('folders, added workspaces, candidates, removals and bindings read their success and refusal shapes', () => {
  const folders = { truncated: false, folders: [{ name: 'a', state: 'free' }, { name: 'b', state: 'readonly' }, { name: 'c', state: 'contains' }] };
  assert.deepEqual(workspaceFolders(folders), folders);
  for (const broken of [{ folders: [] }, { truncated: true, folders: [{ name: 'a', state: 'workspace' }] },
    { truncated: false, folders: [{ name: '.cache', state: 'free' }] }, { truncated: false, folders: [{ name: 'a/b', state: 'free' }] }]) {
    assert.throws(() => workspaceFolders(broken), /无效的工作空间数据/, JSON.stringify(broken));
  }
  const added = { workspace: index.workspaces[0], init: [{ ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'inserted' }] };
  assert.deepEqual(workspaceAdded(added), added);
  assert.deepEqual(workspaceAdded({ ...added, bindingErrors: [] }), added);
  assert.deepEqual(workspaceAdded({ ...added, bindingErrors: [{ profile: 'team', error: 'config changed', code: 'CORE-409' }, { profile: 'x', error: '' }] }),
    { ...added, bindingErrors: [{ profile: 'team', error: 'config changed', code: 'CORE-409' }, { profile: 'x', error: '未写入，未返回原因。' }] });
  assert.throws(() => workspaceAdded({ ...added, bindingErrors: [{ profile: 'Bad Cell', error: 'x' }] }));
  assert.deepEqual(projectCandidates({ candidates: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] }),
    { candidates: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] });
  assert.deepEqual(projectCandidates({ candidates: null, reason: 'unavailable' }), { candidates: null, reason: 'unavailable' });
  assert.throws(() => projectCandidates({ candidates: null, reason: 'unsupported' }), /无效的工作空间数据/);
  assert.throws(() => workspaceIndex({ ...index, workspaces: [{ ...index.workspaces[0], disabled: 'yes' }] }), /无效的工作空间数据/);
  const plan = { path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile: 'default', projects: ['polyforge'] }],
    expect: { default: 'a'.repeat(64) }, sessions: 2, capsules: 1, blockers: ['AIHub default 有在途工单 polyforge#9，请先处理或取消。'] };
  assert.deepEqual(workspaceDeletePlan(plan), plan);
  assert.throws(() => workspaceDeletePlan({ ...plan, sessions: -1 }), /无效的工作空间数据/);
  assert.throws(() => workspaceDeletePlan({ ...plan, expect: { 'Bad Cell': 'x' } }), /无效的工作空间数据/);
  assert.deepEqual(workspaceDeleted({ deleted: true, sessions: 2 }), { deleted: true, sessions: 2 });
  assert.throws(() => workspaceDeleted({ removed: true }), /无效的工作空间数据/);
  assert.deepEqual(bindingResult(422, { error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] }),
    { kind: 'invalid', error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] });
  // Only pf's refusal carries source: 'pf'; the workstation's own 409 has none.
  assert.deepEqual(bindingResult(409, { error: 'config changed', code: 'CORE-409', source: 'pf' }),
    { kind: 'conflict', error: 'config changed', code: 'CORE-409', source: 'pf' });
  assert.deepEqual(bindingResult(409, { error: '另一个工作空间操作正在进行。' }), { kind: 'conflict', error: '另一个工作空间操作正在进行。' });
  // A project the Cell maps elsewhere names where, for 「从 A 解绑后绑到这里」.
  const conflicts = [{ profile: 'default', project: 'polyforge', path: '/workspace/polyforge', name: 'polyforge' },
    { profile: 'default', project: 'docs', path: '/workspace/legacy', name: null }];
  assert.deepEqual(bindingResult(409, { error: '项目 polyforge 已绑定到工作空间 polyforge（AIHub default）。', conflicts }),
    { kind: 'conflict', error: '项目 polyforge 已绑定到工作空间 polyforge（AIHub default）。', conflicts });
  assert.throws(() => bindingResult(409, { error: 'x', conflicts: [{ ...conflicts[0], path: 'relative' }] }), /无效的工作空间数据/);
  assert.deepEqual(bindingResult(200, { workspace: index.workspaces[0], init: null, configHash: 'b'.repeat(64) }),
    { kind: 'saved', workspace: index.workspaces[0], init: null, configHash: 'b'.repeat(64) });
  assert.equal(bindingResult(200, { workspace: index.workspaces[0], init: null })?.kind, 'saved');
  assert.equal(bindingResult(500, {}), undefined);
});

test('the transport validates workspace inputs and maps refusals to results', async () => {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const replies: [number, unknown][] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const [status, body] = replies.shift() ?? [200, {}];
    return Response.json(body, { status });
  };
  const workstation = new Workstation(origin => new PiWeb(origin, true, fetch as typeof globalThis.fetch), () => {});
  replies.push([200, { enabled: false, authenticated: true }], [200, { sessions: [{ id: 's1', cwd: '/workspace/polyforge/sub', workspace: '/workspace/polyforge',
    general: false, createdAt: 3, modified: 5 }, { id: 's2', cwd: '/workspace', general: true },
    { id: 's3', cwd: '/workspace/gone', workspace: null, general: false, deletedWorkspace: 'gone' }], defaultCwd: '/workspace',
    stationIssue: '需要更新 Mac 应用/主机镜像：pf 版本过旧。' }], [200, { available: true }]);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key, list } = connected.value as Connection;
  assert.deepEqual(list.sessions.map(row => [row.workspace, row.general, row.modified, row.deletedWorkspace]),
    [['/workspace/polyforge', false, 5, undefined], [null, true, undefined, undefined], [null, false, undefined, 'gone']],
    'the filter age is the last activity, not the creation time; a deleted workspace names its sessions');
  assert.equal(list.stationIssue, '需要更新 Mac 应用/主机镜像：pf 版本过旧。');

  assert.deepEqual(await workstation.call('bindWorkspace', { key, path: 'relative', profile: 'default', projects: [], expectHash: null }),
    { ok: false, error: '工作空间路径无效。' });
  assert.deepEqual(await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: ['a', 'a'], expectHash: null }),
    { ok: false, error: '项目名无效或重复。' });
  replies.push([422, { error: '项目不存在', projects: [{ name: 'nope', ok: false }] }]);
  const refused = await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: ['nope'], expectHash: 'h' });
  assert.deepEqual(refused, { ok: true, value: { kind: 'invalid', error: '项目不存在', projects: [{ name: 'nope', ok: false }] } });
  assert.deepEqual(requests.at(-1), { method: 'PUT', url: 'https://station.test/api/workspaces/binding',
    body: { path: '/workspace/polyforge', profile: 'default', projects: ['nope'], expectHash: 'h' } });
  replies.push([409, { error: '文件夹不存在。' }]);
  assert.deepEqual(await workstation.call('addWorkspace', { key, name: 'new', create: false, bindings: [] }), { ok: false, error: '文件夹不存在。' });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: 'https://station.test/api/workspaces', body: { name: 'new', create: false, bindings: [] } });
  // 「从 A 解绑后绑到这里」 sends the directories to release.
  replies.push([200, { workspace: index.workspaces[0], init: null, configHash: 'c'.repeat(64) }]);
  assert.equal((await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: ['docs'], expectHash: 'h',
    release: ['/workspace/legacy'] })).ok, true);
  assert.deepEqual(requests.at(-1)?.body, { path: '/workspace/polyforge', profile: 'default', projects: ['docs'], expectHash: 'h', release: ['/workspace/legacy'] });
  assert.deepEqual(await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: [], expectHash: 'h',
    release: ['relative'] }), { ok: false, error: '要解绑的工作空间无效。' });
  // 停用 is a PATCH of the registry; the delete's plan a GET; the delete a POST whose refusal is the workstation's text.
  replies.push([200, index]);
  assert.equal((await workstation.call('setWorkspaceDisabled', { key, path: '/workspace/old', disabled: false })).ok, true);
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: 'https://station.test/api/workspaces', body: { path: '/workspace/old', disabled: false } });
  assert.deepEqual(await workstation.call('setWorkspaceDisabled', { key, path: '/workspace/old', disabled: 'no' } as never),
    { ok: false, error: '停用状态无效。' });
  replies.push([200, { path: '/workspace/old', name: 'old', bindings: [], expect: {}, sessions: 0, capsules: 0, blockers: [] }]);
  assert.equal((await workstation.workspaceDeletePlan(key, new AbortController().signal, '/workspace/old')).sessions, 0);
  assert.deepEqual(requests.at(-1), { method: 'GET', url: 'https://station.test/api/workspaces/delete?path=%2Fworkspace%2Fold' });
  await assert.rejects(workstation.workspaceDeletePlan(key, new AbortController().signal, 'relative'), /工作空间路径无效/);
  await assert.rejects(workstation.workspaceDeletePlan('other', new AbortController().signal, '/workspace/old'), /主机连接已切换/);
  replies.push([404, { error: 'Not found.' }], [409, { error: '会话「修复」正在运行，请先停止。', blockers: ['会话「修复」正在运行，请先停止。'] }]);
  assert.deepEqual(await workstation.call('deleteWorkspace', { key, path: '/workspace/old', confirmName: 'old', expect: {} }),
    { ok: false, error: '会话「修复」正在运行，请先停止。' });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: 'https://station.test/api/workspaces/delete',
    body: { path: '/workspace/old', confirmName: 'old', expect: {} } });
  replies.push([404, { error: 'Not found.' }], [200, { deleted: true, sessions: 3 }]);
  assert.deepEqual(await workstation.call('deleteWorkspace', { key, path: '/workspace/old', confirmName: 'old', expect: {} }),
    { ok: true, value: { deleted: true, sessions: 3 } });

  // Adding: the input is checked before any request; a refusal is the workstation's text, a lost answer unknown.
  const sent = requests.length;
  for (const input of [{ name: '.hidden', create: true, bindings: [] }, { name: 'a/b', create: true, bindings: [] },
    { name: 'x', create: 'yes', bindings: [] }, { name: 'x', create: true, bindings: [{ profile: 'default', projects: [] }] },
    { name: 'x', create: true, bindings: [{ profile: 'default', projects: ['a'] }, { profile: 'default', projects: ['b'] }] }]) {
    assert.equal((await workstation.call('addWorkspace', { key, ...input } as never)).ok, false, JSON.stringify(input));
  }
  assert.equal(requests.length, sent);
  const bindings = [{ profile: 'default', projects: ['polyforge'] }];
  replies.push([200, { workspace: { path: '/workspace/new', name: 'new', bindings }, init: [{ ok: true, profile: 'default', notesFile: 'AGENTS.md',
    memoryPolicy: 'inserted' }] }]);
  assert.equal((await workstation.call('addWorkspace', { key, name: 'new', create: true, bindings })).ok, true);
  assert.deepEqual(requests.at(-1), { method: 'POST', url: 'https://station.test/api/workspaces', body: { name: 'new', create: true, bindings } });
  replies.push([422, { error: '无法通过 AIHub default 读取项目 nope。\n未做任何更改。' }]);
  assert.deepEqual(await workstation.call('addWorkspace', { key, name: 'new', create: true, bindings: [{ profile: 'default', projects: ['nope'] }] }),
    { ok: false, error: '无法通过 AIHub default 读取项目 nope。\n未做任何更改。' });
  replies.push([200, { truncated: false, folders: [{ name: 'a', state: 'free' }] }]);
  assert.deepEqual(await workstation.call('workspaceFolders', { key }), { ok: true, value: { truncated: false, folders: [{ name: 'a', state: 'free' }] } });
  assert.deepEqual(requests.at(-1), { method: 'GET', url: 'https://station.test/api/workspaces/folders' });
});

test('a failure between the page and the host service is told from the host\'s own answer, and marked so a read may go again', async () => {
  // What answers a read: [status, body, content type], or a thrown fetch (the connection refused or reset).
  const replies: ([number, string, string] | 'drop')[] = [];
  const fetch = async () => {
    const reply = replies.shift() ?? [200, '{}', 'application/json'];
    if (reply === 'drop') throw new TypeError('fetch failed');
    return new Response(reply[1] || null, { status: reply[0], headers: { 'content-type': reply[2] } });
  };
  const workstation = new Workstation(origin => new PiWeb(origin, true, fetch as typeof globalThis.fetch), () => {});
  replies.push([200, JSON.stringify({ enabled: false, authenticated: true }), 'application/json'],
    [200, JSON.stringify({ sessions: [], defaultCwd: '/workspace' }), 'application/json'], [200, JSON.stringify({ harnesses: [] }), 'application/json']);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key } = connected.value as Connection;
  const gateway = (status: number) => `主机服务暂时连不上（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`;
  // A proxy in front of the host (Caddy, tailscale serve) answers 502/503/504 without the host's JSON while the host
  // restarts or the link drops: not the host's verdict, never the registry's 503 text.
  replies.push([502, '', 'text/plain'], [503, '', ''], [504, 'Gateway Timeout', 'text/html']);
  for (const status of [502, 503, 504]) {
    assert.deepEqual(await workstation.call('workspaces', { key }), { ok: false, error: gateway(status), unavailable: true });
  }
  replies.push('drop');
  assert.deepEqual(await workstation.call('workspaces', { key }),
    { ok: false, error: '主机无响应，请检查地址、证书和代理；若已发送命令，先查看会话状态。', unavailable: true });
  // The host's own 502/503 carries its reason as JSON: that is its answer, shown as it says.
  replies.push([503, JSON.stringify({ error: '工作空间登记表损坏，已暂停读写。' }), 'application/json'],
    [502, JSON.stringify({ error: '返回结果无法识别。' }), 'application/json']);
  assert.deepEqual(await workstation.call('workspaces', { key }), { ok: false, error: '工作空间登记表损坏，已暂停读写。' });
  assert.deepEqual(await workstation.call('workspaces', { key }), { ok: false, error: '返回结果无法识别。' });
  // The session list reads the same way, and the page's transport throws HostUnavailable for such a reply.
  replies.push([502, '', 'text/plain']);
  assert.deepEqual(await workstation.call('list', { key }), { ok: false, error: gateway(502), unavailable: true });
  const transport = workstationTransport(origin => new PiWeb(origin, true, fetch as typeof globalThis.fetch));
  replies.push([200, JSON.stringify({ enabled: false, authenticated: true }), 'application/json'],
    [200, JSON.stringify({ sessions: [], defaultCwd: '/workspace' }), 'application/json'], [200, JSON.stringify({ harnesses: [] }), 'application/json']);
  const page = await call(transport, 'connect', { address: 'https://station.test', auth: 'none', password: '' });
  replies.push([502, '', 'text/plain'], [409, JSON.stringify({ error: '目录已登记。' }), 'application/json']);
  await assert.rejects(call(transport, 'workspaces', { key: page.key }), error => error instanceof HostUnavailable && error.message === gateway(502));
  await assert.rejects(call(transport, 'workspaces', { key: page.key }), error => !(error instanceof HostUnavailable) && error instanceof Error);
});

test('the delete plan is a read its signal aborts: closing 删除工作空间 drops the request (owner 12-03)', async () => {
  const seen: AbortSignal[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/api/web-auth') return Response.json({ enabled: false, authenticated: true });
    if (pathname === '/api/sessions') return Response.json({ sessions: [], defaultCwd: '/workspace' });
    if (pathname !== '/api/workspaces/delete') return Response.json({});
    seen.push(init!.signal!);
    // The host takes its time (the plan may wait up to 65 s); only an abort ends the wait.
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }));
  };
  const workstation = new Workstation(origin => new PiWeb(origin, true, fetch as typeof globalThis.fetch), () => {});
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const key = (connected.value as { key: string }).key;
  const closing = new AbortController();
  const plan = workstation.workspaceDeletePlan(key, closing.signal, '/workspace/old');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].aborted, false);
  closing.abort();
  await assert.rejects(plan, /已取消/);
  assert.equal(seen[0].aborted, true);
  workstation.close();
});

test('native workspace writes use only the owner page routes and preserve refusal and unknown outcomes', async () => {
  const origin = 'https://station.test';
  const writes: unknown[] = [];
  const path = '/srv/projects/with space';
  const workspace = { path: '/data/projects/real', name: 'real', bindings: [] };
  let version = () => Response.json({ version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' });
  let remove = () => Response.json({ error: '请先关闭终端。', blockers: ['请先关闭终端。'] }, { status: 409 });
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    if (pathname === '/api/web-auth') return Response.json({ enabled: true, authenticated: true });
    if (pathname === '/api/sessions') return Response.json({ sessions: [] });
    if (pathname === '/api/version') return version();
    if (init?.method === 'POST') {
      const headers = new Headers(init.headers);
      assert.equal(headers.get('origin'), origin);
      assert.ok(headers.get('idempotency-key'));
      assert.equal(init.credentials, 'same-origin');
      writes.push([pathname + search, JSON.parse(String(init.body))]);
      if (pathname.endsWith('/register')) return Response.json({ workspace });
      if (pathname.endsWith('/deregister')) return remove();
    }
    return Response.json({});
  };
  const workstation = new Workstation(addr => new PiWeb(addr, 'browser', fetch), () => {});
  const connected = await workstation.call('connect', { address: origin, auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key } = connected.value as Connection;
  assert.deepEqual(await workstation.call('workspaceMode', { key }), { ok: true, value: 'native' });
  assert.equal((await workstation.call('registerWorkspace', { key, path: 'relative' })).ok, false);
  assert.deepEqual(await workstation.call('registerWorkspace', { key, path }), { ok: true, value: workspace });
  assert.deepEqual(await workstation.call('deregisterWorkspace', { key, path: workspace.path }), { ok: false, error: '请先关闭终端。' });
  remove = () => Response.json({ error: 'Not found.' }, { status: 404 });
  assert.equal((await workstation.call('deregisterWorkspace', { key, path: workspace.path })).ok, false);
  remove = () => Response.json({ error: '无法读取工作空间登记表。' }, { status: 503 });
  assert.deepEqual(await workstation.call('deregisterWorkspace', { key, path: workspace.path }),
    { ok: false, error: '无法读取工作空间登记表。' });
  remove = () => Response.json({ deleted: true, sessions: 2 });
  const unknown = await workstation.call('deregisterWorkspace', { key, path: workspace.path });
  assert.ok(!unknown.ok && unknown.outcome === 'unknown');
  remove = () => { throw new TypeError('connection reset'); };
  const lost = await workstation.call('deregisterWorkspace', { key, path: workspace.path });
  assert.ok(!lost.ok && lost.outcome === 'unknown');
  remove = () => Response.json({ deregistered: true, sessions: 2 });
  assert.deepEqual(await workstation.call('deregisterWorkspace', { key, path: workspace.path }),
    { ok: true, value: { deregistered: true, sessions: 2 } });
  for (const reply of [
    () => Response.json({ version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' }),
    () => Response.json({ version: '0.3.0-rc.5' }),
    () => new Response('missing', { status: 404 }),
    () => new Response('offline', { status: 503 }),
  ]) {
    version = reply;
    assert.equal((await workstation.call('deleteWorkspace', { key, path: workspace.path, confirmName: workspace.name, expect: {} })).ok, false);
  }
  assert.deepEqual(writes, [['/api/workspaces/register', { path }],
    ...Array.from({ length: 6 }, () => ['/api/workspaces/deregister', { path: workspace.path }])]);
  workstation.close();
});
