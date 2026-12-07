// carries: apps/client/src/renderer/pending-send.ts, apps/client/src/renderer/send-queue.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryFor, draftOf, fromQueued, kindLabel, nextToSend, pendingStatus, queueLine, restoreDraft } from '../src/renderer/pending-send.ts';
import type { QueueContext } from '../src/renderer/pending-send.ts';
import type { QueuedMessage } from '../src/renderer/send-queue.ts';
import type { PendingDraft, PendingSend } from '../src/renderer/pending-send.ts';

const image = { type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA' };

const pending = (extra: Partial<PendingSend> = {}): PendingSend => ({
  requestId: 'r1', text: '看一下', images: [], phase: 'sending',
  restore: { draft: '看一下', attachments: [], references: [] }, ...extra,
});

test('the state line names each phase; a taken message shows none', { timeout: 5_000 }, () => {
  assert.deepEqual(pendingStatus({ phase: 'sending' }), { text: '正在发送…', alert: false });
  assert.equal(pendingStatus({ phase: 'sent' }), undefined);
  assert.equal(pendingStatus({ phase: 'unknown' })?.alert, true);
  assert.deepEqual(pendingStatus({ phase: 'failed', error: '运行时正忙。' }), { text: '未送达：运行时正忙。', alert: true });
  assert.equal(pendingStatus({ phase: 'failed' })?.text, '未送达：主机没有收下这条消息。');
});

test('a queued message going as the next prompt keeps its edit; its pictures come back as attachments', { timeout: 5_000 }, () => {
  const entry: QueuedMessage = { session: 's', requestId: 'q1', text: '断网时写的', images: [image], editOf: 'u1', kind: 'prompt',
    state: 'held', queuedAt: 1, seq: 1 };
  const back = fromQueued(entry);
  assert.deepEqual([back.phase, back.editOf, back.restore.draft, back.restore.editing], ['sending', 'u1', '断网时写的', 'u1']);
  assert.deepEqual(back.restore.attachments, [{ kind: 'image', image, name: '图片 1', size: 3 }]);
  assert.deepEqual(draftOf(entry), back.restore);
});

const idle = { running: false, awaiting: false, followUps: true };
const running = { running: true, awaiting: false, followUps: true };

test('a queued message goes as the session takes it now: a prompt when idle, a steer or Pi follow-up into a running turn', { timeout: 5_000 }, () => {
  assert.equal(deliveryFor({ kind: 'steer' }, idle), 'prompt');
  assert.equal(deliveryFor({ kind: 'prompt' }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'steer' }, running), 'steer');
  assert.equal(deliveryFor({ kind: 'followUp' }, running), 'followUp');
  // Claude has no follow-up queue: the page holds it until the turn ends.
  assert.equal(deliveryFor({ kind: 'followUp' }, { ...running, followUps: false }), 'wait');
  assert.equal(deliveryFor({ kind: 'steer', afterTurn: true }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'prompt', editOf: 'u1' }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'steer' }, { ...running, awaiting: true }), 'wait');
  // A lost answer goes again as it went, whatever the session does now.
  assert.equal(deliveryFor({ kind: 'steer', went: 'steer' }, idle), 'steer');
});

const queued = (requestId: string, state: QueuedMessage['state'], extra: Partial<QueuedMessage> = {}): QueuedMessage =>
  ({ session: 's', requestId, text: requestId, images: [], kind: 'steer', state, queuedAt: 1, seq: 1, ...extra });

test('the next message to send is the first not sent, once every one before it reached the host', { timeout: 5_000 }, () => {
  assert.equal(nextToSend([queued('a', 'delivered'), queued('b', 'held'), queued('c', 'held')])?.requestId, 'b');
  assert.equal(nextToSend([queued('a', 'sending'), queued('b', 'held')]), undefined);
  assert.equal(nextToSend([queued('a', 'failed'), queued('b', 'held')]), undefined);
  assert.equal(nextToSend([queued('a', 'unknown'), queued('b', 'held')]), undefined);
  assert.equal(nextToSend([queued('a', 'delivered')]), undefined);
});

test('each row says where its message stands', { timeout: 5_000 }, () => {
  const now: QueueContext = { ...running, offline: false, harness: 'Claude Code' };
  const line = (entries: QueuedMessage[], index: number, context: QueueContext = now) => queueLine(entries, index, context).text;
  assert.equal(line([queued('a', 'delivered')], 0), '引导中 · 等 Claude Code 接收');
  assert.equal(line([queued('a', 'delivered', { kind: 'followUp' })], 0), '后续消息 · 等本轮结束');
  assert.equal(line([queued('a', 'held', { afterTurn: true })], 0), '本轮结束后发送');
  assert.equal(line([queued('a', 'held', { kind: 'followUp' })], 0, { ...now, followUps: false }), '本轮结束后发送');
  assert.equal(line([queued('a', 'held', { afterTurn: true }), queued('b', 'held')], 1), '等前一条发出');
  assert.equal(line([queued('a', 'failed', { error: '拒绝' }), queued('b', 'held')], 0), '未送达：拒绝');
  assert.equal(line([queued('a', 'failed'), queued('b', 'held')], 1), '等前一条处理');
  assert.equal(line([queued('a', 'held')], 0, { ...now, blocked: 'needs-user' }), '等前一条处理');
  assert.equal(line([queued('a', 'held')], 0, { ...now, offline: true }), '离线 · 恢复后发送');
  assert.equal(line([queued('a', 'held', { went: 'steer' })], 0, { ...now, offline: true }), '网络中断，发送结果未知；恢复后自动重发，不会重复。');
  assert.equal(queueLine([queued('a', 'unknown')], 0, now).alert, true);
  assert.equal(kindLabel('followUp'), '后续消息');
});

test('改后重发 puts the message back before what was written since, its staged edit and reference with it', { timeout: 5_000 }, () => {
  const reference = { id: 'm1', title: '记忆', text: '正文' };
  const file = { kind: 'file' as const, path: 'a.txt', name: 'a.txt', size: 1 };
  const sent = pending({ restore: { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' } });
  assert.deepEqual(restoreDraft({ draft: '', attachments: [], references: [] }, sent.restore),
    { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' });
  const written = restoreDraft({ draft: '第二条', attachments: [], references: [{ id: 'm2', title: '另一条', text: '' }] }, sent.restore);
  assert.equal(written.draft, '看一下\n\n第二条');
  // One reference per session: the one attached since stays.
  assert.deepEqual(written.references.map(item => item.id), ['m2']);
});

test('改后重发 of a message whose outcome is unknown leaves out its edit, which may have gone', { timeout: 5_000 }, () => {
  const restore = { draft: '改过的', attachments: [], references: [], editing: 'u1' };
  const empty: PendingDraft = { draft: '', attachments: [], references: [] };
  assert.equal(restoreDraft(empty, restore, true).editing, undefined);
  assert.equal(restoreDraft(empty, restore).editing, 'u1');
});
