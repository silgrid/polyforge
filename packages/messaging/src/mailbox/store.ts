import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import { localAddress, type LocalAddress, type Message, type MessageState, type Query } from './model.ts';

type AckRow = { ack: string };
type StatusRow = { status: string; state: MessageState; at?: string; reason?: string };
type NoticeRow = { failureNotice: string };
type RetractRow = { retract: string };
/** Closed here unread, as AIHub has it again: it may come once more under its id. */
type GivenBackRow = { givenBack: string };
/** The round that letter opens is done as of its letter `last`; null takes a mark back. */
type DoneRow = { done: string; last: string | null };
type Row = Message | AckRow | StatusRow | NoticeRow | RetractRow | GivenBackRow | DoneRow;
type StatusRecord = { state: MessageState; at?: string; reason?: string };
type Cached = { messages: Map<string, Message>; states: Map<string, StatusRecord>; notices: Set<string>; retracted: Set<string>;
  givenBack: Set<string>; done: Map<string, string | null> };

/** The committed rows of an append-only JSONL file, none when there is no file. */
export function readRows<T>(file: string): T[] {
  let data: Buffer;
  try { data = readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
  // A killed append can leave a partial final line. Only a newline commits it.
  const end = data.lastIndexOf(10) + 1;
  if (end < data.length) truncateSync(file, end);
  return data.toString('utf8', 0, end).split('\n').filter(line => line).map(line => JSON.parse(line) as T);
}
export const appendRow = (file: string, row: unknown) => appendFileSync(file, JSON.stringify(row) + '\n', { flush: true });

/** When this host began to keep rounds: the ones whose last letter is older count as done. */
function roundsSince(dir: string): string {
  const file = join(dir, 'rounds-since');
  if (!existsSync(file)) write(file, Buffer.from(new Date().toISOString()), 0o600);
  return readFileSync(file, 'utf8');
}

export function mailboxStore(state: string) {
  const dir = join(state, 'mailbox');
  mkdirSync(dir, { recursive: true });
  const since = roundsSince(dir);
  const path = (address: LocalAddress) => join(dir, encodeURIComponent(address) + '.jsonl');
  const boxes = new Map<LocalAddress, Cached>();

  function box(address: LocalAddress): Cached {
    const cached = boxes.get(address);
    if (cached) return cached;
    const messages = new Map<string, Message>();
    const states = new Map<string, StatusRecord>();
    const notices = new Set<string>();
    const retracted = new Set<string>();
    const givenBack = new Set<string>();
    const done = new Map<string, string | null>();
    for (const row of readRows<Row>(path(address))) {
      if ('ack' in row) {
        const message = messages.get(row.ack);
        if (message) message.read = true;
      } else if ('failureNotice' in row) {
        notices.add(row.failureNotice);
      } else if ('retract' in row) {
        retracted.add(row.retract);
      } else if ('givenBack' in row) {
        const message = messages.get(row.givenBack);
        if (message) Object.assign(message, { read: true, status: 'delivered' });
        states.set(row.givenBack, { state: 'delivered' });
        givenBack.add(row.givenBack);
      } else if ('done' in row) {
        done.set(row.done, row.last);
      } else if ('to' in row && 'from' in row && 'text' in row) {
        messages.set(row.id, row);
        if (row.status !== undefined && (givenBack.delete(row.id) || !states.has(row.id))) states.set(row.id, { state: row.status, at: row.at });
      } else if ('status' in row && 'state' in row) {
        const statusRow = row;
        const record: StatusRecord = { state: statusRow.state, ...(statusRow.at && { at: statusRow.at }), ...(statusRow.reason && { reason: statusRow.reason }) };
        states.set(statusRow.status, record);
        const message = messages.get(statusRow.status);
        if (message) message.status = statusRow.state;
      }
    }
    const loaded = { messages, states, notices, retracted, givenBack, done };
    boxes.set(address, loaded);
    return loaded;
  }

  function append(address: LocalAddress, row: Row) {
    try { appendRow(path(address), row); }
    catch (error) { boxes.delete(address); throw error; }
  }

  return {
    put(message: Message) {
      const current = box(message.to);
      if (current.messages.has(message.id) && !current.givenBack.has(message.id)) return false;
      append(message.to, message);
      current.givenBack.delete(message.id);
      if (message.status !== undefined) {
        append(message.to, { status: message.id, state: message.status, at: message.at });
        current.states.set(message.id, { state: message.status, at: message.at });
      }
      current.messages.set(message.id, structuredClone(message));
      return true;
    },
    get(address: LocalAddress, id: string) { return box(address).messages.get(id); },
    find(id: string, hub: string, project?: string) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const address = decodeURIComponent(file.slice(0, -6));
        if (!localAddress(address)) continue;
        const msg = box(address).messages.get(id);
        if (msg?.hub === hub && (project === undefined || msg.project === project)) return structuredClone(msg);
      }
    },
    locate(id: string, prefer?: LocalAddress) {
      let best: { address: LocalAddress; message: Message; status?: StatusRecord; score: number; explicit: boolean } | undefined;
      const consider = (address: LocalAddress, message: Message) => {
        const status = box(address).states.get(id) ?? (message.status ? { state: message.status, at: message.at } : undefined);
        const explicit = prefer !== undefined && (message.to === prefer || message.from === prefer);
        const score = address.startsWith('session:') ? 2 : address.startsWith('butler:') ? 0 : 1;
        if (!best || (explicit && !best.explicit) || (explicit === best.explicit && score > best.score)) {
          best = { address, message, ...(status && { status }), score, explicit };
        }
      };
      if (prefer) {
        const message = box(prefer).messages.get(id);
        if (message) consider(prefer, message);
      }
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const address = decodeURIComponent(file.slice(0, -6));
        if (!localAddress(address)) continue;
        const message = box(address).messages.get(id);
        if (message) consider(address, message);
      }
      if (!best) return undefined;
      const { address, message, status } = best;
      return { address, message: structuredClone(message), ...(status && { status: { ...status } }) };
    },
    tracked(address: LocalAddress, id: string) {
      const current = box(address);
      return current.states.has(id) || current.messages.get(id)?.status !== undefined;
    },
    status(address: LocalAddress, id: string) {
      const current = box(address);
      const record = current.states.get(id);
      if (record) return { ...record };
      const message = current.messages.get(id);
      return message?.status ? { state: message.status, at: message.at } : undefined;
    },
    setStatus(address: LocalAddress, id: string, state: MessageState, reason?: string, at = new Date().toISOString()) {
      const current = box(address);
      const message = current.messages.get(id);
      if (!message) return false;
      const previous = current.states.get(id)?.state ?? message.status;
      if (previous === state) return false;
      if (previous !== undefined && previous !== 'pending') return false;
      const record: StatusRecord = { state, at, ...(reason && { reason }) };
      append(address, { status: id, state, at, ...(reason && { reason }) });
      current.states.set(id, record);
      message.status = state;
      return true;
    },
    claimFailureNotice(address: LocalAddress, id: string) {
      const current = box(address);
      if (current.notices.has(id)) return false;
      append(address, { failureNotice: id });
      current.notices.add(id);
      return true;
    },
    ack(address: LocalAddress, id: string) {
      const current = box(address);
      const msg = current.messages.get(id);
      if (!msg || msg.read) return false;
      append(address, { ack: id });
      msg.read = true;
      return true;
    },
    /** Whether an address was once an ordinary session here, as the letters it got say. */
    hadSession(address: LocalAddress) { return [...box(address).messages.values()].some(message => message.toName !== undefined); },
    /** Every stored message with its box, oldest first in each box. */
    all() {
      return readdirSync(dir).filter(file => file.endsWith('.jsonl')).flatMap(file => {
        const address = decodeURIComponent(file.slice(0, -6));
        return localAddress(address) ? [...box(address).messages.values()].map(message => ({ address, message })) : [];
      });
    },
    since,
    /** Closes a letter its session never read once AIHub has it again: only there is it still undelivered. */
    giveBack(address: LocalAddress, id: string) {
      const current = box(address);
      append(address, { givenBack: id });
      Object.assign(current.messages.get(id)!, { read: true, status: 'delivered' });
      current.states.set(id, { state: 'delivered' });
      current.givenBack.add(id);
    },
    done(address: LocalAddress, id: string) { return box(address).done.get(id); },
    setDone(address: LocalAddress, id: string, last: string | null) {
      append(address, { done: id, last });
      box(address).done.set(id, last);
    },
    /** Takes a message back: the box lists it no more, and a cursor that names it still finds its place. */
    retract(address: LocalAddress, id: string) {
      const current = box(address);
      if (!current.messages.has(id) || current.retracted.has(id)) return;
      append(address, { retract: id });
      current.retracted.add(id);
    },
    /** The senders of what an address got and the boxes it wrote to. */
    correspondents(address: LocalAddress) {
      const out = new Set<string>([...box(address).messages.values()].map(message => message.from));
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const other = decodeURIComponent(file.slice(0, -6));
        if (localAddress(other) && [...box(other).messages.values()].some(message => message.from === address)) out.add(other);
      }
      return out;
    },
    pending() {
      const out: { address: LocalAddress; id: string }[] = [];
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const address = decodeURIComponent(file.slice(0, -6));
        if (!localAddress(address)) continue;
        const current = box(address);
        for (const message of current.messages.values()) {
          if (message.notice) continue;
          if ((current.states.get(message.id)?.state ?? message.status) === 'pending') out.push({ address, id: message.id });
        }
      }
      return out;
    },
    failed() {
      const out: { address: LocalAddress; id: string }[] = [];
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const address = decodeURIComponent(file.slice(0, -6));
        if (!localAddress(address)) continue;
        const current = box(address);
        for (const message of current.messages.values()) {
          if (message.notice || message.source === 'system') continue;
          if ((current.states.get(message.id)?.state ?? message.status) === 'failed') out.push({ address, id: message.id });
        }
      }
      return out;
    },
    inbox(address: LocalAddress, { since, unread }: Query = {}) {
      const { messages, retracted } = box(address);
      const rows = [...messages.values()];
      const start = since ? rows.findIndex(m => m.id === since) + 1 : 0;
      return structuredClone(rows.slice(start).filter(m => !retracted.has(m.id) && (!unread || !m.read)));
    },
  };
}
