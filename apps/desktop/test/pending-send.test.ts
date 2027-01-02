// carries: packages/ui/src/session/pending-send.ts, packages/ui/src/session/send-queue.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryFor, draftOf, fromQueued, kindLabel, nextToSend, pendingStatus, queueLine, restoreDraft, takeBack } from '@polyforge/ui/session/model';
import type { QueueContext } from '@polyforge/ui/session/model';
import type { QueuedMessage } from '@polyforge/ui/session/model';
import type { PendingDraft, PendingSend } from '@polyforge/ui/session/model';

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

const idle = { running: false, awaiting: false };
const running = { running: true, awaiting: false };

test('a queued message goes as the session takes it now: a prompt when idle, a steer into a running turn', { timeout: 5_000 }, () => {
  assert.equal(deliveryFor({ kind: 'steer' }, idle), 'prompt');
  assert.equal(deliveryFor({ kind: 'prompt' }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'steer' }, running), 'steer');
  assert.equal(deliveryFor({ kind: 'followUp' }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'followUp' }, idle), 'prompt');
  assert.equal(deliveryFor({ kind: 'steer', afterTurn: true }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'prompt', editOf: 'u1' }, running), 'wait');
  assert.equal(deliveryFor({ kind: 'steer' }, { ...running, awaiting: true }), 'wait');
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
  const now: QueueContext = { ...running, offline: false };
  const line = (entries: QueuedMessage[], index: number, context: QueueContext = now) => queueLine(entries, index, context).text;
  assert.equal(line([queued('a', 'delivered')], 0), '');
  assert.equal(line([queued('a', 'held', { afterTurn: true })], 0), '');
  assert.equal(line([queued('a', 'held', { kind: 'followUp' })], 0), '');
  assert.equal(line([queued('a', 'held', { afterTurn: true }), queued('b', 'held')], 1), '等前一条发出');
  assert.equal(line([queued('a', 'failed', { error: '拒绝' }), queued('b', 'held')], 0), '未送达：拒绝');
  assert.equal(line([queued('a', 'failed'), queued('b', 'held')], 1), '等前一条处理');
  assert.equal(line([queued('a', 'held')], 0, { ...now, blocked: 'needs-user' }), '等前一条处理');
  assert.equal(line([queued('a', 'held')], 0, { ...now, offline: true }), '离线 · 恢复后发送');
  assert.equal(line([queued('a', 'held', { went: 'steer' })], 0, { ...now, offline: true }), '网络中断，发送结果未知；恢复后自动重发，不会重复。');
  assert.deepEqual(queueLine([queued('a', 'unknown')], 0, now), { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true });
  assert.equal(line([queued('a', 'unknown', { error: '没收到结果' })], 0), '没收到结果。');
  assert.equal(kindLabel('followUp'), '排队');
});

test('撤销 and 编辑 take back the message as the queue holds it at the press, not as its row was drawn', { timeout: 5_000 }, () => {
  const held = queued('a', 'held');
  assert.equal(takeBack([held], 'a'), held);
  assert.equal(takeBack([queued('a', 'failed')], 'a')?.state, 'failed');
  assert.equal(takeBack([queued('a', 'unknown')], 'a')?.state, 'unknown');
  assert.equal(takeBack([queued('a', 'sending')], 'a'), undefined);
  assert.equal(takeBack([queued('a', 'delivered')], 'a'), undefined);
  assert.equal(takeBack([], 'a'), undefined);
});

test('改后重发 puts the message back before what was written since, its staged edit and reference with it', { timeout: 5_000 }, () => {
  const reference = { id: 'm1', title: '记忆', text: '正文' };
  const file = { kind: 'file' as const, path: 'a.txt', name: 'a.txt', size: 1 };
  const sent = pending({ restore: { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' } });
  assert.deepEqual(restoreDraft({ draft: '', attachments: [], references: [] }, sent.restore),
    { draft: '看一下', attachments: [file], references: [reference], editing: 'u1' });
  const written = restoreDraft({ draft: '第二条', attachments: [], references: [{ id: 'm2', title: '另一条', text: '' }] }, sent.restore);
  assert.equal(written.draft, '看一下\n\n第二条');
  assert.deepEqual(written.references.map(item => item.id), ['m1', 'm2']);
});

test('改后重发 brings the references the message carried back beside those added since, each once', { timeout: 5_000 }, () => {
  const ref = (id: string) => ({ id, title: id, text: '' });
  const kept = restoreDraft({ draft: '', attachments: [], references: [ref('m1'), ref('m2')] },
    { draft: '看一下', attachments: [], references: [ref('m0'), ref('m1')] });
  assert.deepEqual(kept.references.map(item => item.id), ['m0', 'm1', 'm2']);
  const recovered = (title: string, text: string) => ({ id: '', title, text });
  const merged = restoreDraft({ draft: '', attachments: [], references: [recovered('甲', '正文甲'), recovered('乙', '正文乙')] },
    { draft: '退回的', attachments: [], references: [recovered('乙', '正文乙')] });
  assert.deepEqual(merged.references.map(item => item.title), ['乙', '甲']);
});

test('改后重发 brings the sessions the message named back beside those named since, each once', { timeout: 5_000 }, () => {
  const session = (address: string) => ({ address, name: address, place: '本机' });
  const kept = restoreDraft({ draft: '', attachments: [], references: [], mentions: [session('b'), session('c')] },
    { draft: '@a @b', attachments: [], references: [], mentions: [session('a'), session('b')] });
  assert.deepEqual(kept.mentions?.map(item => item.address), ['a', 'b', 'c']);
});

test('改后重发 of a message whose outcome is unknown leaves out its edit, which may have gone', { timeout: 5_000 }, () => {
  const restore = { draft: '改过的', attachments: [], references: [], editing: 'u1' };
  const empty: PendingDraft = { draft: '', attachments: [], references: [] };
  assert.equal(restoreDraft(empty, restore, true).editing, undefined);
  assert.equal(restoreDraft(empty, restore).editing, 'u1');
});
