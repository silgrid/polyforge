import { PfError } from '@polyforge/kernel';
import { SessionHost } from '../host.ts';
import { SessionStore, type Harness, type Session, type SessionInitialOptions } from '../store.ts';
import type { Adapter, ImageAttachment } from '../adapters/types.ts';
import type { EnvPolicy } from '../driver.ts';
import { recordPage } from '../model/index.ts';

export type { Adapter, ImageAttachment, RuntimeInput, Runtime } from '../adapters/types.ts';
export type { Harness, Session } from '../store.ts';
export type { Row, RecordPage } from '../model/index.ts';
export type { Dispatch, EnvPolicy } from '../driver.ts';
export type { StepAccess, Access } from '../access/index.ts';
export { createPiAdapter } from '../adapters/pi.ts';
export { createClaudeAdapter } from '../adapters/claude.ts';
export { ClaudeAccount } from '../claude-account.ts';
export { createHarnesses } from '../harnesses.ts';

export type SessionOptions = {
  state: string;
  workspace: string | (() => string);
  adapters: Record<Harness, Adapter>;
  publish?(topic: `session/${string}`, kind: 'session.row' | 'step.ended', data: Record<string, unknown>): void;
};

type Principal = { readonly kind: string };
type Ref = { id: string };
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy } & SessionInitialOptions;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string };

export function sessions(options: SessionOptions) {
  const store = new SessionStore(options.state);
  const live = new Map<string, SessionHost>();
  function session(id: string) {
    const item = store.sessions.get(id);
    if (!item) throw new PfError('', 'Session not found.');
    return item;
  }
  function active(id: string) {
    const host = live.get(id);
    if (!host) throw new PfError('', 'Session is not running.');
    return host;
  }
  function stop(_principal: Principal, { id }: Ref) {
    const host = live.get(id);
    live.delete(id);
    host?.close();
  }
  async function resume(principal: Principal, { id, profile = { kind: 'interactive' } }: Ref & { profile?: EnvPolicy }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const item = session(id);
    if ((item.dispatch ?? 'interactive') !== profile.kind) throw new PfError('', 'Session profile required.');
    let host = live.get(id);
    if (!host) {
      const adapter = options.adapters[item.harness];
      const driver: Adapter = { ...adapter, start: input => adapter.start(profile.kind === 'interactive'
        ? { ...input, env: profile.env } : { ...input, dispatch: profile }) };
      host = new SessionHost(store, item, driver, item.dispatch ? item.cwd : options.workspace);
      live.set(id, host);
      host.watchExit(() => live.delete(id));
      host.subscribe(event => {
        const topic = `session/${id}` as const;
        options.publish?.(topic, 'session.row', event);
        if (item.dispatch === 'step' && event.type === 'prompt_done') options.publish?.(topic, 'step.ended', { id, ...event });
      }, false);
    }
    try {
      await host.resume();
      signal?.throwIfAborted();
      return { ...item };
    } catch (error) {
      if (live.get(id) === host) stop(principal, { id });
      throw error;
    }
  }
  async function start(principal: Principal, input: Start, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const dispatch = input.profile?.kind === 'interactive' ? undefined : input.profile?.kind;
    const staged = store.stage(input.harness, input.cwd, { requested: input.requested, access: dispatch ? undefined : input.access }, undefined, dispatch);
    try { staged.publish(); } catch (error) { staged.discard(); throw error; }
    try { return await resume(principal, { id: staged.id, profile: input.profile }, signal); }
    catch (error) { store.remove(staged.id); throw error; }
  }
  async function deliver(_principal: Principal, input: Delivery, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const host = active(input.id);
    if (host.status().running) return host.deliver(input.text, input.mode ?? 'followUp', input.images ?? [], input.sendId);
    host.prompt(input.text, input.images, undefined, input.sendId);
  }
  function history(_principal: Principal, { id, tail = 100, before }: Ref & { tail?: number; before?: string }) {
    session(id);
    return recordPage(store.history(id, tail, before));
  }
  return {
    start, deliver, stop, resume, history,
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values(), item => ({ ...item })),
    contextUsage: (_principal: Principal, { id }: Ref) => session(id).contextUsage,
    subscribe: (_principal: Principal, { id }: Ref, listener: (event: Record<string, unknown>) => void) => active(id).subscribe(listener),
    probe: (_principal: Principal, { harness }: { harness: Harness }) => options.adapters[harness].available(),
  };
}
export type Sessions = ReturnType<typeof sessions>;
