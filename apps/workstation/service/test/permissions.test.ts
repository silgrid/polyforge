// carries: apps/workstation/service/permissions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowAll, presetIds, presets } from '@polyforge/harness/access';
import type { Access } from '@polyforge/harness/access';
import { accessFromProfile, harnessUpdateBlock, needsAttestation, permissionChoice, permissionPresets, permissionRefusal, postedAccess, rollbackProfile,
  storedAccess } from '../permissions.ts';
import type { PermissionProfile } from '../permissions.ts';

const harnesses = ['pi', 'claude'] as const;
const profiles = [undefined, 'confirm', 'workspace', 'read-only'] as const;
// dev.30's Pi 按需确认: the isolated workspace, each write asked.
const piConfirm: Access = { ...presets.workspace, autonomy: 'ask' };

test('T1: every dev.30 profile maps to the point it ran, on each harness', () => {
  const expected: Record<'pi' | 'claude', readonly (Access | undefined)[]> = {
    pi: [undefined, piConfirm, presets.workspace, presets['read-only']],
    claude: [undefined, presets.ask, presets.workspace, presets['read-only']],
  };
  for (const harness of harnesses) {
    profiles.forEach((profile, i) => assert.deepEqual(accessFromProfile(harness, profile), expected[harness][i], `${harness} ${profile}`));
  }
});

test('T2: the projection dev.30 reads is the same profile for a dev.30 point and the asking one for any other soft point', () => {
  // Round trip: a migrated value writes back exactly what dev.30 had.
  for (const harness of harnesses) {
    for (const profile of profiles) assert.equal(rollbackProfile(harness, accessFromProfile(harness, profile)), profile, `${harness} ${profile}`);
  }
  const expected: Record<string, Record<'pi' | 'claude', PermissionProfile | undefined>> = {
    'allow-all': { pi: undefined, claude: undefined },
    // dev.30's 按需确认 asks before every edit and command: stricter than any soft point
    ask: { pi: 'confirm', claude: 'confirm' },
    guard: { pi: 'confirm', claude: 'confirm' },
    workspace: { pi: 'workspace', claude: 'workspace' },
    'read-only': { pi: 'read-only', claude: 'read-only' },
  };
  for (const id of presetIds) {
    for (const harness of harnesses) assert.equal(rollbackProfile(harness, presets[id]), expected[id][harness], `${harness} ${id}`);
  }
  const custom = (point: Partial<Access>): Access => ({ ...allowAll, ...point });
  for (const harness of harnesses) {
    assert.equal(rollbackProfile(harness, custom({ network: 'off' })), 'confirm');
    assert.equal(rollbackProfile(harness, custom({ deny: ['push'] })), 'confirm');
    assert.equal(rollbackProfile(harness, custom({ autonomy: 'edits', files: 'read-only' })), 'confirm');
    assert.equal(rollbackProfile(harness, { ...presets.workspace, autonomy: 'edits' }), 'workspace');
    assert.equal(rollbackProfile(harness, { ...presets['read-only'], autonomy: 'ask' }), 'read-only');
    // a hard point no profile carries goes to the strictest
    assert.equal(rollbackProfile(harness, custom({ enforce: 'hard' })), 'read-only');
  }
  assert.equal(rollbackProfile('pi', piConfirm), 'confirm');
  // Claude has no asking isolated profile: its isolated workspace asks before every call anyway.
  assert.equal(rollbackProfile('claude', piConfirm), 'workspace');
});

test('T3: a point stands while its projection does; a profile dev.30 changed, cleared or set during a rollback wins', () => {
  for (const harness of harnesses) {
    // dev.30's data: the profile alone
    for (const profile of profiles) assert.deepEqual(storedAccess(harness, undefined, profile), accessFromProfile(harness, profile));
    // dev.31's data, untouched
    for (const id of presetIds) {
      const point = presets[id];
      assert.deepEqual(storedAccess(harness, point, rollbackProfile(harness, point)), point, `${harness} ${id}`);
    }
    // upgrade → rollback, the owner picks another profile there → upgrade again
    assert.deepEqual(storedAccess(harness, presets.guard, 'read-only'), presets['read-only']);
    assert.deepEqual(storedAccess(harness, presets.workspace, 'confirm'), accessFromProfile(harness, 'confirm'));
    // … or clears it (恢复原生默认权限): 全部放行
    assert.equal(storedAccess(harness, presets.guard, undefined), undefined);
    // a point whose projection is no profile (全部放行 kept by mistake) and a profile set beside it
    assert.deepEqual(storedAccess(harness, allowAll, 'workspace'), presets.workspace);
  }
});

test('a hard point is verified against the installed Harness; a soft one, 按需确认 too, is not', () => {
  assert.equal(needsAttestation(undefined), false);
  assert.equal(needsAttestation(presets.ask), false);
  assert.equal(needsAttestation(presets.guard), false);
  assert.equal(needsAttestation(presets.workspace), true);
  assert.equal(needsAttestation(piConfirm), true);
});

test('a Claude update waits for a saved hard default or an open session with one; an archived session does not hold it', () => {
  const session = (access?: Access, archived?: boolean) => ({ harness: 'claude' as const, access, ...(archived ? { archived } : {}) });
  assert.equal(harnessUpdateBlock('claude', undefined, [session(), session(presets.ask), session(presets.guard)]), undefined);
  assert.match(harnessUpdateBlock('claude', presets.workspace, []) ?? '', /saved default permission profile/);
  assert.match(harnessUpdateBlock('claude', presets.ask, [session(presets['read-only'])]) ?? '', /existing session’s saved permission profile/);
  assert.equal(harnessUpdateBlock('claude', presets.ask, [session(presets.workspace, true), session(presets['read-only'], true)]), undefined);
  // Pi's restricted profiles take any 1.x, so nothing holds a Pi update back.
  assert.equal(harnessUpdateBlock('pi', presets['read-only'], [{ harness: 'pi', access: presets.workspace }]), undefined);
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
    ['workspace', '项目内隔离', '隔离', '只能访问项目文件，每次读写前先问你；不能运行命令或联网。'],
    ['read-only', '只读隔离', '隔离', '只能读取项目文件，每次读取前先问你；不能修改、运行命令或联网。'],
  ]);
  assert.deepEqual(words('pi'), [
    ['allow-all', '全部放行', undefined, '直接改文件、运行命令。'],
    ['ask', '按需确认', '软约束', '改文件、运行命令前先问你。'],
    ['guard', '防误操作', '软约束', '只在项目内改文件，直接运行命令；push、删除类命令先问你；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。'],
    ['workspace', '项目内隔离', '隔离', '只能访问项目文件，可直接修改；不能运行命令或联网。'],
    ['read-only', '只读隔离', '隔离', '只能读取项目文件；不能修改、运行命令或联网。'],
  ]);
  // Any other point is 自定义, described from its values: dev.30's Pi 按需确认, a soft point with rules.
  assert.deepEqual(permissionChoice('pi', piConfirm), { id: 'custom', label: '自定义', tag: '隔离',
    description: '只能访问项目文件，修改前先问你；不能运行命令或联网。', access: piConfirm });
  assert.equal(permissionChoice('claude', { ...allowAll, autonomy: 'edits', network: 'off', deny: ['install', 'cmd:make deploy'] }).description,
    '直接改文件，运行命令前先问你；不能用联网工具；装包命令、「make deploy」一律拒绝；只管文件工具和直接写出的命令，经脚本间接执行的拦不住。');
});

test('a point is refused by the model\'s own rule first, then by the host; 全部放行 never; no capability starts 全部放行 only', () => {
  const host = { refusal: (access: Access) => access.enforce === 'hard' ? 'No isolation here.' : undefined };
  assert.equal(permissionRefusal('claude', allowAll, undefined), undefined);
  assert.equal(permissionRefusal('claude', presets.guard, undefined), '运行时未报告可选的权限。');
  assert.equal(permissionRefusal('claude', presets.guard, host), undefined);
  assert.equal(permissionRefusal('claude', presets.workspace, host), 'No isolation here.');
  assert.equal(permissionRefusal('pi', { ...allowAll, enforce: 'hard' }, host), '隔离须限定写入范围。隔离须断网。');
  const table = permissionPresets('claude', host);
  assert.deepEqual(table.map(row => [row.id, row.available, row.reason]), [
    ['allow-all', true, undefined], ['ask', true, undefined], ['guard', true, undefined],
    ['workspace', false, 'No isolation here.'], ['read-only', false, 'No isolation here.'],
  ]);
  assert.deepEqual(table[4].strengths, { autonomy: 'isolation', files: 'isolation', network: 'isolation', confirm: 'isolation', deny: 'isolation' });
  assert.deepEqual(permissionPresets('pi', host)[2].strengths,
    { autonomy: 'native', files: 'extension', network: 'native', confirm: 'extension', deny: 'native' });
});

test('a posted point: null is 全部放行, the point is normalized, anything else is 400', () => {
  assert.equal(postedAccess({ access: null }, ['access']), allowAll);
  assert.deepEqual(postedAccess({ access: { confirm: ['destructive', 'push'], files: 'workspace' } }, ['access']), presets.guard);
  assert.deepEqual(postedAccess({ harness: 'pi', access: presets.ask }, ['harness', 'access']), presets.ask);
  for (const body of [{}, { profile: 'confirm' }, { access: 'ask' }, { access: { autonomy: 'auto' } }, { access: null, extra: 1 }]) {
    assert.throws(() => postedAccess(body, ['access']), { status: 400 });
  }
});
