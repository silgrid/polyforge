import { readLetter, referenceMark } from '@polyforge/contract';
import type { Harness, Message, Session } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';
import { readQuoted } from './quoted-message.ts';
import { restoreDraft } from './pending-send.ts';
import type { PendingSend } from './pending-send.ts';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { Steering } from './SessionRunningDetail.tsx';
import { mentionBlock } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';
import { letterInput } from './ticket-input.ts';

export type MemoryReference = { id: string; title: string; text: string; truncated?: true };

export type ComposerState = {
  draft: string;
  letter?: string;
  letterCount?: number;
  attachments: ComposerAttachment[];
  references: MemoryReference[];
  mentions?: SessionMention[];
  attaching?: boolean;
  pending?: PendingSend;
  paused?: boolean;
  turnFailed?: boolean;
  editing?: string;
  /** The one the next words go to, when it is another. */
  harness?: Harness;
  steering?: Readonly<Record<string, Steering>>;
};
export const emptyComposer: ComposerState = { draft: '', attachments: [], references: [] };

export const unsentSteering = ({ draft, sent }: Steering) =>
  Boolean(draft.trim()) || sent.some(item => item.state === 'failed' || item.state === 'unknown');

export const unsentContent = ({ draft, letter, attachments, references, mentions, attaching, pending }: ComposerState): boolean =>
  Boolean(draft.trim() || letter || attachments.length || references.length || mentions?.length || attaching) ||
  pending?.phase === 'failed' || pending?.phase === 'unknown';

/** What one session's box holds unsent, put into another's. */
export function movedDraft(sessions: ReadonlyMap<string, ComposerState>, from: string, to: string): Map<string, ComposerState> | undefined {
  const left = sessions.get(from), pending = left?.pending;
  const asked = (pending?.asked || pending?.harness && pending.phase === 'unknown') && pending, failed = !asked && (pending?.phase === 'failed' || pending?.phase === 'unknown');
  const steering = Object.entries(left?.steering ?? {}).filter(([, held]) => unsentSteering(held));
  if (!left || !steering.length && !unsentContent({ ...left, attaching: false })) return undefined;
  const target = sessions.get(to) ?? emptyComposer;
  let there = { ...restoreDraft(target, { ...left, editing: undefined }), letterCount: target.letter ? target.letterCount : left.letterCount,
    ...(steering.length && { steering: { ...target.steering, ...Object.fromEntries(steering) } }) };
  if (failed) there = restoreDraft(there, { ...pending.restore, editing: undefined });
  if (asked) there.pending = asked;
  return new Map(sessions).set(to, there).set(from, { ...emptyComposer, attaching: left.attaching, ...(pending && !failed && !asked && { pending }) });
}

export const messageLimit = 100_000;
const truncationNote = '\n[记忆正文已截断]';
const referenceBlock = ({ title, text }: Pick<MemoryReference, 'title' | 'text'>) => `${referenceMark}${title}\n${text}`;

export function composeMessage(draft: string, attachments: readonly ComposerAttachment[], references: readonly MemoryReference[],
  mentions: readonly SessionMention[] = []) {
  const files = attachments.flatMap(item => item.kind === 'file' ? [`@${item.path}`] : []);
  const extra = [files.join('\n'), mentionBlock(mentions), ...references.map(referenceBlock)].filter(Boolean);
  if (!extra.length) return draft;
  return [draft.trimEnd(), ...extra].filter(part => part.trim()).join('\n\n');
}

export const appendedDraft = (draft: string, text: string) => draft.trim() ? `${draft}\n\n${text}` : text;

export function toggleReference(composer: ComposerState, memory: Pick<MemoryReference, 'id' | 'title' | 'text'>): ComposerState {
  if (composer.references.some(item => item.id === memory.id)) return { ...composer, references: [] };
  const normalize = (value: string) => value.replace(/\r\n?/g, '\n').replaceAll('\0', '�');
  const title = normalize(memory.title).replace(/\s+/g, ' ').trim() || '未命名记忆';
  const text = normalize(memory.text);
  const used = composeMessage((composer.letter ?? '') + composer.draft, composer.attachments, [], composer.mentions).length;
  const space = messageLimit - used - referenceBlock({ title, text: '' }).length - 2;
  if (space <= truncationNote.length) return composer;
  const reference: MemoryReference = text.length <= space ? { id: memory.id, title, text }
    : { id: memory.id, title, text: `${text.slice(0, space - truncationNote.length).replace(/[\uD800-\uDBFF]$/, '')}${truncationNote}`, truncated: true };
  return { ...composer, references: [reference] };
}

export function excerpt(text: string, limit: number) {
  const characters = Array.from(text.trim().replace(/\s+/g, ' '));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

function saidIn(text: string): string {
  const letter = readLetter(text), quoted = letter ? undefined : readQuoted(text);
  if (!letter) return sentAttachments(quoted ? sentAttachments(quoted.own).text || quoted.title : text).text;
  const { from, who, line } = letterInput(letter, { stepLabel: id => id }, new Map());
  return from === 'other' ? `来信（${who}${letter.sender?.own === false ? '，不是主人的指示' : ''}）：${line}` : line;
}

export function continuation(session: Session, workspace: string, removedWorkspaceLabel: string, messages: readonly Message[]): string {
  const first = messages.find(message => message.role === 'user' && message.text.trim());
  const latest = messages.findLast(message => message.role === 'user' && message.text.trim());
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  return [`继续之前的会话「${session.title}」（工作空间「${workspace}」${removedWorkspaceLabel}，原会话只读）。要点：`,
    ...first ? [`起始请求：${excerpt(saidIn(first.text), 400)}`] : [],
    ...latest && latest !== first ? [`最新请求：${excerpt(saidIn(latest.text), 400)}`] : [],
    ...reply ? [`最近回复：${excerpt(reply.text, 800)}`] : [], ''].join('\n');
}
