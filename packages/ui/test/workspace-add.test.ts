import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkspaceBrowse, WorkspaceFolder } from '@polyforge/contract';
import {
  WORKSPACE_ADD_COPY, canAdd, createdFolderSelection, currentSelection, entrySelection, folderCreateFailed,
  folderCreateStarted, folderCreateSucceeded, folderNameProblem, initialBrowseRequest, keepSelection, openedFolderCreate,
  selectionFromBrowse, verdictNote, verdictTone,
} from '../src/workspace/workspace-add-copy.ts';
const browse: WorkspaceBrowse = {
  state: 'protected', reason: 'home', path: '/fixture', home: '/fixture', parent: '/', hidden: false, truncated: false,
  entries: [
    { state: 'ok', name: 'alpha', path: '/fixture/alpha', enterable: true },
    { state: 'protected', reason: 'system', name: 'proc', path: '/fixture/proc', enterable: true },
    { state: 'protected', reason: 'host-install', name: 'inner', path: '/fixture/proc/inner', enterable: false },
    { state: 'registered', workspace: { path: '/fixture/work', name: 'work' }, name: 'work', path: '/fixture/work', enterable: true },
    { state: 'inside-registered', workspace: { path: '/fixture/work', name: 'work' }, name: 'inside', path: '/fixture/work/inside', enterable: true },
    { state: 'contains-registered', workspaces: [{ path: '/fixture/a', name: 'a' }, { path: '/fixture/b', name: 'b' }], name: 'group', path: '/fixture/group', enterable: true },
  ],
};
test('the copy table keeps the owner wording and every protected reason', () => {
  assert.equal(WORKSPACE_ADD_COPY.footerHint, '登记后会在目录里建 scratch/ 和 www/，不改动已有文件，也不绑定项目'); assert.equal(WORKSPACE_ADD_COPY.verdict.protected.home, '× 不能登记账户的家目录本身。请选它下面的某个项目文件夹，或新建一个。');
  assert.equal(WORKSPACE_ADD_COPY.verdict.protected['mac-home'], '× Mac 上只能选家目录下的文件夹。'); assert.equal(WORKSPACE_ADD_COPY.errors.pathInvalid, '请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。');
  assert.equal(WORKSPACE_ADD_COPY.verdict['contains-registered']('a、b'), '! 已包含已登记的工作空间 a、b，不能整个登记');
  assert.equal(WORKSPACE_ADD_COPY.verdict['inside-registered']('work'), '× 它位于已登记的工作空间 work 内，不能重复登记或嵌套。请选其他文件夹。');
  assert.equal(WORKSPACE_ADD_COPY.errors.nameInvalid, '名称不能为空，不能含 /、"、\\ 或控制字符，且不超过 64 个字符。');
  assert.equal(WORKSPACE_ADD_COPY.protectedTags['name-invalid'], '名称不支持');
  assert.equal(WORKSPACE_ADD_COPY.verdict.protected['name-invalid'], '× 这个目录名不能登记，名称含不支持的字符或超过 64 个字符。请换一个文件夹。');
  assert.deepEqual(Object.keys(WORKSPACE_ADD_COPY.protectedTags).sort(),
    ['home', 'host-install', 'host-state', 'library', 'mac-home', 'name-invalid', 'pf-config', 'root', 'system']);
});
test('verdict notes, tones and button readiness follow the host verdict', () => {
  assert.equal(verdictNote({ state: 'ok' }), '✓ 可以登记'); assert.equal(verdictNote({ state: 'protected', reason: 'root' }), WORKSPACE_ADD_COPY.verdict.protected.root); assert.equal(verdictNote({ state: 'registered', workspace: { path: '/a', name: 'a' } }), '× 这个目录已登记为工作空间。');
  const inside = { state: 'inside-registered' as const, workspace: { path: '/a', name: 'a' } };
  assert.equal(verdictNote(inside), '× 它位于已登记的工作空间 a 内，不能重复登记或嵌套。请选其他文件夹。');
  assert.equal(verdictNote({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }] }), '! 已包含已登记的工作空间 a、b，不能整个登记');
  assert.equal(verdictTone({ state: 'ok' }), 'ok'); assert.equal(verdictTone({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }] }), 'warn');
  assert.equal(verdictTone({ state: 'protected', reason: 'system' }), 'bad');
  assert.equal(canAdd({ state: 'ok' }), true); assert.equal(canAdd(inside), false); assert.equal(canAdd(undefined), false);
});
test('browse selections follow initialPath, preserved entries and a newly created folder', () => {
  assert.deepEqual(initialBrowseRequest(), { hidden: false }); assert.deepEqual(initialBrowseRequest('/fixture/.hidden'), { path: '/fixture', hidden: true, selectName: '.hidden' });
  assert.deepEqual(selectionFromBrowse(browse, { name: 'work' }).verdict, { state: 'registered', workspace: { path: '/fixture/work', name: 'work' } }); assert.deepEqual(selectionFromBrowse(browse, { name: 'missing' }), currentSelection(browse));
  assert.deepEqual(keepSelection(browse, entrySelection(browse.entries[0])), entrySelection(browse.entries[0]));
  assert.deepEqual(keepSelection({ ...browse, entries: browse.entries.filter(entry => entry.name !== 'alpha') }, entrySelection(browse.entries[0])), currentSelection(browse));
  const folder: WorkspaceFolder = { path: '/fixture/group/new', state: 'contains-registered', workspaces: [{ path: '/fixture/a', name: 'a' }] };
  assert.deepEqual(createdFolderSelection(undefined, folder), { path: '/fixture/group/new', name: 'new', verdict: { state: 'contains-registered', workspaces: [{ path: '/fixture/a', name: 'a' }] } });
});
test('folder names validate locally and failed creation keeps the row open and its input', () => {
  assert.equal(folderNameProblem('   ', false), WORKSPACE_ADD_COPY.errors.nameRequired);
  for (const bad of ['.', '..', 'a/b', 'a\nb', 'a"b', 'a\\b', 'x'.repeat(65)]) assert.equal(folderNameProblem(bad, true), WORKSPACE_ADD_COPY.errors.nameInvalid, bad);
  assert.equal(folderNameProblem('x'.repeat(64), true), undefined);
  assert.equal(folderNameProblem('.hidden', false), WORKSPACE_ADD_COPY.errors.nameDot); assert.equal(folderNameProblem('.hidden', true), undefined);
  const opened = { ...openedFolderCreate, name: 'new-project' };
  assert.deepEqual(folderCreateStarted(opened), { open: true, name: 'new-project', busy: true });
  assert.deepEqual(folderCreateFailed({ ...opened, busy: true }), { open: true, name: 'new-project', busy: false }); assert.deepEqual(folderCreateSucceeded(), { open: false, name: '', busy: false });
});
