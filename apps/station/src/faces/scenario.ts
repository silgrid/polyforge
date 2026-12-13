import { laneOps, op, ownerInbox, type LaneFiles, type Operation, type Principal } from '@polyforge/contract';
import { laneRegistry, workflow, type WorkflowOptions } from '@polyforge/workflow';
import { json, readJson, record, requestAborted } from '../http.ts';
import { pageKey } from './http.ts';
import type { PageBindings } from './page.ts';
import { authorize } from '@polyforge/identity';
import { PfError } from '@polyforge/kernel';
import type { Bus } from '@polyforge/events';
import { butlerAddress, localAddress, type Address, type Content, type LocalAddress,
  type MailPrincipal, type Project, type createMailbox } from '@polyforge/messaging';
import { pollEvents } from '../events.ts';

type Caller = Principal & { session?: string; wi?: string };
type Data = Record<string, unknown>;
type Request = { query?: URLSearchParams; body?: Data; signal?: AbortSignal };
type Handler = (caller: Caller, body: Data, query: URLSearchParams, signal?: AbortSignal) => Promise<unknown>;

export interface ScenarioPorts<Input extends object = Data> {
  bus?: Bus;
  workflow?: Omit<WorkflowOptions, 'registry'> & { project: string; hub: Parameters<typeof laneRegistry>[0] };
  mailbox?: { service: ReturnType<typeof createMailbox>; scope: Project };
  tools?: {
    paths: readonly string[];
    bindings: Record<string, (caller: Caller, body: Input, signal: AbortSignal) => Promise<unknown>>;
  };
  toolOps?: readonly Operation[];
}

/** Scenario callers already hold their dispatch identity; the request body cannot supply it. */
export function scenario<Input extends object = Data>({ bus, mailbox, tools, toolOps = [], workflow: selected }: ScenarioPorts<Input>) {
  const mounted = new Map<string, { operation: Operation; handler: Handler }>();
  function bind(operation: Operation, handler: Handler) {
    const key = `${operation.face} ${operation.method} ${operation.path}`;
    if (mounted.has(key)) throw new Error(`Duplicate operation: ${key}`);
    mounted.set(key, { operation, handler });
  }
  if (bus) bind(op('socket', 'GET /events', ['user']), (_, __, query, signal) => pollEvents(bus, query, signal));
  if (mailbox) {
    const { service, scope } = mailbox;
    function box(p: Caller) {
      let principal: MailPrincipal;
      if (p.kind === 'step' && p.session) principal = { kind: 'step', session: p.session };
      else if (p.kind === 'user' || p.kind === 'butler') principal = { kind: p.kind };
      else throw new PfError('AUTH-403', 'Mailbox out of scope.');
      const address: LocalAddress = principal.kind === 'step' ? `session:${principal.session}` :
        principal.kind === 'butler' ? butlerAddress(scope) : 'owner';
      return { address, calls: service.for(principal, scope) };
    }
    function inbox(p: Caller, query: URLSearchParams) {
      const { address, calls } = box(p);
      const target = query.get('for') ?? address;
      if (!localAddress(target)) throw new PfError('CORE-400', 'Invalid mailbox address.');
      return calls.inbox(target, { since: query.get('since') ?? undefined, unread: query.get('unread') === 'true' });
    }
    bind(op('socket', 'POST /msg/send', ['user', 'step', 'butler']), (p, body) => {
      const { address, calls } = box(p);
      if (body.from !== undefined && body.from !== address) throw new PfError('AUTH-403', 'Mailbox out of scope.');
      if (typeof body.to !== 'string') throw new PfError('CORE-400', 'Invalid mailbox address.');
      return calls.send(address, body.to as Address, body as Content);
    });
    bind(op('socket', 'GET /msg/inbox', ['user', 'butler']), (p, _, query) => inbox(p, query));
    function ack(p: Caller, { id, reply }: Data) {
      const { address, calls } = box(p);
      if (typeof id !== 'string' || !id || (reply !== undefined && typeof reply !== 'string')) throw new PfError('CORE-400', 'Expected message id and optional reply.');
      return calls.ack(address, id, reply);
    }
    bind(op('socket', 'POST /msg/ack', ['user', 'butler']), ack);
    bind(ownerInbox.ack, async (_, body) => {
      await ack({ kind: 'user' }, body);
      return { ok: true };
    });
    bind(ownerInbox.list, (_, __, query) => {
      if (query.get('for') !== 'owner') throw new PfError('HTTP-400', 'Expected owner inbox.');
      return inbox({ kind: 'user' }, query);
    });
  }
  if (selected) {
    const { workspace, project, hub, factory, version } = selected;
    const { lanes } = workflow({ workspace, factory, version, registry: laneRegistry(hub, project) });
    function manage(row: Operation, run: (body: Data, query: URLSearchParams) => Promise<unknown>) {
      bind(row, async (_, body, query) => {
        if (query.get('workspace') !== workspace || query.get('project') !== project) throw new PfError('HTTP-403', 'Workspace or project out of scope.');
        return await run(body, query) ?? { ok: true };
      });
    }
    function name(value: unknown) {
      if (typeof value !== 'string' || !value) throw new PfError('HTTP-400', 'Expected lane name.');
      return value;
    }
    manage(laneOps.list, async () => ({ lanes: await lanes.list() }));
    manage(laneOps.read, (_, query) => lanes.read(name(query.get('name'))));
    manage(laneOps.write, body => {
      const files = record(body.files);
      if (!files || Object.values(files).some(v => typeof v !== 'string')) throw new PfError('HTTP-400', 'Expected lane files.');
      return lanes.write(name(body.name), files as LaneFiles);
    });
    manage(laneOps.copy, body => lanes.copy(name(body.name), name(body.target)));
    manage(laneOps.reset, body => lanes.reset(name(body.name)));
    manage(laneOps.publish, body => lanes.publish(name(body.name)));
    manage(laneOps.install, body => {
      if (typeof body.version !== 'number' || !Number.isInteger(body.version)) throw new PfError('HTTP-400', 'Expected lane version.');
      return lanes.install(name(body.name), body.version);
    });
  }
  if (tools) for (const path of tools.paths) {
    const row = toolOps.find(o => o.face === 'socket' && o.method === 'POST' && o.path === path);
    if (!row) throw new Error(`Undeclared tool: ${path}`);
    const handler = tools.bindings[path];
    if (!handler) throw new Error(`Missing tool binding: ${path}`);
    bind(row, (p, body, _, signal) => handler(p, body as Input, signal ?? new AbortController().signal));
  }
  const operations = Array.from(mounted.values(), x => x.operation);
  const pages: PageBindings = {};
  for (const { operation, handler } of mounted.values()) {
    if (operation.face !== 'http') continue;
    pages[pageKey(operation)] = async ({ req, res, principal, url, verify }) => {
      const signal = requestAborted(res);
      const body = operation.method === 'GET' ? {} : await readJson(req);
      verify();
      const result = await handler(principal, body, url.searchParams, signal);
      json(res, 200, result as Data);
    };
  }
  return {
    operations, pages,
    async call(caller: Caller, key: string, { body = {}, query = new URLSearchParams(), signal }: Request = {}) {
      const binding = mounted.get(key);
      if (!binding) throw new PfError('DAEMON-404', key);
      if (!authorize(caller, binding.operation)) throw new PfError('DAEMON-403', key);
      return binding.handler(caller, body, query, signal);
    },
  };
}
