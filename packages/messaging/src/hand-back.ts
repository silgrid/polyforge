import { errorText } from '@polyforge/kernel';
import type { createMailbox, LocalAddress } from './mailbox/index.ts';

export type StartedSession = { startedBy: string; busy: boolean; said?: string; stopped?: string };

/** The reply is keyed by the letter it answers, so a letter is answered once. */
export function createHandBack({ mailbox, session, log }: {
  mailbox(): Pick<ReturnType<typeof createMailbox>, 'local' | 'lettersIn'>; session(id: string): StartedSession | undefined; log(line: string): void;
}) {
  return (id: string): void => {
    const child = session(id);
    if (!child || child.busy) return;
    const from: LocalAddress = `session:${child.startedBy}`, own: LocalAddress = `session:${id}`;
    const asked = mailbox().lettersIn(own).findLast(row => row.task && row.status === 'delivered');
    if (!asked || mailbox().lettersIn(from).some(row => row.from === own && row.replyTo === asked.id)) return;
    const { said = '', stopped } = child;
    const text = stopped ? `${stopped}${said && `\n\n停下前写到：\n\n${said}`}` : said || '做完了，没有写结论。';
    mailbox().local({ kind: 'agent', address: own }).reply(asked.id, { text, inputId: `result:${asked.id}` })
      .catch(error => log(`hand back ${id}: ${errorText(error)}`));
  };
}
