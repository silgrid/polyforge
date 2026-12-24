import { appendFileSync, mkdirSync, readdirSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { localAddress, type LocalAddress, type Message, type MessageState, type Query } from './model.ts';

type AckRow = { ack: string };
type StatusRow = { status: string; state: MessageState; at?: string; reason?: string };
type NoticeRow = { failureNotice: string };
type RetractRow = { retract: string };
type Row = Message | AckRow | StatusRow | NoticeRow | RetractRow;
type StatusRecord = { state: MessageState; at?: string; reason?: string };
type Cached = { messages: Map<string, Message>; states: Map<string, StatusRecord>; notices: Set<string>; retracted: Set<string> };

export function mailboxStore(state: string) {
  const dir = join(state, 'mailbox');
  mkdirSync(dir, { recursive: true });
  const path = (address: LocalAddress) => join(dir, encodeURIComponent(address) + '.jsonl');
  const boxes = new Map<LocalAddress, Cached>();

  function box(address: LocalAddress): Cached {
    const cached = boxes.get(address);
    if (cached) return cached;
    const messages = new Map<string, Message>();
    const states = new Map<string, StatusRecord>();
    const notices = new Set<string>();
    const retracted = new Set<string>();
    const file = path(address);
    let data: Buffer;
    try { data = readFileSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      data = Buffer.alloc(0);
    }
    // A killed append can leave a partial final line. Only a newline commits it.
    const end = data.lastIndexOf(10) + 1;
    if (end < data.length) truncateSync(file, end);
    for (const line of data.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      const row: Row = JSON.parse(line);
      if ('ack' in row) {
        const message = messages.get(row.ack);
        if (message) message.read = true;
      } else if ('failureNotice' in row) {
        notices.add(row.failureNotice);
      } else if ('retract' in row) {
        retracted.add(row.retract);
      } else if ('to' in row && 'from' in row && 'text' in row) {
        messages.set(row.id, row);
        if (row.status !== undefined && !states.has(row.id)) states.set(row.id, { state: row.status, at: row.at });
      } else if ('status' in row && 'state' in row) {
        const statusRow = row;
        const record: StatusRecord = { state: statusRow.state, ...(statusRow.at && { at: statusRow.at }), ...(statusRow.reason && { reason: statusRow.reason }) };
        states.set(statusRow.status, record);
        const message = messages.get(statusRow.status);
        if (message) message.status = statusRow.state;
      }
    }
    const loaded = { messages, states, notices, retracted };
    boxes.set(address, loaded);
    return loaded;
  }

  function append(address: LocalAddress, row: Row) {
    try { appendFileSync(path(address), JSON.stringify(row) + '\n', { flush: true }); }
    catch (error) { boxes.delete(address); throw error; }
  }

  return {
    put(message: Message) {
      const current = box(message.to);
      if (current.messages.has(message.id)) return false;
      append(message.to, message);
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
          if (message.notice || message.source === 'system') continue;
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
