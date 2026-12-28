// A message whose start the page or the host wrote around someone else's words: a letter given to a session
// (messaging/agent-round.ts takingWords), a chat's messages it drafts a reply to (packages/messaging/src/drafts.ts).
import { sentAttachments } from '../kit/session-upload.ts';

/** `letter`: a letter's part of the text as it goes, ahead of the owner's own words; `signal`: its last letter's id. */
export type QuotedMessage = { title: string; body: string; own: string; letter?: string; signal?: string };

const unquoted = (text: string) => text.replace(/^> ?/gm, '');

/** The text may be cut off anywhere, as the host lists a turn. */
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

/** As a composer holds it. */
export function splitLetter(text: string): { draft: string; letter?: string } {
  const { letter, own } = readQuoted(text) ?? {};
  return letter ? { draft: own!, letter } : { draft: text };
}

/** What the owner said in it, or whose words it hands over. */
export function ownWords(text: string): string {
  const quoted = readQuoted(text);
  return quoted ? sentAttachments(quoted.own).text || quoted.title : text;
}
