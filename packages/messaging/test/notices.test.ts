// carries: packages/messaging/src/notices.ts
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createMailbox, type Message } from '@polyforge/messaging';
import { createNotices } from '@polyforge/messaging/host';

const [A, B] = ['1faf1898-ea66-41bb-8a09-6fa48381bdee', '2faf1898-ea66-41bb-8a09-6fa48381bdee'];
const box = 'user:owner@localhost';
const day = 24 * 60 * 60_000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();

function fixture(t: TestContext, ownerBox?: string) {
  const state = mkdtempSync(join(tmpdir(), 'notices-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  if (ownerBox) cpSync(ownerBox, join(state, 'mailbox', `${encodeURIComponent(box)}.jsonl`));
  const sessions = new Map([[A, { name: '登录页改版' }], [B, { name: '旧部署' }]]);
  const mailbox = createMailbox({ state, bus: { publish() {}, snapshotOf() {} }, projectOf: () => undefined, agent: id => sessions.get(id),
    admitMail: ({ address }) => address === `session:${B}` ? { outcome: 'failed', reason: '这个会话的 Harness 起不来。' } : { outcome: 'accepted' } });
  const notices = createNotices({ mailbox, session: id => sessions.get(id) });
  const put = (row: Partial<Message> & { id: string }) => mailbox.ingest({ from: box, to: box, text: '', at: ago(0), read: false, status: 'delivered', source: 'system', notice: true, ...row });
  return { mailbox, notices, put, sessions };
}

test('a ticket\'s notice names its own AIHub: two of them may hold a project and a ticket of the same names', async t => {
  const { notices, put } = fixture(t);
  for (const hub of ['red', 'blue']) {
    await put({ id: `ready-wait:${hub}:wi_1:x`, hub, project: 'demo', ref: { wi: 'wi_1' }, slug: 'demo#7', reason: '两个名额都占着', at: ago(hub === 'red' ? 1 : 2) });
  }
  await put({ id: 'answer-lost:red:wi_2:x', hub: 'red', project: 'demo', ref: { wi: 'wi_2' }, reason: '你的答复没有送到：「用方案二」', at: ago(3) });
  assert.deepEqual(notices.list(true).map(({ title, reason, place }) => [title, reason, place]), [
    ['demo#7 没跑起来', '两个名额都占着', { profile: 'red', project: 'demo', wi: 'wi_1', slug: 'demo#7' }],
    ['demo#7 没跑起来', '两个名额都占着', { profile: 'blue', project: 'demo', wi: 'wi_1', slug: 'demo#7' }],
    ['wi_2 你的答复没送到', '你的答复没有送到：「用方案二」', { profile: 'red', project: 'demo', wi: 'wi_2' }],
  ]);
});

test('a letter one of this host\'s sessions wrote leads to that session and the letter', async t => {
  const { notices, put } = fixture(t);
  await put({ id: 'unsent:msg_1', from: `session:${A}`, text: '接口联调\n端口改了吗', toName: '接口联调', sent: { at: ago(8), to: 'agent:x@aihub' }, reason: '7 天没有送到，不再送了。', at: ago(1) });
  await put({ id: 'unsent:msg_2', from: `session:gone`, text: '在吗', sent: { at: ago(9), to: 'user:usr_2@aihub' }, reason: '7 天没有送到，不再送了。', at: ago(2) });
  const [first, second] = notices.list(true);
  assert.deepEqual([first!.title, first!.reason, first!.place], ['「登录页改版」信没送到', '写给「接口联调」：7 天没有送到，不再送了。', { session: A, letter: 'msg_1' }]);
  const { at, ...letter } = first!.letter!;
  assert.deepEqual([letter, at.slice(0, 10)], [{ from: '「登录页改版」', to: '「接口联调」', text: '接口联调\n端口改了吗' }, ago(8).slice(0, 10)]);
  assert.deepEqual([second!.title, second!.reason, second!.place, second!.why, second!.letter!.to],
    ['一个会话写的信没送到', '「在吗」：7 天没有送到，不再送了。', undefined, '写信的会话已经不在了，打不开。', 'user:usr_2@aihub']);
  assert.equal(first!.why, undefined);
});

test('a letter from elsewhere that did not get in has no place to go to, and brings its words and the session it was for', async t => {
  const { mailbox, notices } = fixture(t);
  mailbox.accept({ id: 'msg_far', from: 'agent:9faf1898-ea66-41bb-8a09-6fa48381bdee@aihub', to: `session:${B}`, text: '登录接口返回 502', at: ago(0), source: 'agent', aihub: 'red',
    sender: { own: false, owner: '张三', name: '接口联调' } });
  await t.waitFor(() => assert.equal(notices.list(true).length, 1));
  const [{ title, reason, place, letter }] = notices.list(true) as [ReturnType<typeof notices.list>[0]];
  assert.deepEqual([title, reason, place], ['别处的来信没送进「旧部署」', '这个会话的 Harness 起不来。', undefined]);
  assert.deepEqual([letter!.from, letter!.to, letter!.reader, letter!.text], ['张三的「接口联调」', '「旧部署」', B, '登录接口返回 502']);
});

test('for a paired phone a letter keeps who, when and why, and brings none of its words', async t => {
  const { mailbox, notices, put } = fixture(t);
  await put({ id: 'unsent:msg_1', from: `session:${A}`, text: '密码是 1234', sent: { at: ago(8), to: 'user:usr_2@aihub' }, reason: '7 天没有送到，不再送了。', at: ago(1) });
  mailbox.accept({ id: 'msg_far', from: 'agent:9faf1898-ea66-41bb-8a09-6fa48381bdee@aihub', to: `session:${B}`, text: '密码是 5678', at: ago(2), source: 'agent', aihub: 'red' });
  await t.waitFor(() => assert.equal(notices.list(false).length, 2));
  assert.doesNotMatch(JSON.stringify(notices.list(false)), /密码/);
  assert.deepEqual(notices.list(false).map(({ reason, letter }) => [reason, letter?.to]).sort(),
    [['7 天没有送到，不再送了。', 'user:usr_2@aihub'], ['这个会话的 Harness 起不来。', '「旧部署」']]);
});

test('an old mailbox whose notice names a letter that is gone lists that notice with its words', t => {
  const { notices } = fixture(t, join(import.meta.dirname, 'testdata', 'owner-box.jsonl'));
  assert.deepEqual(notices.list(true).filter(({ id }) => id === 'failure:sent-1').map(({ title, reason, letter }) => [title, reason, letter]),
    [['一封信没送到', 'Delivery failed for sent-1: not-running', undefined]]);
});

test('only what is about a ticket leads to the ticket, not a letter for its butler that did not get in', async t => {
  const { notices, put } = fixture(t);
  const about = { hub: 'red', project: 'demo', workItem: 'wi_1' };
  await put({ id: 'failure:gone', ...about, reason: '起不来' });
  await put({ id: 'whatever:1', ...about, text: '磁盘快满了' });
  assert.deepEqual(notices.list(true).map(({ place }) => place), [undefined, undefined]);
});

test('what no kind is known for is listed with its words, and a ticket without its AIHub leads nowhere and says why', async t => {
  const { notices, put } = fixture(t);
  await put({ id: 'whatever:1', text: '磁盘快满了', at: ago(1) });
  await put({ id: 'ready-wait:x:wi_1:x', ref: { wi: 'wi_1' }, reason: '没有名额', at: ago(2) });
  await put({ id: 'event-delivery:evt_1:l1', toName: '代审', reason: 'topic github.review（PR 1）：请先登录', at: ago(3) });
  assert.deepEqual(notices.list(true).map(({ title, reason, place, why }) => [title, reason, place, why]),
    [
      ['系统通知', '磁盘快满了', undefined, undefined],
      ['wi_1 没跑起来', '没有名额', undefined, '这条旧通知没有记下是哪个 AIHub，打不开这张工单。'],
      ['「代审」事件没送到', 'topic github.review（PR 1）：请先登录', undefined, undefined],
    ]);
});

test('a read notice goes seven days after it was written, an unread one stays; only a notice can be marked read here', async t => {
  const { mailbox, notices, put } = fixture(t);
  await put({ id: 'whatever:new', text: '新', at: ago(6) });
  await put({ id: 'whatever:old', text: '旧', at: ago(8) });
  await put({ id: 'whatever:unread', text: '没读', at: ago(30) });
  await notices.read('whatever:new');
  await notices.read('whatever:old');
  assert.deepEqual(notices.list(true).map(({ id, read }) => [id, read]), [['whatever:new', true], ['whatever:unread', false]]);
  const { id } = await mailbox.local({ kind: 'agent', address: `session:${A}` }).send({ to: box, text: '一封普通的信' });
  await assert.rejects(notices.read(id), { code: 'CORE-404' });
  assert.equal((await mailbox.local({ kind: 'user' }).inbox()).find(row => row.id === id)!.read, false);
});

test('an automation failure notice names the automation and leads to its page', async t => {
  const { notices, put } = fixture(t);
  await put({
    id: 'automation-failed:pr-review-watch:1735689600000',
    slug: '检查待审 PR',
    reason: '自动化任务「检查待审 PR」连续失败 3 次：退出码 1',
    text: '自动化任务「检查待审 PR」连续失败 3 次：退出码 1',
    at: ago(0.5),
  });
  await put({
    id: 'automation-failed:queue-watcher:1735689500000',
    reason: '自动化任务「queue-watcher」连续 6 次启动失败，已停用。',
    text: '自动化任务「queue-watcher」连续 6 次启动失败，已停用。',
    at: ago(1),
  });
  assert.deepEqual(notices.list(true).map(({ title, reason, place }) => [title, reason, place]), [
    ['自动化「检查待审 PR」运行失败', '自动化任务「检查待审 PR」连续失败 3 次：退出码 1', { automation: 'pr-review-watch' }],
    ['自动化「queue-watcher」运行失败', '自动化任务「queue-watcher」连续 6 次启动失败，已停用。', { automation: 'queue-watcher' }],
  ]);
});
