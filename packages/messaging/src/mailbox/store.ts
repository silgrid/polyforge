import { appendFileSync, mkdirSync, readdirSync, readFileSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { localAddress, type LocalAddress, type Message, type Query } from './model.ts';

export function mailboxStore(state: string) {
  const dir = join(state, 'mailbox');
  mkdirSync(dir, { recursive: true });
  const path = (address: LocalAddress) => join(dir, encodeURIComponent(address) + '.jsonl');
  const boxes = new Map<LocalAddress, Map<string, Message>>();

  function box(address: LocalAddress) {
    const cached = boxes.get(address);
    if (cached) return cached;
    const messages = new Map<string, Message>();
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
      const row: Message | { ack: string } = JSON.parse(line);
      if ('ack' in row) messages.get(row.ack)!.read = true;
      else messages.set(row.id, row);
    }
    boxes.set(address, messages);
    return messages;
  }

  function append(address: LocalAddress, row: Message | { ack: string }) {
    try { appendFileSync(path(address), JSON.stringify(row) + '\n', { flush: true }); }
    catch (error) { boxes.delete(address); throw error; }
  }

  return {
    put(message: Message) {
      const messages = box(message.to);
      if (messages.has(message.id)) return false;
      append(message.to, message);
      messages.set(message.id, structuredClone(message));
      return true;
    },
    get(address: LocalAddress, id: string) { return box(address).get(id); },
    find(id: string, hub: string, project?: string) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith('.jsonl')) continue;
        const address = decodeURIComponent(file.slice(0, -6));
        if (!localAddress(address)) continue;
        const msg = box(address).get(id);
        if (msg?.hub === hub && (project === undefined || msg.project === project)) return structuredClone(msg);
      }
    },
    ack(address: LocalAddress, id: string) {
      const msg = box(address).get(id);
      if (!msg || msg.read) return false;
      append(address, { ack: id });
      msg.read = true;
      return true;
    },
    inbox(address: LocalAddress, { since, unread }: Query = {}) {
      const rows = [...box(address).values()];
      const start = since ? rows.findIndex(m => m.id === since) + 1 : 0;
      return structuredClone(rows.slice(start).filter(m => !unread || !m.read));
    },
  };
}
