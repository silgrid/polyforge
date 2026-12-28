import type { ImageAttachment } from '@polyforge/contract';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage, SendKind } from './send-queue.ts';
import { addMention } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import { splitLetter } from './quoted-message.ts';
import type { MemoryReference } from './composer-state.ts';

/**
 * A message that goes as the session's next prompt stands at the end of the conversation until the harness echoes it
 * (the user message that names its request ID); everything else waits in the send queue (send-queue.ts).
 * `sent`: the host took it, the harness has not echoed it yet (a runtime that starts cold).
 * `unknown`: the host's answer could not be read; whether it ran is read back from the history.
 * `failed`: it did not go (refused, or the runtime ended the turn without taking it in); `error` says why.
 */
export type PendingPhase = 'sending' | 'sent' | 'unknown' | 'failed';

/** What the composer held when it went, for 改后重发 and the queue's 编辑 and 撤销. */
export type PendingDraft = { draft: string; letter?: string; attachments: ComposerAttachment[]; references: MemoryReference[]; mentions?: SessionMention[]; editing?: string };

export type PendingSend = {
  requestId: string;
  /** As sent: the draft, its files' `@path` lines, how to reach the sessions it names, and its memory blocks. */
  text: string;
  images: ImageAttachment[];
  editOf?: string;
  phase: PendingPhase;
  /** 刷新核对 found no echo of an unknown outcome while the session was idle: an echo still takes it. */
  checked?: true;
  error?: string;
  restore: PendingDraft;
  /** The 待发送 list never shows it (send-queue.ts). */
  direct?: true;
};

/** As far as the queue keeps it. */
export function draftOf(entry: Pick<QueuedMessage, 'text' | 'images' | 'editOf'>): PendingDraft {
  return {
    ...splitLetter(entry.text),
    attachments: entry.images.map((image, index) => ({ kind: 'image' as const, image, name: `图片 ${index + 1}`,
      size: Math.floor(image.data.length * 3 / 4) })),
    references: [],
    ...(entry.editOf !== undefined && { editing: entry.editOf }),
  };
}

/** `restore`: what its composer held. */
export function fromQueued(entry: QueuedMessage, restore = draftOf(entry)): PendingSend {
  return { requestId: entry.requestId, text: entry.text, images: entry.images, phase: 'sending', restore,
    ...(entry.editOf !== undefined && { editOf: entry.editOf }) };
}

/** None once the host took it. `alert`: it needs the user. */
export function pendingStatus(pending: Pick<PendingSend, 'phase' | 'error'>): { text: string; alert: boolean } | undefined {
  switch (pending.phase) {
    case 'sending': return { text: '正在发送…', alert: false };
    case 'sent': return;
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
    case 'failed': return { text: `未送达：${pending.error || '主机没有收下这条消息。'}`, alert: true };
  }
}

export type SessionNow = { running: boolean; awaiting: boolean };

/**
 * A message sent to the idle session, one refused into the running turn, a staged edit and an 排队 wait for the turn's
 * end. The page holds them rather than the runtime, so 撤销 and 编辑 need not race it (Pi can only clear its whole queue,
 * and may have taken a message out already). A resend of a lost answer goes as it went.
 */
export function deliveryFor(entry: Pick<QueuedMessage, 'kind' | 'afterTurn' | 'editOf' | 'went'>, now: SessionNow): SendKind | 'wait' {
  if (entry.went) return entry.went;
  if (now.awaiting) return 'wait';
  if (!now.running) return 'prompt';
  if (entry.kind !== 'steer' || entry.afterTurn || entry.editOf !== undefined) return 'wait';
  return 'steer';
}

/**
 * One that is on its way, failed or whose outcome is unknown holds every later one: they go in the order they were
 * sent.
 */
export function nextToSend(entries: readonly QueuedMessage[]): QueuedMessage | undefined {
  for (const entry of entries) {
    if (entry.state === 'delivered') continue;
    return entry.state === 'held' ? entry : undefined;
  }
}

export type QueueContext = SessionNow & {
  offline: boolean;
  /** The message at the end of the conversation is not settled. */
  blocked?: 'sending' | 'needs-user';
};

export const kindLabel = (kind: SendKind) => kind === 'steer' ? '引导' : kind === 'followUp' ? '排队' : '消息';

/**
 * Empty where the message stands as it should: a steer the turn took, one waiting for the turn's end. `alert`: it needs
 * the user.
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
 * As the queue holds it at the press, not as its row rendered it: a send that started since has not redrawn the row
 * yet.
 */
export function takeBack(entries: readonly QueuedMessage[], requestId: string): QueuedMessage | undefined {
  const entry = entries.find(item => item.requestId === requestId);
  return entry && entry.state !== 'sending' && entry.state !== 'delivered' ? entry : undefined;
}

/**
 * A draft written since goes after the message. The memory reference comes back unless the composer holds one again
 * (one per session), a letter likewise, and the staged edit unless its outcome is unknown (`unsure`): that edit may
 * have moved the session already.
 */
export function restoreDraft<T extends PendingDraft>(
  current: T, restore: PendingDraft, unsure = false): T {
  const { draft, letter, attachments, references, mentions, editing } = restore;
  return {
    ...current,
    draft: current.draft.trim() ? `${draft.trimEnd()}\n\n${current.draft}` : draft,
    ...(letter && !current.letter && { letter }),
    attachments: [...attachments, ...current.attachments],
    references: current.references.length ? current.references : references,
    ...(mentions?.length && { mentions: (current.mentions ?? []).reduce(addMention, mentions) }),
    editing: (unsure ? undefined : editing) ?? current.editing,
  };
}
