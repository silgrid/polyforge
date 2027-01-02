import { harnessLabel } from '@polyforge/contract';
import type { BackgroundTask, Harness, ImageAttachment, Message } from '@polyforge/contract';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { QueuedMessage, SendKind } from './send-queue.ts';
import { addMention } from './session-mentions.ts';
import type { Mention } from './session-mentions.ts';
import { splitLetter } from './quoted-message.ts';
import type { MemoryReference } from './composer-state.ts';

export type PendingPhase = 'sending' | 'sent' | 'unknown' | 'failed';

export type PendingDraft = { draft: string; letter?: string; attachments: ComposerAttachment[]; references: MemoryReference[]; mentions?: Mention[]; editing?: string };

export type PendingSend = {
  requestId: string;
  text: string;
  images: ImageAttachment[];
  editOf?: string;
  phase: PendingPhase;
  checked?: true;
  error?: string;
  restore: PendingDraft;
  direct?: true;
  answerTo?: number;
  /** Where the next model was asked for, and what the host had told the one before: it may say this again itself. */
  asked?: { in: string; after?: string };
  harness?: Harness;
  tasks?: readonly Pick<BackgroundTask, 'taskId' | 'kind' | 'label'>[];
};

const told = /(?:做完的不要重做|这份说明是主机写的)。\n\n(?:最后的要求：\n\n([^]*))?/u;
/** The host's last word to a next model. */
export const lastTold = (messages: readonly Message[]) => messages.findLast(({ role, text }) => role === 'user' && told.test(text));
/** Whether that word asks for exactly this. */
export function tellsOf({ text }: Message, said: string): boolean {
  const asks = told.exec(text)?.[1];
  return Boolean(asks?.startsWith(said)) && /^(?:$|\n\n(?:没做完的来信：\n\n|最后说到：\n\n|交接说明到这里。))/u.test(asks!.slice(said.length));
}

export function draftOf(entry: Pick<QueuedMessage, 'text' | 'images' | 'editOf'>): PendingDraft {
  return {
    references: [],
    ...splitLetter(entry.text),
    attachments: entry.images.map((image, index) => ({ kind: 'image' as const, image, name: `图片 ${index + 1}`,
      size: Math.floor(image.data.length * 3 / 4) })),
    ...(entry.editOf !== undefined && { editing: entry.editOf }),
  };
}

export function fromQueued(entry: QueuedMessage, restore = draftOf(entry)): PendingSend {
  return { requestId: entry.requestId, text: entry.text, images: entry.images, phase: 'sending', restore,
    ...(entry.asked !== undefined && { answerTo: entry.asked }),
    ...(entry.editOf !== undefined && { editOf: entry.editOf }), ...(entry.harness && { harness: entry.harness }) };
}

const going = (harness?: Harness) => ({ text: harness ? `正在换到 ${harnessLabel(harness)}…` : '正在发送…', alert: false });
const notSent = (harness?: Harness) => harness ? '没换成' : '未送达';

export function pendingStatus(pending: Pick<PendingSend, 'phase' | 'error' | 'harness'>): { text: string; alert: boolean } | undefined {
  switch (pending.phase) {
    case 'sending': return going(pending.harness);
    case 'sent': return;
    case 'unknown': return { text: '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
    case 'failed': return { text: `${notSent(pending.harness)}：${pending.error || '主机没有收下这条消息。'}`, alert: true };
  }
}

export type SessionNow = { running: boolean; awaiting: boolean };

/** Held by the page, not the runtime: Pi can only clear its whole queue and may have taken a message out already. */
export function deliveryFor(entry: Pick<QueuedMessage, 'kind' | 'afterTurn' | 'editOf' | 'went'>, now: SessionNow): SendKind | 'wait' {
  if (entry.went) return entry.went;
  if (now.awaiting) return 'wait';
  if (!now.running) return 'prompt';
  if (entry.kind !== 'steer' || entry.afterTurn || entry.editOf !== undefined) return 'wait';
  return 'steer';
}

export function nextToSend(entries: readonly QueuedMessage[]): QueuedMessage | undefined {
  for (const entry of entries) {
    if (entry.state === 'delivered') continue;
    return entry.state === 'held' ? entry : undefined;
  }
}

export type QueueContext = SessionNow & {
  offline: boolean;
  blocked?: 'sending' | 'needs-user';
};

export const kindLabel = (kind: SendKind) => kind === 'steer' ? '引导' : kind === 'followUp' ? '排队' : '消息';

export function queueLine(entries: readonly QueuedMessage[], index: number, now: QueueContext): { text: string; alert: boolean } {
  const entry = entries[index];
  switch (entry.state) {
    case 'sending': return going(entry.harness);
    case 'delivered': return { text: '', alert: false };
    case 'failed': return { text: `${notSent(entry.harness)}：${entry.error || '主机没有收下这条消息。'}`, alert: true };
    case 'unknown': return { text: entry.error ? `${entry.error}。` : '发送结果未知，刷新历史核对后再决定是否重发。', alert: true };
  }
  if (now.offline) return { text: entry.went ? '网络中断，发送结果未知；恢复后自动重发，不会重复。' : '离线 · 恢复后发送', alert: false };
  const before = entries.slice(0, index).filter(item => item.state !== 'delivered');
  if (now.blocked === 'needs-user' || before.some(item => item.state === 'failed' || item.state === 'unknown')) {
    return { text: '等前一条处理', alert: false };
  }
  if (now.blocked === 'sending' || before.length) return { text: '等前一条发出', alert: false };
  return { text: deliveryFor(entry, now) === 'wait' ? '' : '即将发送', alert: false };
}

export function takeBack(entries: readonly QueuedMessage[], requestId: string): QueuedMessage | undefined {
  const entry = entries.find(item => item.requestId === requestId);
  return entry && entry.state !== 'sending' && entry.state !== 'delivered' ? entry : undefined;
}

const sameReference = (a: MemoryReference, b: MemoryReference) =>
  a.id || b.id ? a.id === b.id : a.title === b.title && a.text === b.text;

export function restoreDraft<T extends PendingDraft>(
  current: T, restore: PendingDraft, unsure = false): T {
  const { draft, letter, attachments, references, mentions, editing } = restore;
  return {
    ...current,
    draft: current.draft.trim() ? `${draft.trimEnd()}\n\n${current.draft}` : draft,
    ...(letter && !current.letter && { letter }),
    attachments: [...attachments, ...current.attachments],
    references: [...references, ...current.references.filter(item => !references.some(kept => sameReference(kept, item)))],
    ...(mentions?.length && { mentions: (current.mentions ?? []).reduce(addMention, mentions) }),
    editing: (unsure ? undefined : editing) ?? current.editing,
  };
}
