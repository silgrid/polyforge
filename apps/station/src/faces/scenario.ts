import { op, type Operation, type Principal } from '@polyforge/contract';
import { authorize } from '@polyforge/identity';
import { PfError } from '@polyforge/kernel';

type Caller = Principal & { session?: string; wi?: string };
type Data = Record<string, unknown>;
type Request = { query?: URLSearchParams; body?: Data; signal?: AbortSignal };
type Handler = (caller: Caller, body: Data, query: URLSearchParams, signal?: AbortSignal) => Promise<unknown>;

export interface ScenarioPorts {
  events?: (query: URLSearchParams, signal?: AbortSignal) => Promise<unknown>;
  mailbox?: {
    send(caller: Caller, body: Data): Promise<unknown>;
    inbox(caller: Caller, query: URLSearchParams): Promise<unknown>;
    ack(caller: Caller, body: Data): Promise<unknown>;
  };
  tools?: {
    paths: readonly string[];
    call(caller: Caller, path: string, body: Data, signal?: AbortSignal): Promise<unknown>;
  };
  toolOps?: readonly Operation[];
}

/** Scenario callers already hold their dispatch identity; the request body cannot supply it. */
export function scenario({ events, mailbox, tools, toolOps = [] }: ScenarioPorts) {
  const mounted = new Map<string, { operation: Operation; handler: Handler }>();
  function bind(operation: Operation, handler: Handler) {
    const key = `${operation.face} ${operation.method} ${operation.path}`;
    if (mounted.has(key)) throw new Error(`Duplicate operation: ${key}`);
    mounted.set(key, { operation, handler });
  }
  if (events) bind(op('socket', 'GET /events', ['user']), (_, __, query, signal) => events(query, signal));
  if (mailbox) {
    bind(op('socket', 'POST /msg/send', ['user', 'step', 'butler']), (p, body) => mailbox.send(p, body));
    bind(op('socket', 'GET /msg/inbox', ['user', 'butler']), (p, _, query) => mailbox.inbox(p, query));
    bind(op('socket', 'POST /msg/ack', ['user', 'butler']), (p, body) => mailbox.ack(p, body));
    bind(op('http', 'GET /api/inbox', ['user', 'device']), (_, __, query) => {
      if (query.get('for') !== 'owner') throw new PfError('HTTP-400', 'Expected owner inbox.');
      return mailbox.inbox({ kind: 'user' }, query);
    });
  }
  if (tools) for (const path of tools.paths) {
    const row = toolOps.find(o => o.face === 'socket' && o.method === 'POST' && o.path === path);
    if (!row) throw new Error(`Undeclared tool: ${path}`);
    bind(row, (p, body, _, signal) => tools.call(p, path, body, signal));
  }
  return {
    operations: Array.from(mounted.values(), x => x.operation),
    async call(caller: Caller, key: string, { body = {}, query = new URLSearchParams(), signal }: Request = {}) {
      const binding = mounted.get(key);
      if (!binding) throw new PfError('DAEMON-404', key);
      if (!authorize(caller, binding.operation)) throw new PfError('DAEMON-403', key);
      return binding.handler(caller, body, query, signal);
    },
  };
}
