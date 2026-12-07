import type { ImageAttachment } from '../shared/contract.ts';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage, SendKind } from './send-queue.ts';
import type { MemoryReference } from './SessionView.tsx';

/**
 * A message that goes as the session's next prompt: it stands at the end of the conversation at once, its state under
 * it, until the Harness echoes it — the user message that names its request ID. Everything else the user sends waits in
 * the session's send queue (send-queue.ts) above the composer.
 * - `sending`: on its way; the host has not answered.
 * - `sent`: the host took it; the Harness has not echoed it yet (a runtime that starts cold). No state of its own: the
 *   turn's at-work line under it says the model is waited for (TurnActivity.tsx).
 * - `unknown`: the host's answer could not be read; whether it ran is read back from the history (刷新核对).
 * - `failed`: it did not go (refused, or the runtime ended the turn without taking it in); `error` says why.
 */
export type PendingPhase = 'sending' | 'sent' | 'unknown' | 'failed';

/** What the composer held when it went, for 改后重发, 撤回 and 取消. */
export type PendingDraft = { draft: string; attachments: ComposerAttachment[]; references: MemoryReference[]; editing?: string };

export type PendingSend = {
  requestId: string;
  /** The prompt as sent: the draft, its files' `@path` lines and its memory blocks. */
  text: string;
  images: ImageAttachment[];
  editOf?: string;
  phase: PendingPhase;
  /** `failed` after 刷新核对 found no echo of an unknown outcome while the session was idle: an echo still takes it. */
  checked?: true;
  error?: string;
  restore: PendingDraft;
};

/** The composer a queued message came from, as far as the queue keeps it: its text, and its pictures as attachments. */
export function draftOf(entry: Pick<QueuedMessage, 'text' | 'images' | 'editOf'>): PendingDraft {
  return {
    draft: entry.text,
    attachments: entry.images.map((image, index) => ({ kind: 'image' as const, image, name: `图片 ${index + 1}`,
      size: Math.floor(image.data.length * 3 / 4) })),
    references: [],
    ...(entry.editOf !== undefined && { editing: entry.editOf }),
  };
}

/** A queued message going as the next prompt: at the end of the conversation, `restore` what its composer held. */
export function fromQueued(entry: QueuedMessage, restore = draftOf(entry)): PendingSend {
  return { requestId: entry.requestId, text: entry.text, images: entry.images, phase: 'sending', restore,
    ...(entry.editOf !== undefined && { editOf: entry.editOf }) };
}

/** The state line under the message; none once the host took it. `alert`: it needs the user. */
export function pendingStatus(pending: Pick<PendingSend, 'phase' | 'error'>): { text: string; alert: boolean } | undefined {
  switch (pending.phase) {
    case 'sending': return { text: '正在发送…', alert: false };
    case 'sent': return;
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
    case 'failed': return { text: `未送达：${pending.error || '主机没有收下这条消息。'}`, alert: true };
  }
}

/** What the session can take now, for the queue's next message. */
export type SessionNow = { running: boolean; awaiting: boolean; followUps: boolean };

/**
 * How the queue's message goes now: as the next prompt while the session is idle, into the running turn as a steer (a
 * Pi follow-up as one), or not yet (`wait`). A message sent to the idle session stays one: it waits for the turn's end,
 * as do one refused into the running turn, a staged edit and a follow-up the runtime has no queue for. A resend of a
 * lost answer goes as it went.
 */
export function deliveryFor(entry: Pick<QueuedMessage, 'kind' | 'afterTurn' | 'editOf' | 'went'>, now: SessionNow): SendKind | 'wait' {
  if (entry.went) return entry.went;
  if (now.awaiting) return 'wait';
  if (!now.running) return 'prompt';
  if (entry.kind === 'prompt' || entry.afterTurn || entry.editOf !== undefined) return 'wait';
  if (entry.kind === 'followUp') return now.followUps ? 'followUp' : 'wait';
  return 'steer';
}

/**
 * The queue's next message to send: the first not yet sent, once every one before it reached the host. One that is on
 * its way, failed or whose outcome is unknown holds every later one: they go in the order they were sent.
 */
export function nextToSend(entries: readonly QueuedMessage[]): QueuedMessage | undefined {
  for (const entry of entries) {
    if (entry.state === 'delivered') continue;
    return entry.state === 'held' ? entry : undefined;
  }
}

export type QueueContext = SessionNow & {
  /** The connection is down. */
  offline: boolean;
  /** The message at the end of the conversation is not settled (on its way, failed or unknown). */
  blocked?: 'sending' | 'needs-user';
  harness: string;
};

/** A queued message's kind as its row shows it. */
export const kindLabel = (kind: SendKind) => kind === 'steer' ? '引导' : kind === 'followUp' ? '后续消息' : '消息';

/** The state line of the queue's row `index`. `alert`: it needs the user. */
export function queueLine(entries: readonly QueuedMessage[], index: number, now: QueueContext): { text: string; alert: boolean } {
  const entry = entries[index];
  switch (entry.state) {
    case 'sending': return { text: '正在发送…', alert: false };
    case 'delivered': return { text: entry.kind === 'followUp' ? '后续消息 · 等本轮结束' : `引导中 · 等 ${now.harness} 接收`, alert: false };
    case 'failed': return { text: `未送达：${entry.error || '主机没有收下这条消息。'}`, alert: true };
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
  }
  if (now.offline) return { text: entry.went ? '网络中断，发送结果未知；恢复后自动重发，不会重复。' : '离线 · 恢复后发送', alert: false };
  const before = entries.slice(0, index).filter(item => item.state !== 'delivered');
  if (now.blocked === 'needs-user' || before.some(item => item.state === 'failed' || item.state === 'unknown')) {
    return { text: '等前一条处理', alert: false };
  }
  if (now.blocked === 'sending' || before.length) return { text: '等前一条发出', alert: false };
  return { text: deliveryFor(entry, now) === 'wait' ? '本轮结束后发送' : '即将发送', alert: false };
}

/**
 * 改后重发, 撤回 and 取消发送: the message goes back into the composer. A draft written since goes after it, its attachments
 * after the message's; its memory reference comes back unless the composer holds one again (one per session), and its
 * staged edit comes back with it — unless its outcome is unknown (`unsure`): that edit may have moved the session already.
 */
export function restoreDraft<T extends { draft: string; attachments: ComposerAttachment[]; references: MemoryReference[]; editing?: string }>(
  current: T, restore: PendingDraft, unsure = false): T {
  const { draft, attachments, references, editing } = restore;
  return {
    ...current,
    draft: current.draft.trim() ? `${draft.trimEnd()}\n\n${current.draft}` : draft,
    attachments: [...attachments, ...current.attachments],
    references: current.references.length ? current.references : references,
    editing: (unsure ? undefined : editing) ?? current.editing,
  };
}
