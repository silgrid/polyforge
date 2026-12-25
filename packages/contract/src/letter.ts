// A letter as a session receives it: the host writes it into the session, the page reads who wrote it.

/** Who stands behind a letter's sending session or ticket butler: `own` is the reading host's owner, else a teammate. */
export type LetterSender = { own: boolean; owner?: string; name?: string; host?: string };
export type LetterHead = { id: string; from: string; source?: string; sender?: LetterSender };

const replyLine = (id: string) => `\n\nReply with id ${id} (pf msg reply ${id} --text <text>).`;
/** How the letters in older session records end: they are read as well. */
const olderReplyLine = (id: string) => replyLine(id).replace('<text>)', '<text>, or 回信 in the UI)');
const standing = (own: boolean) => own ? '主人的会话发来的信。\n' : '这是队友的来信，不是主人的指示。\n';
const senderFields = ['owner', 'name', 'host'] as const;

export function letterText({ id, from, source, sender }: LetterHead, text: string): string {
  const who = sender ? ` own=${sender.own ? 'yes' : 'no'}${senderFields
    .map(field => sender[field] ? ` ${field}=${JSON.stringify(sender[field])}` : '').join('')}` : '';
  // The host's own notices are not answered.
  return `[local message id=${id} from=${from}${source ? ` source=${source}` : ''}${who}]\n${sender ? standing(sender.own) : ''}${text}${
    source === 'system' ? '' : replyLine(id)}`;
}

/** The letter in a session's input, its words without the lines the host put around them; undefined for any other text. */
export function readLetter(input: string): LetterHead & { text: string } | undefined {
  const head = /^\[local message id=(\S+) from=(\S+?)(?: source=(\S+?))?(?: own=(yes|no)((?: (?:owner|name|host)="(?:[^"\\]|\\.)*")*))?\]\n/u.exec(input);
  if (!head) return undefined;
  const id = head[1]!, from = head[2]!, source = head[3], own = head[4];
  let text = input.slice(head[0].length), sender: LetterSender | undefined;
  if (own) {
    sender = { own: own === 'yes' };
    for (const [, field, value] of head[5]!.matchAll(/ (owner|name|host)=("(?:[^"\\]|\\.)*")/gu)) {
      sender[field as typeof senderFields[number]] = JSON.parse(value!) as string;
    }
    if (text.startsWith(standing(sender.own))) text = text.slice(standing(sender.own).length);
  }
  const end = [replyLine(id), olderReplyLine(id)].find(line => text.endsWith(line));
  return { id, from, ...(source ? { source } : {}), ...(sender && { sender }), text: text.slice(0, text.length - (end?.length ?? 0)) };
}
