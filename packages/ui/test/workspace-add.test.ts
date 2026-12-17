import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  WORKSPACE_ADD_COPY, breadcrumbs, canCreateInside, canFixFolder, canModifyFolder, editSubmitLabel, editTitle, fixLabel,
  folderBaseName, folderDeleteFailed, folderDeleteStarted, folderDeleteSucceeded, folderEditFailed, folderEditStarted,
  folderEditSucceeded, folderNameProblem, initialBrowseRequest, openedFolderCreate, openedFolderDelete, openedFolderRename, verdictNote, verdictTag,
} from '../src/workspace/workspace-add-copy.ts';

test('the copy table keeps the owner wording and every protected reason', () => {
  assert.equal(WORKSPACE_ADD_COPY.footerHint, '登记后会在目录里建 scratch/ 和 www/，不改动已有文件，也不绑定项目');
  assert.equal(WORKSPACE_ADD_COPY.verdict.protected.home, '× 不能登记账户的家目录本身。请选它下面的某个项目文件夹，或新建一个。');
  assert.equal(WORKSPACE_ADD_COPY.verdict.protected['mac-home'], '× Mac 上只能选家目录下的文件夹。');
  assert.equal(WORKSPACE_ADD_COPY.errors.pathInvalid, '请输入以 / 开头的完整目录路径，不要加引号或末尾斜杠。');
  assert.equal(WORKSPACE_ADD_COPY.verdict['contains-registered']('a、b'), '! 已包含已登记的工作空间 a、b，不能整个登记');
  assert.equal(WORKSPACE_ADD_COPY.verdict['inside-registered']('work'), '× 它位于已登记的工作空间 work 内，不能重复登记或嵌套。请选其他文件夹。');
  assert.equal(WORKSPACE_ADD_COPY.errors.nameInvalid, '名称不能为空，不能含 /、"、\\ 或控制字符，且不超过 64 个字符。');
  assert.equal(WORKSPACE_ADD_COPY.protectedTags['name-invalid'], '名称不支持');
  assert.equal(WORKSPACE_ADD_COPY.verdict.protected['name-invalid'], '× 这个目录名不能登记，名称含不支持的字符或超过 64 个字符。请换一个文件夹。');
  assert.equal(WORKSPACE_ADD_COPY.current, '.'); assert.equal(WORKSPACE_ADD_COPY.parent, '..');
  assert.equal(WORKSPACE_ADD_COPY.rename, '重命名'); assert.equal(WORKSPACE_ADD_COPY.create, '新增');
  assert.equal(WORKSPACE_ADD_COPY.remove, '删除'); assert.equal(WORKSPACE_ADD_COPY.fix, '固定'); assert.equal(WORKSPACE_ADD_COPY.fixed, '已固定');
  assert.equal(WORKSPACE_ADD_COPY.deleteConfirm('/w/a'), '确认删除空目录 /w/a？');
  assert.deepEqual(Object.keys(WORKSPACE_ADD_COPY.protectedTags).sort(),
    ['home', 'host-install', 'host-state', 'library', 'mac-home', 'name-invalid', 'pf-config', 'root', 'system']);
});
test('verdict notes and row actions follow the host verdict', () => {
  const inside = { state: 'inside-registered' as const, workspace: { path: '/a', name: 'a' } };
  const registered = { state: 'registered' as const, workspace: { path: '/a', name: 'a' } };
  assert.equal(verdictNote({ state: 'ok' }), '✓ 可以登记');
  assert.equal(verdictNote({ state: 'protected', reason: 'root' }), WORKSPACE_ADD_COPY.verdict.protected.root);
  assert.equal(verdictNote(registered), '× 这个目录已登记为工作空间。');
  assert.equal(verdictNote(inside), '× 它位于已登记的工作空间 a 内，不能重复登记或嵌套。请选其他文件夹。');
  assert.equal(verdictNote({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }, { path: '/b', name: 'b' }] }),
    '! 已包含已登记的工作空间 a、b，不能整个登记');
  assert.equal(canModifyFolder({ state: 'ok' }), true); assert.equal(canFixFolder({ state: 'ok' }), true);
  assert.equal(canModifyFolder(inside), false); assert.equal(canFixFolder(inside), false); assert.equal(canModifyFolder(registered), false);
  assert.equal(canModifyFolder({ state: 'protected', reason: 'home' }), false);
  assert.equal(canCreateInside({ state: 'ok' }), true); assert.equal(canCreateInside({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }] }), true);
  assert.equal(canCreateInside({ state: 'protected', reason: 'home' }), false); assert.equal(canCreateInside({ state: 'protected', reason: 'root' }), false);
  assert.equal(canCreateInside({ state: 'protected', reason: 'system' }), false); assert.equal(canCreateInside(inside), false);
  assert.equal(canCreateInside({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }] }), true);
  assert.equal(canModifyFolder({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }] }), false);
  assert.equal(fixLabel({ state: 'ok' }), '固定'); assert.equal(fixLabel(registered), '已固定');
  assert.equal(verdictTag({ state: 'ok' }), undefined); assert.equal(verdictTag(registered), '已登记'); assert.equal(verdictTag(inside), '已登记空间内');
  assert.equal(verdictTag({ state: 'protected', reason: 'system' }), '系统目录');
  assert.equal(verdictTag({ state: 'contains-registered', workspaces: [{ path: '/a', name: 'a' }] }), undefined);
});
test('paths, breadcrumbs and initial browse requests keep the picker location', () => {
  assert.deepEqual(initialBrowseRequest(), { hidden: false });
  assert.deepEqual(initialBrowseRequest('/fixture/.hidden'), { path: '/fixture/.hidden', hidden: false });
  assert.deepEqual(initialBrowseRequest('/'), { path: '/', hidden: false });
  assert.equal(folderBaseName('/fixture/alpha'), 'alpha'); assert.equal(folderBaseName('/'), '/');
  assert.deepEqual(breadcrumbs('/fixture/alpha'), [{ name: '/', path: '/' }, { name: 'fixture', path: '/fixture' }, { name: 'alpha', path: '/fixture/alpha' }]);
  assert.deepEqual(breadcrumbs(''), []);
});
test('folder names validate locally and edit/delete states keep their row open on failure', () => {
  assert.equal(folderNameProblem('   ', false), WORKSPACE_ADD_COPY.errors.nameRequired);
  for (const bad of ['.', '..', 'a/b', 'a\nb', 'a"b', 'a\\b', 'x'.repeat(65)]) assert.equal(folderNameProblem(bad, true), WORKSPACE_ADD_COPY.errors.nameInvalid, bad);
  assert.equal(folderNameProblem('x'.repeat(64), true), undefined);
  assert.equal(folderNameProblem('.hidden', false), WORKSPACE_ADD_COPY.errors.nameDot); assert.equal(folderNameProblem('.hidden', true), undefined);
  assert.equal(editTitle('create'), '新文件夹名称'); assert.equal(editTitle('rename'), '重命名文件夹');
  assert.equal(editSubmitLabel('create'), '新建'); assert.equal(editSubmitLabel('rename'), '保存');
  const create = { ...openedFolderCreate('/fixture'), name: 'new-project' };
  assert.deepEqual(create, { mode: 'create', path: '/fixture', name: 'new-project', busy: false });
  assert.deepEqual(folderEditStarted(create), { mode: 'create', path: '/fixture', name: 'new-project', busy: true });
  assert.deepEqual(folderEditFailed({ ...create, busy: true }), { mode: 'create', path: '/fixture', name: 'new-project', busy: false });
  assert.equal(folderEditSucceeded(), undefined);
  assert.deepEqual(openedFolderRename('/fixture/alpha', 'alpha'), { mode: 'rename', path: '/fixture/alpha', name: 'alpha', busy: false });
  const remove = openedFolderDelete('/fixture/alpha');
  assert.deepEqual(folderDeleteStarted(remove), { path: '/fixture/alpha', busy: true });
  assert.deepEqual(folderDeleteFailed({ ...remove, busy: true }), { path: '/fixture/alpha', busy: false });
  assert.equal(folderDeleteSucceeded(), undefined);
});
