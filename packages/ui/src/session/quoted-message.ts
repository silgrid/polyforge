import { readLetter } from '@polyforge/contract';
import { sentAttachments } from '../kit/session-upload.ts';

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

export function splitLetter(text: string): { draft: string; letter?: string } {
  const { letter, own } = readQuoted(text) ?? {};
  return letter ? { draft: own!, letter } : { draft: text };
}

export function ownWords(text: string): string {
  const letter = readLetter(text);
  if (letter?.source === 'system') return letter.text;
  const quoted = readQuoted(text);
  return quoted ? sentAttachments(quoted.own).text || quoted.title : text;
}
