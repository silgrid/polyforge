import type { DeliveryMode, ImageAttachment } from '../shared/contract.ts';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage } from './send-queue.ts';
import type { MemoryReference } from './SessionView.tsx';

/**
 * A message the page has sent and the conversation does not show yet (polyforge#324): it stands at the end of the
 * conversation at once, its state under it, until the Harness echoes it: the user message that names its request ID.
 * - `sending`: on its way; the host has not answered.
 * - `sent`: the host took it; the Harness has not echoed it yet (a runtime that starts cold). No state of its own: the
 *   turn's at-work line under it says the model is waited for (TurnActivity.tsx).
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
  /** `failed` after 刷新核对 found no echo of an unknown outcome while the session was idle: an echo still takes it. */
  checked?: true;
  error?: string;
  restore: PendingDraft;
};

/** A message the send queue kept across a reload: back as what it was, its pictures as the composer's own. */
export function fromQueued(entry: QueuedMessage): PendingSend {
  return {
    requestId: entry.requestId, text: entry.text, images: entry.images, phase: entry.afterTurn && !entry.unknown ? 'queued' : 'waiting',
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
