// carries: apps/client/src/renderer/pending-send.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message } from '../src/shared/contract.ts';
import { echoedIn, fromQueued, pendingStatus, restoreDraft } from '../src/renderer/pending-send.ts';
import type { PendingDraft, PendingSend } from '../src/renderer/pending-send.ts';

const user = (text: string, entryId?: string): Message => ({ role: 'user', text, ...(entryId && { entryId }) });
const reply = (text: string, entryId?: string): Message => ({ role: 'assistant', text, ...(entryId && { entryId }) });
const image = { type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA' };

const pending = (extra: Partial<PendingSend> = {}): PendingSend => ({
  requestId: 'r1', text: '看一下', images: [], phase: 'sending', before: ['u1', 'a1'],
  restore: { draft: '看一下', attachments: [], references: [] }, ...extra,
});

test('a sent message is echoed by a user row the conversation did not hold when it went', { timeout: 5_000 }, () => {
  assert.equal(echoedIn({ messages: [user('旧', 'u1'), reply('答', 'a1')] }, ['u1', 'a1']), false);
  assert.equal(echoedIn({ messages: [user('旧', 'u1'), reply('答', 'a1'), user('看一下', 'u2')] }, ['u1', 'a1']), true);
  // A reply or a background notice row is no echo; neither is a row without an id.
  assert.equal(echoedIn({ messages: [user('旧', 'u1'), reply('答', 'a1'), reply('新回答', 'a2')] }, ['u1', 'a1']), false);
  assert.equal(echoedIn({ messages: [user('旧', 'u1'), user('看一下')] }, ['u1']), false);
  // 从此处编辑: the rows after the edited message are gone; the new prompt's row is still one it did not hold.
  assert.equal(echoedIn({ messages: [user('改过的', 'u9')] }, ['u1', 'a1']), true);
});

test('a user message shown live before the history held it is not taken for the echo', { timeout: 5_000 }, () => {
  // The earlier turn's prompt reached the view live; the read that brings its row comes after the next message went.
  const history = { messages: [user('旧', 'u1'), reply('答', 'a1'), user('上一条', 'u2'), reply('上一答', 'a2')] };
  assert.equal(echoedIn(history, ['u1', 'a1'], 1), false);
  assert.equal(echoedIn({ messages: [...history.messages, user('看一下', 'u3')] }, ['u1', 'a1'], 1), true);
});

test('the state line names each phase; a taken message shows none', { timeout: 5_000 }, () => {
  assert.deepEqual(pendingStatus({ phase: 'sending' }), { text: '正在发送…', alert: false });
  assert.equal(pendingStatus({ phase: 'sent' }), undefined);
  assert.deepEqual(pendingStatus({ phase: 'waiting' }), { text: '网络已断开，恢复后自动发送。', alert: false });
  assert.deepEqual(pendingStatus({ phase: 'waiting', unknown: true }), { text: '网络中断，发送结果未知；恢复后自动重发，不会重复。', alert: false });
  assert.equal(pendingStatus({ phase: 'unknown' })?.alert, true);
  assert.deepEqual(pendingStatus({ phase: 'failed', error: '运行时正忙。' }), { text: '未送达：运行时正忙。', alert: true });
  assert.equal(pendingStatus({ phase: 'failed' })?.text, '未送达：主机没有收下这条消息。');
  assert.deepEqual(pendingStatus({ phase: 'queued' }), { text: '这一轮结束后自动发送。', alert: false });
});

test('a queued message comes back after a reload as it went, its pictures as attachments', { timeout: 5_000 }, () => {
  const back = fromQueued({ session: 's', requestId: 'q1', text: '断网时写的', images: [image], queuedAt: 1, editOf: 'u1', unknown: true }, ['u1']);
  assert.equal(back.phase, 'waiting');
  assert.equal(back.unknown, true);
  assert.equal(back.editOf, 'u1');
  assert.deepEqual(back.before, ['u1']);
  assert.equal(back.restore.draft, '断网时写的');
  assert.equal(back.restore.editing, 'u1');
  assert.deepEqual(back.restore.attachments, [{ kind: 'image', image, name: '图片 1', size: 3 }]);
});

test('a message queued for a turn\'s end comes back after a reload still waiting for it; a lost answer of it as unknown', { timeout: 5_000 }, () => {
  assert.equal(fromQueued({ session: 's', requestId: 'q1', text: '插话', images: [], queuedAt: 1, afterTurn: true }).phase, 'queued');
  const lost = fromQueued({ session: 's', requestId: 'q1', text: '插话', images: [], queuedAt: 1, afterTurn: true, unknown: true });
  assert.equal(lost.phase, 'waiting');
  assert.equal(lost.unknown, true);
});

test('改后重发 puts the message back before what was written since, its staged edit and reference with it', { timeout: 5_000 }, () => {
  const reference = { id: 'm1', title: '记忆', text: '正文' };
  const file = { kind: 'file' as const, path: 'a.txt', name: 'a.txt', size: 1 };
  const sent = pending({ restore: { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' } });
  assert.deepEqual(restoreDraft({ draft: '', attachments: [], references: [] }, sent),
    { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' });
  const written = restoreDraft({ draft: '第二条', attachments: [], references: [{ id: 'm2', title: '另一条', text: '' }] }, sent);
  assert.equal(written.draft, '看一下\n\n第二条');
  // One reference per session: the one attached since stays.
  assert.deepEqual(written.references.map(item => item.id), ['m2']);
});

test('a queued message shown before the first history read takes no row for its echo', { timeout: 5_000 }, () => {
  // After a reload the history is not read yet: it cannot tell a new row from an old one.
  assert.equal(echoedIn({ messages: [user('断网时写的', 'u1')] }, undefined), false);
  assert.equal(fromQueued({ session: 's', requestId: 'q1', text: '断网时写的', images: [], queuedAt: 1 }).before, undefined);
});

test('改后重发 of a message whose outcome is unknown leaves out its edit, which may have gone', { timeout: 5_000 }, () => {
  const restore = { draft: '改过的', attachments: [], references: [], editing: 'u1' };
  const empty: PendingDraft = { draft: '', attachments: [], references: [] };
  assert.equal(restoreDraft(empty, pending({ phase: 'unknown', restore })).editing, undefined);
  assert.equal(restoreDraft(empty, pending({ phase: 'failed', unknown: true, restore })).editing, undefined);
  assert.equal(restoreDraft(empty, pending({ phase: 'failed', restore })).editing, 'u1');
});
