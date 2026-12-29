// carries: packages/ui/src/session/pane-picker.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '@polyforge/contract';
import { draftWith, pickerGroups, pickerRows, projectWorkspaces, readableTitle } from '@polyforge/ui/session/model';

test('a first message reads as its first sentence without Markdown, links or paths', { timeout: 5_000 }, () => {
  assert.equal(readableTitle('请帮我把 /home/me/project/src/renderer/App.tsx 里的**空状态**改一下。然后跑测试'),
    '请帮我把 App.tsx 里的空状态改一下。');
  assert.equal(readableTitle('## 修复 `pf watch` 的输出\n\n- 第一步：读 ./docs/reference/commands.md'), '修复 pf watch 的输出');
  assert.equal(readableTitle('Read [the guide](https://example.com/a/b) and fix it. Then ship'), 'Read the guide and fix it.');
  assert.equal(readableTitle('看下 https://github.com/org/repo/pull/12 的评论'), '看下 github.com 的评论');
  assert.equal(readableTitle('```ts\nconst a = 1;\n```\n解释这段代码'), 'const a = 1;');
  assert.equal(readableTitle('> 引用的话\n下一行'), '引用的话');
  assert.equal(readableTitle('_斜体_ 与 *强调* 都去掉'), '斜体 与 强调 都去掉');
});

test('an owner\'s name stays as it is; a one-word sentence keeps its line', { timeout: 5_000 }, () => {
  for (const name of ['Pi 历史', '发布 v0.3.0 前的检查', 'fix the 2.5 release', 'snake_case_name 改名', 'a/b 对比']) {
    assert.equal(readableTitle(name), name);
  }
  assert.equal(readableTitle('好。那就这样做吧'), '好。那就这样做吧');
  assert.equal(readableTitle('   '), '');
});

const row = (id: string, title: string, extra: Partial<Session> = {}): Session => ({
  id, title, cwd: '/workspace/work', harness: 'pi', archived: false, workspace: '/workspace/work', general: false, ...extra,
});

test('the latest used come first, an unlisted new one first of all, a deleted workspace\'s history after the rest', { timeout: 5_000 }, () => {
  const rows = [row('old', '旧的', { lastMessageAt: 10 }), row('gone', '已删除的', { lastMessageAt: 50, workspace: null, deletedWorkspace: 'old-ws' }),
    row('new', '新的', { lastMessageAt: 30 }), row('fresh', '刚建的')];
  const { live, deleted } = pickerRows(rows, '', () => 'work · Pi');
  assert.deepEqual(live.map(item => item.id), ['fresh', 'new', 'old']);
  assert.deepEqual(deleted.map(item => item.id), ['gone']);
});

test('the search matches every word in the title, its readable form, workspace, Harness or directory', { timeout: 5_000 }, () => {
  const rows = [row('a', '修复登录', { lastMessageAt: 2 }), row('b', '看 /x/y/report.md 的结论', { lastMessageAt: 1, harness: 'claude', cwd: '/workspace/docs' })];
  const describe = (item: Session) => `${item.cwd.split('/').at(-1)} · ${item.harness === 'claude' ? 'Claude Code' : 'Pi'}`;
  const ids = (term: string) => pickerRows(rows, term, describe).live.map(item => item.id);
  assert.deepEqual(ids('登录'), ['a']);
  assert.deepEqual(ids('CLAUDE report'), ['b']);
  assert.deepEqual(ids('docs'), ['b']);
  assert.deepEqual(ids('  '), ['a', 'b']);
  assert.deepEqual(ids('登录 claude'), []);
});

test('the sessions stand by workspace, the one used last first, those of no workspace last', { timeout: 5_000 }, () => {
  const rows = [row('a-old', '甲旧', { lastMessageAt: 10, workspace: '/a' }), row('b', '乙', { lastMessageAt: 20, workspace: '/b' }),
    row('a-new', '甲新', { lastMessageAt: 30, workspace: '/a' }), row('talk', '闲聊', { lastMessageAt: 40, workspace: null, general: true })];
  const place = (item: Session) => ({ key: item.workspace ?? '', name: item.workspace ? '同名' : '对话', note: '' });
  assert.deepEqual(pickerGroups(pickerRows(rows, '', () => '').live, place).map(group => [group.key, group.name, group.rows.map(item => item.id)]),
    [['/a', '同名', ['a-new', 'a-old']], ['/b', '同名', ['b']], ['', '对话', ['talk']]]);
});

test('a workspace of several projects counts for each of them, one out of use for none', { timeout: 5_000 }, () => {
  const bound = (path: string, projects: string[], disabled = false) =>
    ({ id: `workspace-${path}`, path, name: path, bindings: [{ profile: 'default', projects }], ...(disabled && { disabled }) });
  const all = [bound('/a', ['x', 'y']), bound('/b', ['y']), bound('/c', ['x'], true)];
  const paths = (profile: string, project: string) => projectWorkspaces(all, { profile, project }).map(item => item.path);
  assert.deepEqual(paths('default', 'x'), ['/a']);
  assert.deepEqual(paths('default', 'y'), ['/a', '/b']);
  assert.deepEqual(paths('other', 'x'), []);
});

test('text goes a blank line after a draft, and not again when the draft ends with it', { timeout: 5_000 }, () => {
  assert.equal(draftWith('', '开聊'), '开聊');
  assert.equal(draftWith('先记下', '开聊'), '先记下\n\n开聊');
  assert.equal(draftWith('先记下\n', '开聊'), '先记下\n\n开聊');
  assert.equal(draftWith('先记下\n\n开聊\n', '开聊'), '先记下\n\n开聊\n');
  assert.equal(draftWith('开聊，再说', '开聊'), '开聊，再说\n\n开聊');
});
