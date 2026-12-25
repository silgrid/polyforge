import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { HubAddress, LocalAddress } from './model.ts';
import { appendRow, readRows } from './store.ts';

/** A letter of this host for AIHub to carry: `from` is the address AIHub knows the writer by, `box` the writer's mailbox here. */
export type Outgoing = {
  id: string; at: string; from: string; box: LocalAddress; to: HubAddress; text: string; replyTo?: string;
};
/** `sent`: AIHub took it into the round `conversation`; `failed`: it never will. */
export type OutgoingState = { state: 'pending' } | { state: 'sent'; conversation: string } | { state: 'failed'; reason: string };
type Row = Outgoing | { sent: string; conversation: string } | { failed: string; reason: string };
type Kept = { letter: Outgoing; state: OutgoingState };

/** What one AIHub connection was given to send, on disk before the first try and in the order it was written. */
export function outbox(state: string, profile: string) {
  const dir = join(state, 'post-office'), file = join(dir, `${encodeURIComponent(profile)}.jsonl`);
  mkdirSync(dir, { recursive: true });
  const kept = new Map<string, Kept>();
  const take = (row: Row) => {
    if ('sent' in row) kept.get(row.sent)!.state = { state: 'sent', conversation: row.conversation };
    else if ('failed' in row) kept.get(row.failed)!.state = { state: 'failed', reason: row.reason };
    else kept.set(row.id, { letter: row, state: { state: 'pending' } });
  };
  const put = (row: Row) => { appendRow(file, row); take(row); };
  readRows<Row>(file).forEach(take);
  return {
    add: (letter: Outgoing) => put(letter),
    sent: (id: string, conversation: string) => put({ sent: id, conversation }),
    failed: (id: string, reason: string) => put({ failed: id, reason }),
    get: (id: string): Readonly<Kept> | undefined => kept.get(id),
    pending: () => [...kept.values()].filter(row => row.state.state === 'pending').map(row => row.letter),
  };
}
