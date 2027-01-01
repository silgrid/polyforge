// carries: packages/session/src/permissions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowAll, presetIds, presets } from '../src/access/index.ts';
import type { Access } from '../src/access/index.ts';
import { permissionChoice, permissionPresets, permissionRefusal, postedAccess, storedAccess } from '../src/permissions.ts';

test('a stored point reads as itself; one this version cannot read — a removed key or value, a newer one — as 按需确认', () => {
  assert.equal(storedAccess(undefined), undefined);
  for (const id of presetIds) assert.deepEqual(storedAccess(JSON.parse(JSON.stringify(presets[id]))), presets[id], id);
  assert.deepEqual(storedAccess({ files: 'read-only', deny: ['push'] }), { ...allowAll, files: 'read-only', deny: ['push'] });
  for (const value of [
    { autonomy: 'full', files: 'workspace', network: 'off', confirm: [], deny: [], enforce: 'hard' },
    { autonomy: 'full', files: 'read-only', network: 'off', confirm: [], deny: [], enforce: 'hard' },
    { ...presets.guard, enforce: 'soft' },
    { ...presets.guard, autonomy: 'auto' },
    { ...presets.guard, deny: ['delete'] },
    null, 'ask', [],
  ]) assert.deepEqual(storedAccess(value), presets.ask, JSON.stringify(value));
});

test('the host words each preset for its harness: name, strength tag (none on 全部放行), what it lets the session do', () => {
  const words = (harness: 'pi' | 'claude') => presetIds.map(id => {
    const { label, tag, description } = permissionChoice(harness, presets[id]);
    return [id, label, tag, description];
  });
  assert.deepEqual(words('claude'), [
    ['allow-all', '全部放行', undefined, '直接改文件、运行命令和联网。'],
    ['ask', '按需确认', '软约束', '改文件、运行命令或联网前先问你（按 Claude 原生规则）。'],
    ['guard', '防误操作', '软约束', '只在项目内改文件，直接运行命令；push、删除类命令先问你；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。'],
    ['look', '只读', '软约束', '不能改文件，可以运行命令；命令也能改文件，这个拦不住。'],
  ]);
  assert.deepEqual(words('pi'), [
    ['allow-all', '全部放行', undefined, '直接改文件、运行命令。'],
    ['ask', '按需确认', '软约束', '改文件、运行命令前先问你。'],
    ['guard', '防误操作', '软约束', '只在项目内改文件，直接运行命令；push、删除类命令先问你；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。'],
    ['look', '只读', '软约束', '不能改文件，可以运行命令；命令也能改文件，这个拦不住。'],
  ]);
  const custom: Access = { ...allowAll, autonomy: 'ask', files: 'workspace', network: 'off' };
  assert.deepEqual(permissionChoice('pi', custom), { id: 'custom', label: '自定义', tag: '软约束',
    description: '只在项目内改文件，改文件、运行命令前先问你；不能用联网工具；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。', access: custom });
  assert.equal(permissionChoice('claude', { ...allowAll, autonomy: 'edits', network: 'off', deny: ['install', 'cmd:make deploy'] }).description,
    '直接改文件，运行命令前先问你；不能用联网工具；装包命令、「make deploy」一律拒绝；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。');
});

test('a point is refused by the host; 全部放行 never; no capability starts 全部放行 only', () => {
  const host = { refusal: (access: Access) => access.files === 'workspace' ? 'Not here.' : undefined };
  assert.equal(permissionRefusal(allowAll, undefined), undefined);
  assert.equal(permissionRefusal(presets.guard, undefined), '运行时未报告可选的权限。');
  assert.equal(permissionRefusal(presets.ask, host), undefined);
  assert.equal(permissionRefusal(presets.guard, host), 'Not here.');
  const table = permissionPresets('claude', host);
  assert.deepEqual(table.map(row => [row.id, row.available, row.reason]), [
    ['allow-all', true, undefined], ['ask', true, undefined], ['guard', false, 'Not here.'], ['look', true, undefined],
  ]);
  assert.deepEqual(table[2].strengths, { autonomy: 'native', files: 'native', network: 'native', confirm: 'native', deny: 'native' });
  assert.deepEqual(permissionPresets('pi', host)[2].strengths,
    { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' });
});

test('a posted point: null is 全部放行, the point is normalized, anything else is 400', () => {
  assert.equal(postedAccess({ access: null }, ['access']), allowAll);
  assert.deepEqual(postedAccess({ access: { confirm: ['destructive', 'push'], files: 'workspace' } }, ['access']), presets.guard);
  assert.deepEqual(postedAccess({ harness: 'pi', access: presets.ask }, ['harness', 'access']), presets.ask);
  for (const body of [{}, { profile: 'confirm' }, { access: 'ask' }, { access: { autonomy: 'auto' } }, { access: { ...presets.ask, enforce: 'soft' } },
    { access: null, extra: 1 }]) {
    assert.throws(() => postedAccess(body, ['access']), { httpStatus: 400 });
  }
});
