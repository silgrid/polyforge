import type { Writable } from 'node:stream';

/** Pi silently keeps one queued steer while it is idle: when the child settles, take it back with `clear_queue` and prompt with it. */

export type RpcPhase =
  | 'starting'
  | 'running'
  | 'settling'
  | 'finishing'
  | 'ended';

export type RpcEvent = Record<string, unknown>;

export class SteerRefused extends Error {
  readonly code: 'ended';
  constructor(message = 'The subagent has finished; its steering queue is closed.') {
    super(message);
    this.code = 'ended';
  }
}

export interface RpcChildOptions {
  stdin: Writable;
  prompt: string;
  onEvent(event: RpcEvent): void;
  onSessionFile?(path: string): void;
  onFailure?(message: string): void;
  onPhase?(phase: RpcPhase): void;
  abortWaitMs?: number;
}

export interface RpcChild {
  readonly phase: RpcPhase;
  line(line: string): void;
  steer(message: string): Promise<'queued'>;
  abort(waitMs?: number): Promise<void>;
  exited(): void;
}

export const ABORT_WAIT_MS = 2_000;

type Waiter = { resolve(value: 'queued'): void; reject(error: Error): void };

export function createRpcChild(options: RpcChildOptions): RpcChild {
  const { stdin } = options;
  let phase: RpcPhase = 'starting';
  let stopping = false;
  let next = 0;
  const responses = new Map<string, (response: RpcEvent) => void>();
  let held: { text: string; waiter: Waiter }[] = [];
  let settledWaiters: (() => void)[] = [];

  const setPhase = (value: RpcPhase) => {
    if (phase === value) return;
    phase = value;
    options.onPhase?.(value);
  };

  function send(command: RpcEvent, onResponse?: (response: RpcEvent) => void): void {
    const id = `pf-${++next}`;
    if (stdin.writableEnded || stdin.destroyed) {
      onResponse?.({ type: 'response', id, success: false, error: 'The subagent is gone.' });
      return;
    }
    responses.set(id, onResponse ?? (() => {}));
    stdin.write(`${JSON.stringify({ ...command, id })}\n`);
  }

  function finish(): void {
    if (phase === 'finishing' || phase === 'ended') return;
    setPhase('finishing');
    for (const { waiter } of held) waiter.reject(new SteerRefused());
    held = [];
    stdin.end();
  }

  function fail(message: string): void {
    if (phase === 'ended') return;
    options.onFailure?.(message);
    finish();
  }

  const errorOf = (response: RpcEvent, what: string) =>
    `${what} was refused by the subagent: ${typeof response.error === 'string' ? response.error : 'no reason given'}`;

  function prompt(message: string, waiting: Waiter[]): void {
    setPhase('starting');
    send({ type: 'prompt', message }, response => {
      if (response.success !== true) {
        for (const waiter of waiting) waiter.reject(new SteerRefused());
        return fail(errorOf(response, 'The prompt'));
      }
      for (const waiter of waiting) waiter.resolve('queued');
      if (phase !== 'starting') return;
      const data = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : {};
      if (data.disposition === 'handled') {
        setPhase('running');
        return settled();
      }
      setPhase('running');
      const pending = held;
      held = [];
      for (const { text, waiter } of pending) sendSteer(text, waiter);
    });
  }

  function sendSteer(text: string, waiter: Waiter): void {
    send({ type: 'steer', message: text }, response => {
      if (response.success === true) waiter.resolve('queued');
      else waiter.reject(new SteerRefused(errorOf(response, 'The steer')));
    });
  }

  function settled(): void {
    const waiters = settledWaiters;
    settledWaiters = [];
    for (const wake of waiters) wake();
    if (stopping) return finish();
    setPhase('settling');
    send({ type: 'clear_queue' }, response => {
      if (phase !== 'settling') return;
      const data = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : {};
      const queued = Array.isArray(data.steering) ? data.steering.filter((item): item is string => typeof item === 'string') : [];
      const pending = held;
      held = [];
      const texts = [...queued, ...pending.map(item => item.text)];
      if (stopping || !texts.length) {
        for (const { waiter } of pending) waiter.reject(new SteerRefused());
        return finish();
      }
      prompt(texts.join('\n\n'), pending.map(item => item.waiter));
    });
  }

  send({ type: 'set_steering_mode', mode: 'all' }, response => {
    if (response.success !== true) fail(errorOf(response, 'set_steering_mode'));
  });
  send({ type: 'get_state' }, response => {
    const data = response.data && typeof response.data === 'object' ? response.data as Record<string, unknown> : undefined;
    if (response.success === true && typeof data?.sessionFile === 'string') options.onSessionFile?.(data.sessionFile);
  });
  prompt(options.prompt, []);

  return {
    get phase() { return phase; },

    line(line) {
      let event: RpcEvent;
      try {
        event = JSON.parse(line) as RpcEvent;
      } catch {
        return;
      }
      if (!event || typeof event !== 'object') return;
      if (event.type === 'response' && typeof event.id === 'string' && responses.has(event.id)) {
        const handle = responses.get(event.id)!;
        responses.delete(event.id);
        handle(event);
        return;
      }
      options.onEvent(event);
      if (event.type === 'agent_settled' && (phase === 'running' || stopping)) settled();
    },

    steer(message) {
      return new Promise<'queued'>((resolve, reject) => {
        const waiter = { resolve, reject };
        if (stopping || phase === 'finishing' || phase === 'ended') return reject(new SteerRefused());
        if (phase === 'running') return sendSteer(message, waiter);
        held.push({ text: message, waiter });
      });
    },

    async abort(waitMs) {
      if (phase === 'finishing' || phase === 'ended') return;
      if (!stopping) {
        stopping = true;
        for (const { waiter } of held) waiter.reject(new SteerRefused());
        held = [];
        // Taken back first: `abort` would otherwise go on with what is queued.
        send({ type: 'clear_queue' });
        send({ type: 'abort' });
        if (phase === 'settling') finish();
      }
      const timeout = waitMs ?? options.abortWaitMs ?? ABORT_WAIT_MS;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, timeout);
        settledWaiters.push(() => { clearTimeout(timer); resolve(); });
      });
      finish();
    },

    exited() {
      setPhase('ended');
      for (const { waiter } of held) waiter.reject(new SteerRefused());
      held = [];
      for (const handle of responses.values()) handle({ type: 'response', success: false, error: 'The subagent exited.' });
      responses.clear();
      for (const wake of settledWaiters) wake();
      settledWaiters = [];
    },
  };
}
