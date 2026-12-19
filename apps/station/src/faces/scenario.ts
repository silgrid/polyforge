import { laneOps, op, ownerInbox, pageLocal, socket, type LaneChatInput, type LaneDraftOpen, type LaneDraftUpdate, type LaneFiles, type Operation, type Principal } from '@polyforge/contract';
import { LaneError, laneRegistry, workflow, type WorkflowOptions } from '@polyforge/workflow';
import { createDraftService, type DraftChatPort } from '@polyforge/workflow';
import { json, readJson, requestAborted } from '../http.ts';
import { pageKey } from './http.ts';
import type { PageBindings } from './page.ts';
import { LaneRequestError, catalogQuery, laneErrorCode, laneErrorStatus, parseLaneBody, parseLaneQuery } from './lane-requests.ts';
import { authorize } from '@polyforge/identity';
import { PfError, failure } from '@polyforge/kernel';
import type { Bus } from '@polyforge/events';
import { butlerAddress, createDirectory, localAddress, type Address, type Content, type LocalAddress,
  type MailPrincipal, type Project, type createMailbox } from '@polyforge/messaging';
import {
  localFilter, localInbox, localList, localReply, localSelf, localSend, localShow, localStatus, scenarioLocalContext,
} from '../local.ts';
import { pollEvents } from '../events.ts';

type Caller = Principal & { session?: string; wi?: string };
type Data = Record<string, unknown>;
type Request = { query?: URLSearchParams; body?: Data; signal?: AbortSignal; params?: Readonly<Record<string, string>> };
type Handler = (caller: Caller, body: Data, query: URLSearchParams, signal?: AbortSignal,
  params?: Readonly<Record<string, string>>) => Promise<unknown>;

export interface ScenarioPorts<Input extends object = Data> {
  bus?: Bus;
  workflow?: Omit<WorkflowOptions, 'registry'> & { project: string; hub: Parameters<typeof laneRegistry>[0]; profile?: string };
  state?: string;
  chat?: DraftChatPort;
  drafts?: ReturnType<typeof createDraftService>;
  mailbox?: { service: ReturnType<typeof createMailbox>; scope: Project };
  tools?: {
    paths: readonly string[];
    bindings: Record<string, (caller: Caller, body: Input, signal: AbortSignal) => Promise<unknown>>;
  };
  toolOps?: readonly Operation[];
}

/** Scenario callers already hold their dispatch identity; the request body cannot supply it. */
export function scenario<Input extends object = Data>({ bus, mailbox, tools, toolOps = [], workflow: selected, state, chat, drafts }: ScenarioPorts<Input>) {
  const mounted = new Map<string, { operation: Operation; handler: Handler }>();
  function bind(operation: Operation, handler: Handler) {
    const key = `${operation.face} ${operation.method} ${operation.path}`;
    if (mounted.has(key)) throw new Error(`Duplicate operation: ${key}`);
    mounted.set(key, { operation, handler });
  }
  if (bus) bind(op('socket', 'GET /events', ['user']), (_, __, query, signal) => pollEvents(bus, query, signal));
  if (mailbox) {
    const { service, scope } = mailbox;
    const local = { directory: createDirectory({}), mailbox: service };
    const context = (p: Caller) => scenarioLocalContext(scope, p);
    const showInput = (query: URLSearchParams) => ({
      ...(query.get('to') !== null && { to: query.get('to')! }),
      ...(query.get('member') !== null && { member: query.get('member')! }),
      ...(query.get('channel') !== null && { channel: query.get('channel')! }),
    });
    bind(socket.agentSelf, async p => localSelf(local, context(p)));
    bind(socket.agentList, async (p, _, query) => localList(local, context(p), localFilter(query)));
    bind(socket.agentShow, async (p, _, query) => localShow(local, context(p), showInput(query)));
    bind(socket.msgLocalSend, (p, body) => localSend(local, context(p), body));
    bind(socket.msgLocalReply, (p, body) => localReply(local, context(p), body));
    bind(socket.msgLocalInbox, (p, _, query) => localInbox(local, context(p), {
      ...(query.get('since') && { since: query.get('since')! }), ...(query.get('unread') === 'true' && { unread: true }),
    }));
    bind(socket.msgLocalStatus, (p, _, query) => localStatus(local, context(p), query.get('id') ?? undefined));
    bind(pageLocal.agents, async p => ({ self: localSelf(local, context(p)), agents: localList(local, context(p), {}) }));
    bind(pageLocal.show, async (p, _, query) => localShow(local, context(p), showInput(query)));
    bind(pageLocal.inbox, async (p, _, query) => ({ messages: await localInbox(local, context(p), {
      ...(query.get('since') && { since: query.get('since')! }), ...(query.get('unread') === 'true' && { unread: true }),
    }) }));
    bind(pageLocal.send, (p, body) => localSend(local, context(p), body));
    bind(pageLocal.reply, (p, body) => localReply(local, context(p), body));
    bind(pageLocal.status, (p, _, query) => localStatus(local, context(p), query.get('id') ?? undefined));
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
    const { workspace, project, hub, factory, version, profile: selectedProfile } = selected;
    const { lanes } = workflow({ workspace, factory, version, registry: laneRegistry(hub, project) });
    const draftService = drafts ?? (state ? createDraftService({ stateDir: state, factory, version, chat }) : undefined);
    function name(value: unknown) {
      if (typeof value !== 'string' || !value) throw new PfError('HTTP-400', 'Expected lane name.');
      return value;
    }
    function requireDrafts() {
      if (!draftService) throw new LaneError('lane-unavailable', '草稿服务不可用（未配置状态目录）');
      return draftService;
    }
    for (const row of Object.values(laneOps)) {
      bind(row, async (_, body, query, signal = new AbortController().signal, params = {}) => {
        let laneQuery: ReturnType<typeof parseLaneQuery>;
        try { laneQuery = parseLaneQuery(query); } catch (error) {
          if (error instanceof LaneRequestError) throw failure(400, error.message, row.method !== 'GET' ? { ok: false, outcome: 'refused' } : undefined);
          throw error;
        }
        if (laneQuery.workspace !== workspace || laneQuery.project !== project
            || (selectedProfile !== undefined && laneQuery.profile !== undefined && laneQuery.profile !== selectedProfile)) {
          throw new PfError('HTTP-403', 'Workspace or project out of scope.');
        }
        const payload = () => {
          try { return parseLaneBody(row, body, query); } catch (error) {
            if (error instanceof LaneRequestError) throw failure(400, error.message, row.method !== 'GET' ? { ok: false, outcome: 'refused' } : undefined);
            throw error;
          }
        };
        const scope = { workspace, project, profile: laneQuery.profile ?? selectedProfile ?? '' };
        try {
          switch (row) {
            case laneOps.list: return { lanes: await lanes.list() };
            case laneOps.read: return await lanes.read(name(query.get('name')));
            case laneOps.seeds: return { seeds: await lanes.seeds() };
            case laneOps.catalog: {
              const detail = catalogQuery(query);
              if (!detail) return { lanes: await lanes.catalog() };
              const catalog = lanes as typeof lanes & { catalogRead(name: string, version: number): Promise<unknown> };
              return { detail: await catalog.catalogRead(detail.name, detail.version) };
            }
            case laneOps.write: {
              const p = payload();
              await lanes.write(name(p.name), p.files as LaneFiles, p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {});
              return { ok: true };
            }
            case laneOps.remove: {
              const p = payload();
              await lanes.remove(name(p.name), { ifHash: name(p.ifHash) });
              return { ok: true };
            }
            case laneOps.publish: return await lanes.publish(name(payload().name));
            case laneOps.install: {
              const p = payload();
              return await lanes.install(name(p.name), p.version as number);
            }
            case laneOps.installBuiltin: {
              const p = payload();
              return await lanes.installBuiltin(name(p.name), {
                seedHash: name(p.seedHash), expect: p.expect as 'installed' | 'absent',
                ...(p.ifHash !== undefined ? { ifHash: name(p.ifHash) } : {}),
              });
            }
            case laneOps.drafts: return { drafts: await requireDrafts().list(scope) };
            case laneOps.openDraft: return await requireDrafts().open(scope, payload() as unknown as LaneDraftOpen);
            case laneOps.readDraft: return await requireDrafts().read(scope, params.id ?? '');
            case laneOps.writeDraft:
              return await requireDrafts().update(scope, params.id ?? '', payload() as unknown as LaneDraftUpdate & { ifRevision: number });
            case laneOps.deleteDraft:
              await requireDrafts().discard(scope, params.id ?? '', payload() as { ifRevision?: number });
              return { ok: true };
            case laneOps.saveDraft:
              return await requireDrafts().save(scope, params.id ?? '', payload() as { ifRevision: number });
            case laneOps.applyProposal:
              return await requireDrafts().apply(scope, params.id ?? '', payload() as { ifRevision: number; proposalId: string });
            case laneOps.chatDraft:
              return await requireDrafts().chat(scope, params.id ?? '', payload() as unknown as LaneChatInput, signal);
          }
        } catch (error) {
          if (error instanceof LaneRequestError) throw failure(400, error.message);
          if (error instanceof LaneError) {
            const status = laneErrorStatus(error.code, row === laneOps.install ? 502 : 503);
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
