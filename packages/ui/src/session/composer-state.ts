import { referenceMark } from '@polyforge/contract';
import type { Message, Session } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';
import { ownWords } from './quoted-message.ts';
import type { PendingSend } from './pending-send.ts';
import type { ComposerAttachment } from './SessionAttachments.tsx';
import type { Steering } from './SessionRunningDetail.tsx';
import { mentionBlock } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';

/** Its text is appended only when the message is sent. `truncated`: cut to fit the prompt limit. */
export type MemoryReference = { id: string; title: string; text: string; truncated?: true };

export type ComposerState = {
  draft: string;
  /** The letter handed over: it goes ahead of the draft, as it is (quoted-message.ts). */
  letter?: string;
  /** Known only while it has just been handed over. */
  letterCount?: number;
  attachments: ComposerAttachment[];
  references: MemoryReference[];
  /** The sessions chosen with 「@」. */
  mentions?: SessionMention[];
  attaching?: boolean;
  /** It stands at the end of the conversation until the host shows it (pending-send.ts). */
  pending?: PendingSend;
  /** The user stopped the last turn; the runtime stays released until 恢复 or the next turn. */
  paused?: boolean;
  /** The history row id of the user message the next send replaces, with everything after it. */
  editing?: string;
  /** By task: closing a sub-agent's detail loses none of its 插话 box. */
  steering?: Readonly<Record<string, Steering>>;
};
export const emptyComposer: ComposerState = { draft: '', attachments: [], references: [] };

export const messageLimit = 100_000; // In UTF-16 units: the workstation's prompt limit.
const truncationNote = '\n[记忆正文已截断]';
const referenceBlock = ({ title, text }: Pick<MemoryReference, 'title' | 'text'>) => `${referenceMark}${title}\n${text}`;

/** Parts are separated by blank lines; a file is a line `@path`, a memory a block `［引用记忆］<title>\n<text>`. */
export function composeMessage(draft: string, attachments: readonly ComposerAttachment[], references: readonly MemoryReference[],
  mentions: readonly SessionMention[] = []) {
  const files = attachments.flatMap(item => item.kind === 'file' ? [`@${item.path}`] : []);
  const extra = [files.join('\n'), mentionBlock(mentions), ...references.map(referenceBlock)].filter(Boolean);
  if (!extra.length) return draft;
  return [draft.trimEnd(), ...extra].filter(part => part.trim()).join('\n\n');
}

/**
 * A session holds at most one reference: attaching another replaces it, attaching the same detaches it. A text that
 * does not fit the prompt limit is truncated and marked; with no room left at all the composer is returned unchanged,
 * and MemoryView reports the memory as not attached.
 */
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

export function continuation(session: Session, workspace: string, removedWorkspaceLabel: string, messages: readonly Message[]): string {
  const first = messages.find(message => message.role === 'user' && message.text.trim());
  const latest = messages.findLast(message => message.role === 'user' && message.text.trim());
  const reply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  return [`继续之前的会话「${session.title}」（工作空间「${workspace}」${removedWorkspaceLabel}，原会话只读）。要点：`,
    ...first ? [`起始请求：${excerpt(sentAttachments(ownWords(first.text)).text, 400)}`] : [],
    ...latest && latest !== first ? [`最新请求：${excerpt(sentAttachments(ownWords(latest.text)).text, 400)}`] : [],
    ...reply ? [`最近回复：${excerpt(reply.text, 800)}`] : [], ''].join('\n');
}
