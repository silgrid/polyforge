import { PfError } from '@polyforge/kernel';
import { SessionHost } from './src/host.ts';
import { SessionStore, type Harness, type Session, type SessionInitialOptions } from './src/store.ts';
import type { Adapter, ImageAttachment } from './src/adapters/types.ts';
import type { Dispatch, EnvPolicy } from './src/driver.ts';
import { watchTurn, type TurnLimits, type WatchEvent } from './src/service/watch.ts';
import { StreamParser } from './src/parse/index.ts';
import { recordPage } from './src/model/index.ts';

export type { Adapter, ImageAttachment, RuntimeInput, Runtime } from './src/adapters/types.ts';
export type { Harness, Session } from './src/store.ts';
export type { Row, RecordPage } from './src/model/index.ts';
export type { Dispatch, EnvPolicy } from './src/driver.ts';
export type { StepAccess, Access } from './src/access/index.ts';
export { createPiAdapter } from './src/adapters/pi.ts';
export { createClaudeAdapter } from './src/adapters/claude.ts';
export { ClaudeAccount } from './src/claude-account.ts';
export { createHarnesses } from './src/harnesses.ts';

export type SessionOptions = {
  state: string;
  workspace: string | (() => string);
  adapters: Record<Harness, Adapter>;
  limits?: TurnLimits;
  publish?(topic: `session/${string}`, kind: 'session.row' | 'step.ended' | WatchEvent, data: Record<string, unknown>): void;
};

type Principal = { readonly kind: string };
type Ref = { id: string };
export type Start = { harness: Harness; cwd: string; profile?: EnvPolicy } & SessionInitialOptions;
export type Delivery = Ref & { text: string; images?: readonly ImageAttachment[]; mode?: 'steer' | 'followUp'; sendId?: string };

export type Task = Pick<Start, 'harness' | 'cwd' | 'requested'> & Omit<Dispatch, 'kind'> & { text: string; maxTokens?: number };

function settled(event: Record<string, unknown>) {
  return event.type === 'prompt_done' || event.type === 'agent_settled';
}

export function sessions(options: SessionOptions) {
  const store = new SessionStore(options.state);
  const live = new Map<string, SessionHost>();
  const tasks = new Map<string, { usage: StreamParser; cap: number; finish(): void }>();
  const watches = new Map<string, ReturnType<typeof watchTurn>>();
  function clearWatch(id: string) {
    watches.get(id)?.close();
    watches.delete(id);
  }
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
    clearWatch(id);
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
        ? { ...input, env: profile.env } : { ...input, dispatch: profile, onRecord(line) {
          watches.get(id)?.feed(line);
          const task = tasks.get(id);
          if (!task) return;
          task.usage.feed(line);
          if (task.cap > 0 && task.usage.tokens() >= task.cap) task.finish();
        } }) };
      host = new SessionHost(store, item, driver, item.dispatch ? item.cwd : options.workspace);
      live.set(id, host);
      host.watchExit(() => {
        clearWatch(id);
        live.delete(id);
      });
      host.subscribe(event => {
        const topic = `session/${id}` as const;
        options.publish?.(topic, 'session.row', event);
        if (item.dispatch === 'step' && settled(event)) {
          clearWatch(id);
          options.publish?.(topic, 'step.ended', { id, ...event });
        }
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
    const item = session(input.id);
    host.prompt(input.text, input.images, undefined, input.sendId);
    if (item.dispatch === 'step' && host.status().running) {
      watches.set(item.id, watchTurn(item.harness, options.limits ?? {}, (event, cause) => {
        options.publish?.(`session/${item.id}`, event, { id: item.id, cause });
      }));
    }
  }
  function history(_principal: Principal, { id, tail = 100, before }: Ref & { tail?: number; before?: string }) {
    session(id);
    return recordPage(store.history(id, tail, before));
  }
  async function run(principal: Principal, input: Task, signal?: AbortSignal) {
    const { harness, cwd, requested, text, maxTokens = 0, ...launch } = input;
    const { id } = await start(principal, { harness, cwd, requested, profile: { kind: 'task', ...launch } }, signal);
    const done = Promise.withResolvers<void>();
    const usage = new StreamParser(harness);
    tasks.set(id, { usage, cap: maxTokens, finish: done.resolve });
    let failure: string | undefined;
    const abort = () => done.reject(signal?.reason);
    try {
      active(id).subscribe(event => {
        if (event.type === 'prompt_error') failure = String(event.errorMessage);
        if (settled(event)) {
          if (failure || event.aborted) done.reject(new PfError('', failure ?? 'Task aborted.'));
          else done.resolve();
        }
      });
      signal?.addEventListener('abort', abort, { once: true });
      await deliver(principal, { id, text }, signal);
      await done.promise;
      const tokens = usage.tokens();
      return { text: usage.text(), tokens, tokenCapped: maxTokens > 0 && tokens >= maxTokens, usage: session(id).usageStats };
    } finally {
      tasks.delete(id);
      signal?.removeEventListener('abort', abort);
      stop(principal, { id });
      store.remove(id);
    }
  }
  return {
    start, deliver, stop, resume, history, tasks: { run },
    list: (_principal: Principal): Session[] => Array.from(store.sessions.values(), item => ({ ...item })),
    contextUsage: (_principal: Principal, { id }: Ref) => session(id).contextUsage,
    subscribe: (_principal: Principal, { id }: Ref, listener: (event: Record<string, unknown>) => void) => active(id).subscribe(listener),
    probe: (_principal: Principal, { harness }: { harness: Harness }) => options.adapters[harness].available(),
  };
}
export type Sessions = ReturnType<typeof sessions>;
