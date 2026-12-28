// carries: packages/contract/src/wire/client/workspace-wire.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/host-connection.ts, packages/ui/src/kit/transport.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandOutcomeUnknown, HostRefused, HostUnavailable, TimedOut, WriteRefused } from '@polyforge/contract';
import type { Connection } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { call } from '@polyforge/ui/kit/browser';
import { workstationTransport } from '../src/renderer/workstation-transport.ts';
import { bindingResult, initResult, projectCandidates, workspaceIndex } from '@polyforge/contract';
import { Workstation } from '@polyforge/ui/session/connection';
import { replying } from './station-reply.ts';

const index = {
  root: '/workspace',
  hostRoot: '/home/owner/polyforge/workspace',
  workspaces: [{ path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile: 'default', projects: ['polyforge', 'sandbox'] }] },
    { path: '/workspace/old', name: 'old', bindings: [], disabled: true as const }],
  unregistered: [{ path: '/workspace/legacy', profile: 'team', projects: ['docs'] }],
  cells: [{ profile: 'default', state: 'serving', configHash: 'a'.repeat(64) }, { profile: 'team', state: 'invalid', configHash: null },
    // An unreadable connection cannot supply a version for a binding write.
    { profile: 'locked', state: 'serving', configHash: null, unreadable: true as const }],
};

test('the workspace index is taken whole or refused', () => {
  assert.deepEqual(workspaceIndex(index), index);
  assert.deepEqual(workspaceIndex({ ...index, unavailable: 'pf 不可读' }).unavailable, 'pf 不可读');
  // null: the workstation does not know it.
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
  assert.deepEqual(initResult({ ok: false, profile: 'default', error: 'layout: permission denied' }),
    { ok: false, profile: 'default', error: 'layout: permission denied' });
  assert.throws(() => initResult({ ok: true, profile: 'default', notesFile: 'AGENTS.md', memoryPolicy: 'other' }));
});

test('candidates and bindings read their success and refusal shapes', () => {
  assert.deepEqual(projectCandidates({ candidates: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] }),
    { candidates: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] });
  assert.deepEqual(projectCandidates({ candidates: null, reason: 'unavailable' }), { candidates: null, reason: 'unavailable' });
  assert.throws(() => projectCandidates({ candidates: null, reason: 'unsupported' }), /无效的工作空间数据/);
  assert.throws(() => workspaceIndex({ ...index, workspaces: [{ ...index.workspaces[0], disabled: 'yes' }] }), /无效的工作空间数据/);
  assert.deepEqual(bindingResult(422, { error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] }),
    { kind: 'invalid', error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] });
  // Only pf's refusal carries source: 'pf'; the workstation's own 409 has none.
  assert.deepEqual(bindingResult(409, { error: 'config changed', code: 'CORE-409', source: 'pf' }),
    { kind: 'conflict', error: 'config changed', code: 'CORE-409', source: 'pf' });
  assert.deepEqual(bindingResult(409, { error: '另一个工作空间操作正在进行。' }), { kind: 'conflict', error: '另一个工作空间操作正在进行。' });
  // A project the Cell maps elsewhere names where, for the move to another workspace.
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

test('the transport maps workspace refusals to results', async () => {
  const requests: { method: string; url: string; body?: unknown }[] = [];
  const replies: [number, unknown][] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ method: init?.method ?? 'GET', url: String(url), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const [status, body] = replies.shift() ?? [200, {}];
    return Response.json(body, { status });
  };
  const workstation = replying(new Workstation(origin => new PageTransport(origin, true, fetch as typeof globalThis.fetch), () => {}));
  replies.push([200, { enabled: false, authenticated: true }], [200, { sessions: [{ id: 's1', cwd: '/workspace/polyforge/sub', workspace: '/workspace/polyforge',
    general: false, createdAt: 3, modified: 5 }, { id: 's2', cwd: '/workspace', general: true },
    { id: 's3', cwd: '/workspace/gone', workspace: null, general: false, deletedWorkspace: 'gone' }], defaultCwd: '/workspace' }], [200, { available: true }]);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key, list } = connected.value as Connection;
  assert.deepEqual(list.sessions.map(row => [row.workspace, row.general, row.modified, row.deletedWorkspace]),
    [['/workspace/polyforge', false, 5, undefined], [null, true, undefined, undefined], [null, false, undefined, 'gone']],
    'the filter age is the last activity, not the creation time; a deleted workspace names its sessions');

  replies.push([422, { error: '项目不存在', projects: [{ name: 'nope', ok: false }] }]);
  const refused = await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: ['nope'], expectHash: 'h' });
  assert.deepEqual(refused, { ok: true, value: { kind: 'invalid', error: '项目不存在', projects: [{ name: 'nope', ok: false }] } });
  assert.deepEqual(requests.at(-1), { method: 'PUT', url: 'https://station.test/api/workspaces/binding',
    body: { path: '/workspace/polyforge', profile: 'default', projects: ['nope'], expectHash: 'h' } });
  // A move to another workspace sends the directories to release.
  replies.push([200, { workspace: index.workspaces[0], init: null, configHash: 'c'.repeat(64) }]);
  assert.equal((await workstation.call('bindWorkspace', { key, path: '/workspace/polyforge', profile: 'default', projects: ['docs'], expectHash: 'h',
    release: ['/workspace/legacy'] })).ok, true);
  assert.deepEqual(requests.at(-1)?.body, { path: '/workspace/polyforge', profile: 'default', projects: ['docs'], expectHash: 'h', release: ['/workspace/legacy'] });
  replies.push([200, index]);
  assert.equal((await workstation.call('setWorkspaceDisabled', { key, path: '/workspace/old', disabled: false })).ok, true);
  assert.deepEqual(requests.at(-1), { method: 'PATCH', url: 'https://station.test/api/workspaces', body: { path: '/workspace/old', disabled: false } });
});

test('a failure between the page and the host service is told from the host\'s own answer, and marked so a read may go again', async () => {
  // [status, body, content type], or a thrown fetch (the connection refused or reset).
  const replies: ([number, string, string] | 'drop')[] = [];
  const fetch = async () => {
    const reply = replies.shift() ?? [200, '{}', 'application/json'];
    if (reply === 'drop') throw new TypeError('fetch failed');
    return new Response(reply[1] || null, { status: reply[0], headers: { 'content-type': reply[2] } });
  };
  const workstation = replying(new Workstation(origin => new PageTransport(origin, true, fetch as typeof globalThis.fetch), () => {}));
  replies.push([200, JSON.stringify({ enabled: false, authenticated: true }), 'application/json'],
    [200, JSON.stringify({ sessions: [], defaultCwd: '/workspace' }), 'application/json'], [200, JSON.stringify({ harnesses: [] }), 'application/json']);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key } = connected.value as Connection;
  const gateway = (status: number) => `主机服务暂时连不上（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`;
  // A proxy in front of the host (Caddy, tailscale serve) answers 502/503/504 without the host's JSON while the host restarts
  // or the link drops: not the host's verdict, never the registry's 503 text.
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
  // The page's transport throws HostUnavailable for such a reply.
  replies.push([502, '', 'text/plain']);
  assert.deepEqual(await workstation.call('list', { key }), { ok: false, error: gateway(502), unavailable: true });
  const transport = workstationTransport(origin => new PageTransport(origin, true, fetch as typeof globalThis.fetch));
  replies.push([200, JSON.stringify({ enabled: false, authenticated: true }), 'application/json'],
    [200, JSON.stringify({ sessions: [], defaultCwd: '/workspace' }), 'application/json'], [200, JSON.stringify({ harnesses: [] }), 'application/json']);
  const page = await call(transport, 'connect', { address: 'https://station.test', auth: 'none', password: '' });
  replies.push([502, '', 'text/plain'], [409, JSON.stringify({ error: '目录已登记。' }), 'application/json']);
  await assert.rejects(call(transport, 'workspaces', { key: page.key }), error => error instanceof HostUnavailable && error.message === gateway(502));
  await assert.rejects(call(transport, 'workspaces', { key: page.key }), error => !(error instanceof HostUnavailable) && error instanceof Error);
});

test('a 5xx with the host\'s own words is thrown as its words: no lost connection, no refusal, no unknown outcome', async () => {
  const replies: [number, unknown][] = [[200, { enabled: false, authenticated: true }], [200, { sessions: [] }], [200, { harnesses: [] }]];
  const fetch = async () => {
    const [status, body] = replies.shift()!;
    return Response.json(body, { status });
  };
  const transport = workstationTransport(origin => new PageTransport(origin, true, fetch as typeof globalThis.fetch));
  const { key } = await call(transport, 'connect', { address: 'https://station.test', auth: 'none', password: '' });
  replies.push([503, { error: '工作空间登记表损坏，已暂停读写。' }]);
  await assert.rejects(call(transport, 'workspaces', { key }), (error: Error) => {
    assert.equal(error.message, '工作空间登记表损坏，已暂停读写。');
    for (const kind of [HostUnavailable, TimedOut, HostRefused, WriteRefused, CommandOutcomeUnknown]) assert.ok(!(error instanceof kind), kind.name);
    return true;
  });
});

test('workspace writes use only the owner page routes and preserve refusal and unknown outcomes', async () => {
  const origin = 'https://station.test';
  const writes: unknown[] = [];
  const path = '/srv/projects/with space';
  const workspace = { path: '/data/projects/real', name: 'real', bindings: [] };
  let remove = () => Response.json({ error: '请先关闭终端。', blockers: ['请先关闭终端。'] }, { status: 409 });
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, search } = new URL(String(url));
    if (pathname === '/api/web-auth') return Response.json({ enabled: true, authenticated: true });
    if (pathname === '/api/sessions') return Response.json({ sessions: [] });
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
  const workstation = replying(new Workstation(addr => new PageTransport(addr, 'browser', fetch), () => {}));
  const connected = await workstation.call('connect', { address: origin, auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key } = connected.value as Connection;
  assert.deepEqual(await workstation.call('registerWorkspace', { key, path }), { ok: true, value: workspace });
  assert.deepEqual(await workstation.call('deregisterWorkspace', { key, path: workspace.path }), { ok: false, error: '请先关闭终端。', denied: true });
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
  assert.deepEqual(writes, [['/api/workspaces/register', { path }],
    ...Array.from({ length: 6 }, () => ['/api/workspaces/deregister', { path: workspace.path }])]);
  workstation.close();
});

test('workspace browse and folder actions send their routes and headers and read valid replies', async () => {
  const origin = 'https://station.test';
  const requests: { method: string; url: string; origin: string | null; key: string | null; body?: unknown }[] = [];
  const replies: [number, unknown][] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const { pathname, search } = new URL(String(url));
    if (pathname === '/api/web-auth') return Response.json({ enabled: true, authenticated: true });
    if (pathname === '/api/sessions') return Response.json({ sessions: [] });
    if (pathname === '/api/harnesses') return Response.json({ harnesses: [] });
    requests.push({ method: init?.method ?? 'GET', url: pathname + search, origin: headers.get('origin'),
      key: headers.get('idempotency-key'), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    const [status, body] = replies.shift() ?? [200, {}];
    return Response.json(body, { status });
  };
  const workstation = replying(new Workstation(addr => new PageTransport(addr, 'browser', fetch), () => {}));
  const connected = await workstation.call('connect', { address: origin, auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key } = connected.value as Connection;
  const browsed = { state: 'ok' as const, path: '/home/example/project', home: '/home/example', parent: '/home/example', hidden: true,
    truncated: false, entries: [{ state: 'ok' as const, name: 'child', path: '/home/example/project/child', enterable: true },
      { state: 'protected' as const, reason: 'name-invalid' as const, name: 'bad"dir', path: '/home/example/bad"dir', enterable: true }] };
  replies.push([200, browsed]);
  assert.deepEqual(await workstation.call('browseWorkspace', { key, path: '/home/example/project', hidden: true }),
    { ok: true, value: browsed });
  assert.deepEqual(requests.at(-1), { method: 'GET', url: '/api/workspaces/browse?path=%2Fhome%2Fexample%2Fproject&hidden=1', origin: null, key: null });
  replies.push([200, { ...browsed, hidden: false, parent: null, entries: [] }]);
  assert.equal((await workstation.call('browseWorkspace', { key })).ok, true);
  assert.equal(requests.at(-1)?.url, '/api/workspaces/browse');
  replies.push([200, { state: 'ok', path: '/home/example/new' }]);
  assert.deepEqual(await workstation.call('createWorkspaceFolder', { key, parent: '/home/example', name: 'new', hidden: false }),
    { ok: true, value: { state: 'ok', path: '/home/example/new' } });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/workspaces/folder', origin, key: requests.at(-1)!.key,
    body: { parent: '/home/example', name: 'new' } });
  assert.ok(requests.at(-1)?.key);
  replies.push([409, { error: '已有同名的文件或符号链接。' }]);
  assert.deepEqual(await workstation.call('createWorkspaceFolder', { key, parent: '/home/example', name: 'file' }),
    { ok: false, error: '已有同名的文件或符号链接。', denied: true });
  replies.push([200, { state: 'ok', path: '/home/example/renamed' }]);
  assert.deepEqual(await workstation.call('renameWorkspaceFolder', { key, path: '/home/example/new', name: 'renamed' }),
    { ok: true, value: { state: 'ok', path: '/home/example/renamed' } });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/workspaces/folder/rename', origin, key: requests.at(-1)!.key,
    body: { path: '/home/example/new', name: 'renamed' } });
  assert.ok(requests.at(-1)?.key);
  replies.push([409, { error: '目录不为空。' }]);
  assert.deepEqual(await workstation.call('deleteWorkspaceFolder', { key, path: '/home/example/full' }),
    { ok: false, error: '目录不为空。', denied: true });
  assert.deepEqual(requests.at(-1), { method: 'POST', url: '/api/workspaces/folder/delete', origin, key: requests.at(-1)!.key,
    body: { path: '/home/example/full' } });
  replies.push([200, { deleted: true, path: '/home/example/empty' }]);
  assert.deepEqual(await workstation.call('deleteWorkspaceFolder', { key, path: '/home/example/empty' }),
    { ok: true, value: { deleted: true, path: '/home/example/empty' } });
  replies.push([200, { deleted: false, path: '/home/example/empty' }]);
  const invalidDelete = await workstation.call('deleteWorkspaceFolder', { key, path: '/home/example/empty' });
  assert.ok(!invalidDelete.ok && invalidDelete.error.includes('无效的工作空间数据'));
  replies.push([200, { state: 'ok', path: 'relative' }]);
  const invalidRename = await workstation.call('renameWorkspaceFolder', { key, path: '/home/example/new', name: 'renamed' });
  assert.ok(!invalidRename.ok && invalidRename.error.includes('无效的工作空间数据'));
  for (const path of ['/home/example/../bad', 'relative']) {
    replies.push([200, { ...browsed, path }]);
    const invalid = await workstation.call('browseWorkspace', { key });
    assert.ok(!invalid.ok && invalid.error.includes('无效的工作空间数据'), path);
  }
  workstation.close();
});
