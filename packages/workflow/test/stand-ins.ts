import type { RunOptions, SessionOptions } from '@polyforge/workflow/host';

type Butlers = SessionOptions['sessions']['store']['sessions'];
type Steps = NonNullable<RunOptions['sessions']>;
type Listener = { topics: string[]; on(event: object): void };
export type Turn = { session: string; text: string; end(): void };
export type Kept = { calls: string[]; texts: Map<string, string>; butlers: Butlers; opened: number; long: boolean };
export const kept = (): Kept => ({ calls: [], texts: new Map(), butlers: new Map(), opened: 0, long: false });

export async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 2))) {
    const value = read();
    if (value) return value;
  }
  throw new Error('waited too long');
}

export function fakeHost(on: Kept) {
  let dead = false, seq = 0;
  const note = (call: string) => { if (!dead) on.calls.push(call); };
  const listeners = new Set<Listener>();
  const bus = { epoch: 'e', snapshotOf() {},
    publish(topic: string, kind: string, data: unknown) {
      const event = { epoch: 'e', seq: ++seq, at: '', topic, kind, data };
      note(kind);
      for (const { topics, on } of [...listeners]) if (topics.includes(topic)) queueMicrotask(() => on(event));
      return event;
    },
    subscribe(topics: readonly string[], _: unknown, on: (event: never) => void) {
      const row: Listener = { topics: [...topics], on: event => on(event as never) };
      listeners.add(row);
      return () => { listeners.delete(row); };
    } };
  const steps: Steps = {
    async start(_, { profile }) { const session = `s${++on.opened}`; note(`start ${profile.env.PF_STEP} ${session}`); return { id: session }; },
    async resume(_, { id: session, profile }) { note(`resume ${profile.env.PF_STEP} ${session}`); return { id: session }; },
    async deliver(_, { id: session, text }) { on.texts.set(session, text); },
    stop(_, { id: session }) { note(`stop ${session}`); },
    promote(session) { note(`promote ${session}`); },
  };
  const turns: Turn[] = [];
  const hosts: SessionOptions['sessions']['hosts'] = new Map();
  type Lifecycle = { prepare(): Promise<{ handbooks?: string; handover?: string } | undefined>; consumed(): boolean; ended(round: { id: string }): unknown };
  const lifecycles = new Map<string, Lifecycle>();
  const host = (session: string) => hosts.set(session, { watchExit: () => () => {}, status: () => ({ running: false }) });
  const butlers: SessionOptions['sessions'] = { hosts,
    store: { sessions: on.butlers, update(session, patch) { Object.assign(session, patch); } },
    async start(_, input) {
      const row = { id: `b${on.butlers.size + 1}`, kind: 'butler', harness: input.harness, cwd: input.cwd, butler: input.butler };
      on.butlers.set(row.id, row);
      host(row.id);
      lifecycles.set(row.id, input.lifecycle);
      note(`butler ${row.id}`);
      return row;
    },
    async resume(_, input) { host(input.id); if (input.lifecycle) lifecycles.set(input.id, input.lifecycle); note(`butler again ${input.id}`); return on.butlers.get(input.id)!; },
    async turn(_, { id: session, text }) {
      const lifecycle = lifecycles.get(session)!, before = await lifecycle.prepare();
      lifecycle.consumed();
      await new Promise<void>(end => turns.push({ session, text: [before?.handbooks, before?.handover, text].filter(Boolean).join('\n'), end }));
      await lifecycle.ended({ id: session });
    },
    stop(_, { id: session }) { hosts.delete(session); }, contextUsage: () => undefined, tooLong: () => on.long, hasAccess: () => true, async writeNote() { on.long = false; return 'Half done.'; },
  };
  return { bus, steps, butlers, turns, note, get dead() { return dead; },
    die() { dead = true; listeners.clear(); for (const { end } of turns) end(); } };
}
