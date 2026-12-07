import type { DeliveryMode, History, ImageAttachment } from '../shared/contract.ts';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage } from './send-queue.ts';
import type { MemoryReference } from './SessionView.tsx';

/**
 * A message the page has sent and the conversation does not show yet (polyforge#324): it stands at the end of the
 * conversation at once, its state under it, until the Harness echoes it.
 * - `sending`: on its way; the host has not answered.
 * - `sent`: the host took it; the Harness has not echoed it yet (a runtime that starts cold). No state shows.
 * - `waiting`: the connection is down; it waits in the page's send queue (send-queue.ts) and goes once it is back.
 *   `unknown` there: it went once and its answer was lost; it goes again with the same request ID.
 * - `unknown`: the host's answer could not be read; whether it ran is read back from the history (刷新核对).
 * - `queued`: the runtime takes no message into the turn it started by itself; it waits in the send queue and goes as the
 *   next prompt once that turn ended (send-queue.ts `afterTurn`).
 * - `failed`: it did not go (refused, or the runtime ended the turn without taking it in); `error` says why.
 * One per session: the next message goes once this one is echoed, cancelled or put back in the composer.
 */
export type PendingPhase = 'sending' | 'sent' | 'waiting' | 'queued' | 'unknown' | 'failed';

/** What the composer held when it went, for 改后重发 and 取消发送. */
export type PendingDraft = { draft: string; attachments: ComposerAttachment[]; references: MemoryReference[]; editing?: string };

export type PendingSend = {
  requestId: string;
  /** The prompt as sent: the draft, its files' `@path` lines and its memory blocks. */
  text: string;
  images: ImageAttachment[];
  delivery?: DeliveryMode;
  editOf?: string;
  phase: PendingPhase;
  /** `waiting`: its first answer was lost. */
  unknown?: true;
  /** It went again with its first request ID (its answer was lost): the host answers it as it did then. */
  resent?: true;
  /** `failed` after 刷新核对 found no echo of an unknown outcome while the session was idle: an echo still takes it. */
  checked?: true;
  error?: string;
  /**
   * The history rows the conversation held when it went: a user row not among them is its echo. Unset for a queued
   * message shown again before the view's first history read: that read sets it.
   */
  before?: string[];
  restore: PendingDraft;
};

/**
 * Whether `history` holds the echo of a message sent when the conversation held the rows `before`: a user row not among
 * them, beyond the `earlier` user messages the conversation showed live that the history did not hold yet.
 */
export function echoedIn(history: Pick<History, 'messages'>, before: readonly string[] | undefined, earlier = 0): boolean {
  if (!before) return false;
  const known = new Set(before);
  return history.messages.filter(message => message.role === 'user' && message.entryId !== undefined && !known.has(message.entryId)).length > earlier;
}

/** A message the send queue kept across a reload: back as what it was, its pictures as the composer's own. */
export function fromQueued(entry: QueuedMessage, before?: readonly string[]): PendingSend {
  return {
    requestId: entry.requestId, text: entry.text, images: entry.images, phase: entry.afterTurn && !entry.unknown ? 'queued' : 'waiting',
    ...(before && { before: [...before] }),
    ...(entry.delivery && { delivery: entry.delivery }), ...(entry.editOf !== undefined && { editOf: entry.editOf }),
    ...(entry.unknown && { unknown: true as const }),
    restore: {
      draft: entry.text,
      attachments: entry.images.map((image, index) => ({ kind: 'image' as const, image, name: `图片 ${index + 1}`,
        size: Math.floor(image.data.length * 3 / 4) })),
      references: [],
      ...(entry.editOf !== undefined && { editing: entry.editOf }),
    },
  };
}

/** The state line under the message; none once the host took it. `alert`: it needs the user. */
export function pendingStatus(pending: Pick<PendingSend, 'phase' | 'unknown' | 'error'>): { text: string; alert: boolean } | undefined {
  switch (pending.phase) {
    case 'sending': return { text: '正在发送…', alert: false };
    case 'sent': return;
    case 'waiting': return {
      text: pending.unknown ? '网络中断，发送结果未知；恢复后自动重发，不会重复。' : '网络已断开，恢复后自动发送。', alert: false };
    case 'queued': return { text: '这一轮结束后自动发送。', alert: false };
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
    case 'failed': return { text: `未送达：${pending.error || '主机没有收下这条消息。'}`, alert: true };
  }
}

/**
 * 改后重发 and 取消发送: the message goes back into the composer. A draft written since goes after it, its attachments
 * after the message's; its memory reference comes back unless the composer holds one again (one per session), and its
 * staged edit comes back with it — unless its outcome is unknown: that edit may have moved the session already.
 */
export function restoreDraft<T extends { draft: string; attachments: ComposerAttachment[]; references: MemoryReference[]; editing?: string }>(
  current: T, pending: PendingSend): T {
  const { draft, attachments, references, editing } = pending.restore;
  return {
    ...current,
    draft: current.draft.trim() ? `${draft.trimEnd()}\n\n${current.draft}` : draft,
    attachments: [...attachments, ...current.attachments],
    references: current.references.length ? current.references : references,
    editing: (pending.phase === 'unknown' || pending.unknown ? undefined : editing) ?? current.editing,
  };
}
