// carries: v0.3.0/client/src/shared/workspace-wire.ts, v0.3.0/client/src/shared/pi-web.ts, v0.3.0/client/src/shared/workstation.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Connection } from '../src/shared/contract.ts';
import { PiWeb } from '../src/shared/pi-web.ts';
import { bindingResult, initResult, projectCandidates, validFolderName, workspaceAdded, workspaceFolders, workspaceIndex, workspaceRemoval } from '../src/shared/workspace-wire.ts';
import { Workstation } from '../src/shared/workstation.ts';

const index = {
  root: '/workspace',
  hostRoot: '/home/owner/polyforge/workspace',
  workspaces: [{ path: '/workspace/polyforge', name: 'polyforge', bindings: [{ profile: 'default', projects: ['polyforge', 'sandbox'] }] }],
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
  assert.deepEqual(projectCandidates({ candidates: null, reason: 'unsupported' }), { candidates: null, reason: 'unsupported' });
  assert.deepEqual(workspaceRemoval(200, { removed: true }), { kind: 'removed' });
  assert.deepEqual(workspaceRemoval(409, { error: '仍有映射', profiles: ['default'] }), { kind: 'mapped', error: '仍有映射', profiles: ['default'] });
  assert.deepEqual(workspaceRemoval(409, { error: '无法确认', unreadable: ['locked'] }), { kind: 'unreadable', error: '无法确认', profiles: ['locked'] });
  assert.equal(workspaceRemoval(409, { error: 'busy' }), undefined);
  assert.deepEqual(bindingResult(422, { error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] }),
    { kind: 'invalid', error: '项目不存在', projects: [{ name: 'polyforge', ok: true }, { name: 'nope', ok: false }] });
  // Only pf's refusal carries source: 'pf'; the workstation's own 409 has none.
  assert.deepEqual(bindingResult(409, { error: 'config changed', code: 'CORE-409', source: 'pf' }),
    { kind: 'conflict', error: 'config changed', code: 'CORE-409', source: 'pf' });
  assert.deepEqual(bindingResult(409, { error: '另一个工作空间操作正在进行。' }), { kind: 'conflict', error: '另一个工作空间操作正在进行。' });
  // Clearing a Cell's only workspace names that Cell so the client can open its settings; a malformed name is dropped.
  assert.deepEqual(bindingResult(409, { error: '这是 AIHub alpha 唯一的工作空间', cell: 'alpha' }),
    { kind: 'conflict', error: '这是 AIHub alpha 唯一的工作空间', cell: 'alpha' });
  assert.deepEqual(bindingResult(409, { error: 'x', cell: 'Bad Cell' }), { kind: 'conflict', error: 'x' });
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
    general: false, createdAt: 3, modified: 5 }, { id: 's2', cwd: '/workspace', general: true }], defaultCwd: '/workspace',
    stationIssue: '需要更新 Mac 应用/主机镜像：pf 版本过旧。' }], [200, { available: true }]);
  const connected = await workstation.call('connect', { address: 'https://station.test', auth: 'none', password: '' });
  assert.ok(connected.ok);
  const { key, list } = connected.value as Connection;
  assert.deepEqual(list.sessions.map(row => [row.workspace, row.general, row.modified]),
    [['/workspace/polyforge', false, 5], [null, true, undefined]], 'the filter age is the last activity, not the creation time');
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
  replies.push([409, { error: '仍有映射', profiles: ['default'] }]);
  assert.deepEqual(await workstation.call('removeWorkspace', { key, path: '/workspace/polyforge' }),
    { ok: true, value: { kind: 'mapped', error: '仍有映射', profiles: ['default'] } });
  assert.equal(requests.at(-1)?.url, 'https://station.test/api/workspaces?path=%2Fworkspace%2Fpolyforge');
  assert.equal(requests.at(-1)?.method, 'DELETE');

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
