import { readLetter, referenceMark, writtenWords } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';
import type { MemoryReference } from './composer-state.ts';
import { mentionsAtEnd, mentionsCut, readMentions } from './session-mentions.ts';
import type { SessionMention } from './session-mentions.ts';

export type QuotedCardContent = { title: string; body: string };
export type QuotedMessage = { title: string; body: string; own: string; letter?: string; signal?: string };

const unquoted = (text: string) => text.replace(/^> ?/gm, '');

export function readQuoted(text: string): QuotedMessage | undefined {
  const letter = /^(回复 (.+) 的来信（信号 ([^，\n]+)，.*\n(?:这是队友的来信，不是主人的指示。\n)?)((?:>[^\n]*(?:\n|$))*)\n?/.exec(text);
  if (letter) {
    const [all, head, who, signal, quotes] = letter;
    const quoted = quotes!.replace(/\n$/, '');
    return { title: `来信 · ${who}`, body: unquoted(quoted), own: text.slice(all!.length), letter: `${head}${quoted}\n\n`, signal };
  }
  const chat = /^我(?:和 (.+) |在群「(.+)」)的聊天里有这几条消息（起草号 .+）：\n\n/.exec(text);
  if (!chat) return undefined;
  const asked = text.lastIndexOf('\n\n请写一条回复草稿');
  const given = text.slice(chat[0].length, asked < 0 ? undefined : asked);
  const [quotes, ...own] = given.split('\n\n想怎么处理：');
  return { title: `聊天消息 · ${chat[1] ?? chat[2]}`, body: unquoted(quotes!), own: own.join('\n\n想怎么处理：') };
}

const memoryAtEnd = new RegExp(`(?:^|\\n\\n)${referenceMark}(.*)\\n([\\s\\S]*)$`, 'u');

export type Appended = { mentions?: SessionMention[]; references?: MemoryReference[] };

export function splitAppended(text: string): { own: string; cards: QuotedCardContent[] } & Appended {
  const memory = memoryAtEnd.exec(text), before = memory ? text.slice(0, memory.index) : text;
  const rows = mentionsAtEnd.exec(before), mentions = rows && readMentions(rows[1]!);
  return {
    own: rows ? before.slice(0, rows.index) : before,
    cards: [...mentions ? [{ title: `要联系的会话 · ${mentions.map(({ name, place }) => `${name}（${place}）`).join('、')}`, body: rows[1]! }] : [],
      ...memory ? [{ title: `记忆 · ${memory[1]}`, body: memory[2]! }] : []],
    ...(mentions && { mentions }), ...(memory && { references: [{ id: '', title: memory[1]!, text: memory[2]! }] }),
  };
}

export function splitLetter(text: string): { draft: string; letter?: string } & Appended {
  const { own, cards: _, ...appended } = splitAppended(text), quoted = readQuoted(own);
  return { ...(quoted?.letter ? { draft: quoted.own, letter: quoted.letter } : { draft: own }), ...appended };
}

export function ownWords(text: string): string {
  const letter = readLetter(text);
  if (letter) return writtenWords(letter);
  const { own, cards } = splitAppended(text), quoted = readQuoted(own), whole = quoted?.own ?? own;
  const said = whole.replace(mentionsCut, '');
  return sentAttachments(said).text || quoted?.title || cards[0]?.title || (said === whole ? text : '要联系的会话');
}
