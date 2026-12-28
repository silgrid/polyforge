// carries: packages/ui/src/session/quoted-message.ts, packages/messaging/src/drafts.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createDrafts } from '@polyforge/messaging/host';
import { ownWords, readQuoted, splitLetter } from '@polyforge/ui/session/model';

/** What the host sends the session for these chat messages. */
async function question(t: TestContext, asked: Record<string, unknown> = {}): Promise<string> {
  const state = mkdtempSync(join(tmpdir(), 'quoted-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  let read: (() => Promise<{ text: string }>) | undefined;
  createDrafts({ state, log() {}, session: () => '发布说明', changed() {},
    image: async () => ({ mime: 'image/png', data: Buffer.from('x') }),
    ask(_session, input) {
      read = input.question;
      return { ended: Promise.withResolvers<void>().promise, stop: async () => {} };
    } }).start({ profile: 'hub', conversation: 'conv_a', group: false, name: '张三',
    messages: [{ id: 'msg_1', from: '张三', text: '周五能发吗？\n\n> 上次说的' }, { id: 'msg_2', from: '我', text: '我看看' }], session: 'S', ...asked });
  return (await read!()).text;
}

test('a chat\'s messages read back without the arrows, the wish as the owner\'s own words', async t => {
  const text = await question(t, { note: '委婉一点\n\n想怎么处理：分两段' });
  assert.deepEqual(readQuoted(text), { title: '聊天消息 · 张三', body: '张三：\n周五能发吗？\n\n> 上次说的\n\n我：\n我看看', own: '委婉一点\n\n想怎么处理：分两段' });
  assert.equal(ownWords(text), '委婉一点\n\n想怎么处理：分两段');
  // Editing it takes the whole text: it ends with what the session is asked to do.
  assert.deepEqual(splitLetter(text), { draft: text });
});

test('a group\'s messages without a wish show the card alone, cut off or whole', async t => {
  const text = await question(t, { group: true, name: '首期（评审）组' });
  assert.equal(readQuoted(text)!.title, '聊天消息 · 首期（评审）组');
  assert.equal(readQuoted(text)!.own, '');
  assert.equal(ownWords(text), '聊天消息 · 首期（评审）组');
  // The host lists a turn by the first 300 characters.
  for (let end = 100; end <= 300; end++) assert.equal(ownWords(text.slice(0, end)), '聊天消息 · 首期（评审）组');
});

test('what the host says of the pictures stays in the card', async t => {
  const text = await question(t, { note: '简短', messages: [{ id: 'msg_1', from: '张三', text: '看这里', images: ['img_000000000001'] }] });
  assert.equal(readQuoted(text)!.body, '张三：\n看这里\n\n（这条消息带的图：图 1）\n\n这次附上 1 张图，顺序就是上面的编号。');
  assert.equal(readQuoted(text)!.own, '简短');
});
