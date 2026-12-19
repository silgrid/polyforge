import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AihubClient } from '@polyforge/hub';
import type { TeamSendRemember } from './team-messages.ts';

export type DirectReplyClient = Pick<AihubClient, 'listMessages'>;
export type DirectReplyEntry = TeamSendRemember & { profile: string };
export type DirectReplyRecord = {
  profile: string; owner: string; recipient: string; agent: string; originalId: string; replyId: string; text: string; at: string;
};
export type DirectReplyOutcome = 'delivered' | 'pending' | 'failed';
type State = { entries: Record<string, DirectReplyEntry>; cursors: Record<string, number>; seen: Record<string, true> };
export interface DirectReplies {
  remember(entry: DirectReplyEntry): Promise<void>;
  attach(profile: string, client: DirectReplyClient): void;
  detach(profile: string): Promise<void>;
  poll(profile?: string): Promise<void>;
}

const empty = (): State => ({ entries: {}, cursors: {}, seen: {} });
const entryKey = (entry: DirectReplyEntry) => JSON.stringify([entry.profile, entry.owner, entry.conversationId, entry.messageId]);
const cursorKey = (profile: string, owner: string, conversationId: string) => JSON.stringify([profile, owner, conversationId]);

export function createDirectReplies(opts: {
  state: string;
  deliver(record: DirectReplyRecord): Promise<DirectReplyOutcome> | DirectReplyOutcome;
  failed?(record: DirectReplyRecord): Promise<void> | void;
  log?(line: string): void;
  intervalMs?: number;
  pageSize?: number;
}): DirectReplies {
  const file = join(opts.state, 'direct-replies.json');
  const pageSize = opts.pageSize ?? 50;
  const clients = new Map<string, DirectReplyClient>();
  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const flights = new Map<string, Promise<void>>();
  function load(): State {
    let text: string;
    try { text = readFileSync(file, 'utf8'); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return empty();
      throw error;
    }
    try {
      const raw = JSON.parse(text) as Partial<State>;
      return {
        entries: raw.entries && typeof raw.entries === 'object' ? raw.entries : {},
        cursors: raw.cursors && typeof raw.cursors === 'object' ? raw.cursors : {},
        seen: raw.seen && typeof raw.seen === 'object' ? raw.seen : {},
      };
    } catch { return empty(); }
  }
  let current = load();
  function save(next: State): void {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, file);
    current = next;
  }
  function setCursor(profile: string, owner: string, conversationId: string, seq: number): void {
    const key = cursorKey(profile, owner, conversationId);
    if ((current.cursors[key] ?? 0) >= seq) return;
    save({ ...current, cursors: { ...current.cursors, [key]: seq } });
  }
  async function pollConversation(profile: string, client: DirectReplyClient, owner: string, conversationId: string,
    entries: DirectReplyEntry[]): Promise<void> {
    const key = cursorKey(profile, owner, conversationId);
    let after = current.cursors[key] ?? Math.min(...entries.map(entry => entry.seq));
    for (;;) {
      after = Math.min(after, current.cursors[key] ?? after);
      const requestedAfter = after;
      const raw = await client.listMessages(conversationId, after, 0, pageSize);
      if (!raw) throw new Error('Missing AIHub response.');
      const lowered = current.cursors[key];
      if (lowered !== undefined && lowered < requestedAfter) { after = lowered; continue; }
      const page = JSON.parse(raw.toString()) as { messages?: unknown[] };
      const rows = Array.isArray(page.messages) ? page.messages : [];
      if (rows.length === 0) break;
      let advanced = false;
      let restart = false;
      for (const value of rows) {
        const row = value as { id?: unknown; seq?: unknown; sender_id?: unknown; reply_to?: unknown; text?: unknown; created_at?: unknown };
        const seq = typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq > after ? row.seq : undefined;
        if (seq === undefined) continue;
        const entry = typeof row.reply_to === 'string' ? Object.values(current.entries).find(candidate =>
          candidate.profile === profile && candidate.owner === owner && candidate.conversationId === conversationId &&
          candidate.messageId === row.reply_to) : undefined;
        let keepCursor = seq;
        if (entry && typeof row.id === 'string' && row.id && row.sender_id === entry.recipient && row.sender_id !== entry.owner &&
            typeof row.text === 'string' && typeof row.created_at === 'string') {
          const seenKey = JSON.stringify([profile, entry.owner, row.id]);
          if (!current.seen[seenKey]) {
            const record: DirectReplyRecord = { profile, owner: entry.owner, recipient: entry.recipient, agent: entry.agent,
              originalId: entry.messageId, replyId: row.id, text: row.text, at: row.created_at };
            const outcome = await opts.deliver(record);
            if (outcome === 'failed') {
              try { await opts.failed?.(record); } catch { /* the local notice is best effort */ }
            }
            const now = current.cursors[key];
            if (now !== undefined && now < after) keepCursor = now;
            save({ ...current, seen: { ...current.seen, [seenKey]: true }, cursors: { ...current.cursors, [key]: keepCursor } });
          } else {
            const now = current.cursors[key];
            if (now !== undefined && now < after) keepCursor = now;
            setCursor(profile, owner, conversationId, keepCursor);
          }
        } else {
          const now = current.cursors[key];
          if (now !== undefined && now < after) keepCursor = now;
          setCursor(profile, owner, conversationId, keepCursor);
        }
        after = keepCursor;
        if (keepCursor < seq) { restart = true; break; }
        advanced = true;
      }
      if (restart) continue;
      if (!advanced || rows.length < pageSize) break;
    }
  }
  async function poll(profile?: string): Promise<void> {
    const profiles = profile === undefined ? [...clients.keys()] : [profile];
    const jobs: Promise<void>[] = [];
    for (const currentProfile of profiles) {
      const client = clients.get(currentProfile);
      if (!client) continue;
      const groups = new Map<string, { owner: string; conversationId: string; entries: DirectReplyEntry[] }>();
      for (const entry of Object.values(current.entries)) {
        if (entry.profile !== currentProfile) continue;
        const key = JSON.stringify([entry.owner, entry.conversationId]);
        const group = groups.get(key) ?? { owner: entry.owner, conversationId: entry.conversationId, entries: [] };
        group.entries.push(entry);
        groups.set(key, group);
      }
      for (const group of groups.values()) {
        const flightKey = `${currentProfile}\0${group.owner}\0${group.conversationId}`;
        let job = flights.get(flightKey);
        if (!job) {
          job = pollConversation(currentProfile, client, group.owner, group.conversationId, group.entries)
            .finally(() => { if (flights.get(flightKey) === job) flights.delete(flightKey); });
          flights.set(flightKey, job);
        }
        jobs.push(job);
      }
    }
    await Promise.all(jobs);
  }
  return {
    async remember(entry: DirectReplyEntry): Promise<void> {
      const key = entryKey(entry);
      const cKey = cursorKey(entry.profile, entry.owner, entry.conversationId);
      const previous = current.cursors[cKey];
      save({
        ...current,
        entries: { ...current.entries, [key]: { ...entry } },
        cursors: { ...current.cursors, [cKey]: previous === undefined ? entry.seq : Math.min(previous, entry.seq) },
      });
    },
    attach(profile, client) {
      clients.set(profile, client);
      if (!timers.has(profile)) {
        const timer = setInterval(() => {
          void poll(profile).catch(error => opts.log?.(`direct replies: ${error instanceof Error ? error.message : String(error)}`));
        }, opts.intervalMs ?? 15_000);
        timer.unref?.();
        timers.set(profile, timer);
      }
      void poll(profile).catch(error => opts.log?.(`direct replies: ${error instanceof Error ? error.message : String(error)}`));
    },
    async detach(profile) {
      clearInterval(timers.get(profile));
      timers.delete(profile);
      clients.delete(profile);
      const pending = [...flights.entries()].filter(([key]) => key.startsWith(`${profile}\0`)).map(([, job]) => job);
      await Promise.allSettled(pending);
    },
    poll,
  };
}
