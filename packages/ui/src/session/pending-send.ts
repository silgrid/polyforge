import type { ImageAttachment } from '@polyforge/contract';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage, SendKind } from './send-queue.ts';
import { addMention } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import type { MemoryReference } from './useSessionPane.tsx';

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

/** What the composer held when it went, for 改后重发 and the queue's 编辑 and 撤销. */
export type PendingDraft = { draft: string; attachments: ComposerAttachment[]; references: MemoryReference[]; mentions?: SessionMention[]; editing?: string };

export type PendingSend = {
  requestId: string;
  /** The prompt as sent: the draft, its files' `@path` lines, how to reach the sessions it names, and its memory blocks. */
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
export type SessionNow = { running: boolean; awaiting: boolean };

/**
 * How the queue's message goes now: as the next prompt while the session is idle, into the running turn as a steer, or
 * not yet (`wait`). A message sent to the idle session stays one: it waits for the turn's end, as do one refused into
 * the running turn, a staged edit and an 排队 — Pi's as Claude's: the page holds it, so 撤销 and 编辑 take it back
 * without racing the runtime for it (Pi can only clear its whole queue, and may have taken a message out already). A
 * resend of a lost answer goes as it went.
 */
export function deliveryFor(entry: Pick<QueuedMessage, 'kind' | 'afterTurn' | 'editOf' | 'went'>, now: SessionNow): SendKind | 'wait' {
  if (entry.went) return entry.went;
  if (now.awaiting) return 'wait';
  if (!now.running) return 'prompt';
  if (entry.kind !== 'steer' || entry.afterTurn || entry.editOf !== undefined) return 'wait';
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
};

/** A queued message's kind as its row shows it. */
export const kindLabel = (kind: SendKind) => kind === 'steer' ? '引导' : kind === 'followUp' ? '排队' : '消息';

/**
 * The state line of the queue's row `index`; none (empty) where the message stands as it should: a steer the turn took,
 * one waiting for the turn's end. `alert`: it needs the user.
 */
export function queueLine(entries: readonly QueuedMessage[], index: number, now: QueueContext): { text: string; alert: boolean } {
  const entry = entries[index];
  switch (entry.state) {
    case 'sending': return { text: '正在发送…', alert: false };
    case 'delivered': return { text: '', alert: false };
    case 'failed': return { text: `未送达：${entry.error || '主机没有收下这条消息。'}`, alert: true };
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
  }
  if (now.offline) return { text: entry.went ? '网络中断，发送结果未知；恢复后自动重发，不会重复。' : '离线 · 恢复后发送', alert: false };
  const before = entries.slice(0, index).filter(item => item.state !== 'delivered');
  if (now.blocked === 'needs-user' || before.some(item => item.state === 'failed' || item.state === 'unknown')) {
    return { text: '等前一条处理', alert: false };
  }
  if (now.blocked === 'sending' || before.length) return { text: '等前一条发出', alert: false };
  return { text: deliveryFor(entry, now) === 'wait' ? '' : '即将发送', alert: false };
}

/**
 * The queued message 撤销 or 编辑 takes back, as the queue holds it at the press — not as its row rendered it, which a
 * send that started since has not redrawn yet: none once it is on its way or with the host.
 */
export function takeBack(entries: readonly QueuedMessage[], requestId: string): QueuedMessage | undefined {
  const entry = entries.find(item => item.requestId === requestId);
  return entry && entry.state !== 'sending' && entry.state !== 'delivered' ? entry : undefined;
}

/**
 * 改后重发 and the queue's 编辑: the message goes back into the composer. A draft written since goes after it, its attachments
 * after the message's; the sessions both name are kept; its memory reference comes back unless the composer holds one again (one per session), and its
 * staged edit comes back with it — unless its outcome is unknown (`unsure`): that edit may have moved the session already.
 */
export function restoreDraft<T extends PendingDraft>(
  current: T, restore: PendingDraft, unsure = false): T {
  const { draft, attachments, references, mentions, editing } = restore;
  return {
    ...current,
    draft: current.draft.trim() ? `${draft.trimEnd()}\n\n${current.draft}` : draft,
    attachments: [...attachments, ...current.attachments],
    references: current.references.length ? current.references : references,
    ...(mentions?.length && { mentions: (current.mentions ?? []).reduce(addMention, mentions) }),
    editing: (unsure ? undefined : editing) ?? current.editing,
  };
}
