// A letter as a session receives it: the host writes it into the session, the page reads who wrote it.

export type LetterHead = { id: string; from: string; source?: string };

const replyLine = (id: string) => `\n\nReply with id ${id} (pf msg reply ${id} --text <text>, or 回信 in the UI).`;

export function letterText({ id, from, source }: LetterHead, text: string): string {
  return `[local message id=${id} from=${from}${source ? ` source=${source}` : ''}]\n${text}${replyLine(id)}`;
}

/** The letter in a session's input, its words without the first and the reply line; undefined for any other text. */
export function readLetter(input: string): LetterHead & { text: string } | undefined {
  const head = /^\[local message id=(\S+) from=(\S+?)(?: source=(\S+?))?\]\n/u.exec(input);
  if (!head) return undefined;
  const id = head[1]!, from = head[2]!, source = head[3], rest = input.slice(head[0].length), end = replyLine(id);
  return { id, from, ...(source ? { source } : {}), text: rest.endsWith(end) ? rest.slice(0, -end.length) : rest };
}
