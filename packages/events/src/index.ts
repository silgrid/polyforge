export type Cursor = { epoch: string; seq: number };
export type Event = Cursor & { topic: string; kind: string; at: string; data: unknown };
export type Reset = Cursor & { reset: true; snapshot: Record<string, unknown> };
export type Message = Event | Reset;
export type Snapshot = (topic: string) => Promise<unknown>;

export type LibraryTopicKind = 'workflow' | 'agent' | 'skill' | 'automation';

export const topics = {
  wi: (hub: string, project: string) => `wi/${hub}/${project}`,
  run: (hub: string, wi: string) => `run/${hub}/${wi}`,
  session: (id: string) => `session/${id}`,
  mailbox: (address: string) => `mailbox/${address}`,
  butler: (hub: string, project: string) => `butler/${hub}/${project}`,
  drafts: 'drafts',
  automations: 'automations',
  library: (kind: LibraryTopicKind) => `library/${kind}`,
  host: 'host',
  hub: (name: string) => `hub/${name}`,
} as const;

export interface Bus {
  readonly epoch: string;
  publish(topic: string, kind: string, data: unknown): Event;
  subscribe(topics: readonly string[], since: Cursor | null, on: (message: Message) => void,
    onError?: (error: unknown) => void): () => void;
  snapshotOf(prefix: string, read: Snapshot): void;
}

const capacity = 10_000;

export function createBus(): Bus {
  const epoch = crypto.randomUUID();
  const ring = new Array<Event>(capacity);
  const sources = new Map<string, Snapshot>();
  const listeners = new Set<() => void>();
  let head = 0;

  async function snapshot(topic: string) {
    let key = topic;
    while (!sources.has(key) && key.includes('/')) key = key.slice(0, key.lastIndexOf('/'));
    const read = sources.get(key);
    return [topic, read ? await read(topic) : null] as const;
  }

  return {
    epoch,
    snapshotOf(prefix, read) {
      sources.set(prefix.replace(/\/$/, ''), read);
    },
    publish(topic, kind, data) {
      const event = { epoch, seq: ++head, topic, kind, at: new Date().toISOString(), data };
      ring[head % capacity] = event;
      for (const drain of listeners) drain();
      return event;
    },
    subscribe(topics, since, on, onError = console.error) {
      const selected = new Set(topics);
      let seq = since?.epoch === epoch ? since.seq : -1;
      let busy = false;
      const stop = () => { listeners.delete(drain); };
      function fail(error: unknown) {
        if (!listeners.has(drain)) return;
        stop();
        onError(error);
      }
      async function reset() {
        // Read from the cut before the I/O: a concurrent write may be seen twice, but never lost.
        seq = head;
        const entries = await Promise.all([...selected].map(snapshot));
        if (!listeners.has(drain)) return;
        on({ reset: true, epoch, seq, snapshot: Object.fromEntries(entries) });
        busy = false;
        drain();
      }
      function drain() {
        if (busy) return;
        busy = true;
        try {
          while (listeners.has(drain) && seq !== head) {
            if (seq < 0 || seq > head || head - seq > capacity) {
              void reset().catch(fail);
              return;
            }
            const event = ring[++seq % capacity];
            if (selected.has(event.topic)) on(event);
          }
        } catch (error) { fail(error); }
        busy = false;
      }
      listeners.add(drain);
      drain();
      return stop;
    },
  };
}
