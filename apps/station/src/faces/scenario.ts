import {
  laneOps, op, ownerInbox, pageAutomations, pageEvents, pageLocal, pageRuns, socket, TICKET_LANE_FIELDS,
  type Operation, type Principal,
} from '@polyforge/contract';
import type { Automations, EventStore } from '@polyforge/automation/host';
import { LaneError, readScriptProgress, readScriptRecordLog, workflow, type Guard, type LaneRoots } from '@polyforge/workflow/host';
import { json, readJson, requestAborted } from '../http.ts';
import { pageKey } from './http.ts';
import type { PageBindings } from './page.ts';
import { LaneRequestError, laneAnswer, laneErrorCode, laneErrorStatus, parseLaneBody } from './lane-requests.ts';
import { authorize } from '@polyforge/identity';
import { PfError, failure } from '@polyforge/kernel';
import type { Bus } from '@polyforge/events';
import { butlerAddress, createDirectory, localAddress, type Content, type LocalAddress,
  type MailPrincipal, type Project, type createMailbox } from '@polyforge/messaging';
import { localAction, localFilter, localList } from '@polyforge/messaging/host';
import { scenarioLocalContext } from '../local.ts';
import { pollEvents } from '../events.ts';

type Caller = Principal & { session?: string; wi?: string };
type Data = Record<string, unknown>;
type Request = { query?: URLSearchParams; body?: Data; signal?: AbortSignal; params?: Readonly<Record<string, string>> };
type Handler = (caller: Caller, body: Data, query: URLSearchParams, signal?: AbortSignal,
  params?: Readonly<Record<string, string>>) => Promise<unknown>;

export interface ScenarioPorts<Input extends object = Data> {
  bus?: Bus;
  events?: EventStore;
  automations?: Automations;
  workflow?: LaneRoots;
  guard?: Pick<Guard, 'get' | 'ledger' | 'dir'>;
  mailbox?: { service: ReturnType<typeof createMailbox>; scope: Project };
  tools?: {
    paths: readonly string[];
    bindings: Record<string, (caller: Caller, body: Input, signal: AbortSignal) => Promise<unknown>>;
  };
  toolOps?: readonly Operation[];
}

function bindHostSockets(
  bind: (operation: Operation, handler: Handler) => void,
  { bus, events, automations, guard }: Pick<ScenarioPorts, 'bus' | 'events' | 'automations' | 'guard'>,
): void {
  bindScriptProgress(bind, guard);
  if (bus) bind(op('socket', 'GET /events', ['user']), (_, __, query, signal) => pollEvents(bus, query, signal));
  if (events) {
    bind(socket.eventSend, async (_, body) => events.send({
      topic: typeof body.topic === 'string' ? body.topic : undefined,
      id: typeof body.id === 'string' ? body.id : '',
      title: typeof body.title === 'string' ? body.title : '',
      ...(Object.hasOwn(body, 'data') && { data: body.data }),
    }));
    bind(pageEvents.list, async (_, __, query) => {
      const topic = query.get('topic') ?? undefined;
      const automationId = query.get('automationId') ?? undefined;
      return {
        events: events.list({
          ...(topic !== undefined && { topic }),
          ...(automationId !== undefined && { automationId }),
        }),
      };
    });
    bind(pageEvents.retry, async (_, __, ___, ____, params = {}) => {
      const eventId = params.id ?? '';
      const listenerId = params.listener ?? '';
      const delivery = events.get(eventId)?.deliveries.find(row => row.listenerId === listenerId);
      if (!delivery) {
        throw failure(404, '找不到这条投递。', { ok: false, outcome: 'refused' });
      }
      if (!events.retryDelivery(eventId, listenerId)) {
        throw failure(409, '正在处理，不用再送。', { ok: false, outcome: 'refused' });
      }
      return { ok: true };
    });
  }
  if (!automations) return;
  bind(pageAutomations.read, async () => automations.read());
  bind(pageAutomations.write, async (p, body) => automations.change(p, body));
  bind(pageAutomations.detail, async (_, __, ___, ____, params = {}) => automations.detail(params.id ?? ''));
  bind(pageAutomations.versions, async (_, __, ___, ____, params = {}) => automations.versions(params.id ?? ''));
  bind(pageAutomations.runOutput, async (_, __, ___, ____, params = {}) => automations.readRun(params.id ?? '', params.runId ?? ''));
  bind(pageAutomations.events, async (_, __, query) => automations.listEvents({
    topic: query.get('topic') ?? undefined,
    automationId: query.get('automationId') ?? undefined,
    ...(query.has('limit') && { limit: Number(query.get('limit')) }),
  }));
}

function bindScriptProgress(
  bind: (operation: Operation, handler: Handler) => void,
  guard?: Pick<Guard, 'get' | 'ledger' | 'dir'>,
): void {
  if (!guard) return;
  bind(pageRuns.script, async (_p, _body, query, _signal, params = {}) => {
    const wi = params.wi ?? '';
    let run: ReturnType<Guard['get']>;
    try { run = guard.get(wi); } catch { throw failure(404, `Run not open: ${wi}`); }
    const step = query.get('step') ?? '';
    if (!step) throw failure(400, 'Expected step');
    const dir = guard.dir(run.wi);
    const ledger = guard.ledger(run.wi);
    const recordId = query.get('record') ?? undefined;
    const value = recordId
      ? readScriptRecordLog(dir, run, ledger, step, recordId)
      : readScriptProgress(dir, run, ledger, step);
    if (!value) throw failure(404, recordId ? 'Unknown script record' : 'Unknown script step');
    return value;
  });
}

export function scenario<Input extends object = Data>({ mailbox, tools, toolOps = [], workflow: selected, ...host }: ScenarioPorts<Input>) {
  const mounted = new Map<string, { operation: Operation; handler: Handler }>();
  function bind(operation: Operation, handler: Handler) {
    const key = `${operation.face} ${operation.method} ${operation.path}`;
    if (mounted.has(key)) throw new Error(`Duplicate operation: ${key}`);
    mounted.set(key, { operation, handler });
  }
  bindHostSockets(bind, host);
  if (mailbox) {
    const { service, scope } = mailbox;
    const local = { directory: createDirectory({}), mailbox: service };
    const context = (p: Caller) => scenarioLocalContext(scope, p);
    for (const [operation, action] of [
      [socket.agentSelf, 'self'], [socket.agentList, 'list'], [socket.agentShow, 'show'],
      [socket.msgLocalSend, 'send'], [socket.msgLocalReply, 'reply'], [socket.msgLocalInbox, 'inbox'], [socket.msgLocalStatus, 'status'],
      [pageLocal.agents, 'agents'], [pageLocal.show, 'show'],
    ] as const) {
      bind(operation, async (p, body, query) => {
        const result = action === 'agents'
          ? { self: await localAction(local, context(p), 'self'), agents: localList(local, context(p), localFilter(query)) }
          : localAction(local, context(p), action, { body, query });
        return result;
      });
    }
    function box(p: Caller) {
      let principal: MailPrincipal;
      if (p.kind === 'step' && p.session) principal = { kind: 'step', session: p.session };
      else if (p.kind === 'user') principal = { kind: 'user' };
      else if (p.kind === 'butler') principal = { kind: 'butler', ...(p.wi && { wi: p.wi }) };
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
    bind(op('socket', 'POST /msg/send', ['user', 'step', 'butler']), async (p, body) => {
      const { address, calls } = box(p);
      if (body.from !== undefined && body.from !== address && !(p.kind === 'user' && body.from === 'user:owner@localhost')) {
        throw new PfError('AUTH-403', 'Mailbox out of scope.');
      }
      if (typeof body.to !== 'string') throw new PfError('CORE-400', 'Invalid mailbox address.');
      if (p.kind === 'user') {
        if (body.to === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
        const sent = await service.local({ kind: 'user' }).send({
          to: body.to, text: String(body.text ?? ''), ...(body.ref ? { ref: body.ref as Content['ref'] } : {}),
          ...(body.options ? { options: body.options as Content['options'] } : {}), scope });
        return { id: sent.id };
      }
      const content = body as Content;
      return calls.send(address, body.to as LocalAddress, p.wi && !content.ref?.wi ? { ...content, ref: { ...content.ref, wi: p.wi } } : content);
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
    const { lanes } = workflow({ ...selected, fields: TICKET_LANE_FIELDS });
    function name(value: unknown) {
      if (typeof value !== 'string' || !value) throw new PfError('HTTP-400', 'Expected lane name.');
      return value;
    }
    for (const row of Object.values(laneOps)) {
      if (row === laneOps.ensureSession || row === laneOps.sessions) continue;
      bind(row, async (_, body, query, _signal, params = {}) => {
        const payload = () => {
          try { return parseLaneBody(row, body); } catch (error) {
            if (error instanceof LaneRequestError) throw failure(400, error.message, row.method !== 'GET' ? { ok: false, outcome: 'refused' } : undefined);
            throw error;
          }
        };
        try {
          return await laneAnswer(row, {
            lanes, payload, name, copyId: params.id ?? '', query,
          });
        } catch (error) {
          if (error instanceof LaneRequestError) throw failure(400, error.message);
          if (error instanceof LaneError) {
            const status = laneErrorStatus(error.code);
            throw failure(status, error.message, { code: laneErrorCode(error.code),
              ...(row.method !== 'GET' ? { ok: false, outcome: 'refused' } : {}) });
          }
          throw error;
        }
      });
    }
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
    pages[pageKey(operation)] = async ({ req, res, principal, url, verify, origin, params }) => {
      const signal = requestAborted(res);
      const read = operation.method === 'GET' || operation.method === 'HEAD';
      const emptyDelete = operation.method === 'DELETE' && req.headers['content-type'] === undefined
        && !Number(req.headers['content-length'] ?? 0);
      const body = read || emptyDelete ? {} : await readJson(req);
      verify();
      if (!read && req.headers.origin !== origin.origin) {
        throw failure(403, '需要主机页面发起的请求（Origin）。', { ok: false, outcome: 'refused' });
      }
      const result = await handler(principal, body, url.searchParams, signal, params);
      json(res, 200, (result ?? { ok: true }) as Data);
    };
  }
  return {
    operations, pages,
    async call(caller: Caller, key: string, { body = {}, query = new URLSearchParams(), signal, params }: Request = {}) {
      const binding = mounted.get(key);
      if (!binding) throw new PfError('DAEMON-404', key);
      if (!authorize(caller, binding.operation)) throw new PfError('DAEMON-403', key);
      return binding.handler(caller, body, query, signal, params);
    },
  };
}
