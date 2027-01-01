import { socket, type Operation } from '@polyforge/contract';
import type { api, RouteRequest } from '@polyforge/contract/host';
import type { Bus } from '@polyforge/events';
import { PfError } from '@polyforge/kernel';
import type { Message, createMailbox } from '@polyforge/messaging';
import type { Sessions } from '@polyforge/session/host';
import type { Guard, Run, runTools, ToolInputs, ToolPrincipal } from '../index.ts';
import { ownerPaused } from './card-facts.ts';
import type { Connection } from './connect.ts';

export interface EngineServices {
  mailbox: ReturnType<typeof createMailbox>;
  bus: Bus;
  sessions: Sessions;
  hub(profile: string): { guard: Guard; tools: ReturnType<typeof runTools>; activityRows(): api.MachineLiveJob[];
    parkOf?(run: Run): 'parked' | 'paused' | undefined; answerWaiting?(wi: string, text: string): Promise<{ id: string } | undefined>;
    inTurn?<T>(wi: string, act: () => Promise<T>): Promise<T> };
  replyOwnerAnswer?(input: { scope: { hub: string; project: string }; mail: Message; text: string }): Promise<{ id: string }> | { id: string };
}

export interface EngineCall {
  c: Connection;
  services: EngineServices;
  body: Record<string, unknown>;
  query: URLSearchParams;
  req: RouteRequest;
}

export type EngineBind<R> = (op: Operation, handle: (call: EngineCall) => Promise<unknown> | unknown) => R;

export function jobTicket<R>(op: Operation, route: EngineBind<R>, handle: (call: EngineCall, wi: string) => Promise<unknown> | unknown) {
  return route(op, async call => {
    const { c, req } = call;
    const ref = req.params.wi;
    const local = c.guard.list().find(run => run.wi === ref || run.lane.slug === ref);
    const manual = c.manual.list().find(row => row.work_item_id === ref || row.slug === ref);
    const localOnly = op === socket.postJobsPause || op === socket.postJobsResumePaused || op === socket.postJobsWrap;
    if (localOnly && ref.startsWith('wi_') && !local && !manual) throw new PfError('DAEMON-404', `No local run for ${ref}`);
    const item = local || manual ? undefined : await c.client.getWorkItem(ref);
    const project = local?.lane.project ?? manual?.project ?? item!.project;
    if (req.identity.kind === 'butler' && project !== req.identity.claims.project) throw new PfError('AUTH-403', 'Wrong project');
    if (op === socket.postJobsAnswer || op === socket.postJobsResumePaused) {
      c.admission(project, local?.status === 'active');
      if (local?.status === 'needs_owner' && local.awaiting === null) throw new PfError('DAEMON-409', 'A fresh claim is required after replanning');
    }
    const wi = local?.wi ?? manual?.work_item_id ?? item!.id;
    if (req.identity.kind === 'butler' && req.identity.claims.wi && wi !== req.identity.claims.wi) {
      throw new PfError('AUTH-403', 'Wrong work item');
    }
    if (!local && !c.guard.list().some(run => run.wi === wi)) {
      if (localOnly && !manual) throw new PfError('DAEMON-404', `No local run for ${ref}`);
      if (op === socket.getJobsOverrides || op === socket.postJobsOverrides || op === socket.getJobsParams || op === socket.getJobsArtifact) {
        throw new PfError('CORE-404', `No local capsule for ${ref}`);
      }
    }
    return handle(call, wi);
  });
}

export async function toolCall({ req, c, body }: EngineCall): Promise<unknown> {
  const { identity } = req;
  const path = req.path as keyof ToolInputs;
  const principal: ToolPrincipal = identity.kind === 'user' ? { kind: 'user' } : { kind: identity.kind,
    wi: identity.claims.wi, session: identity.claims.session };
  if (path.startsWith('/run/') || path === '/agent/start') {
    let project = body.project;
    if (typeof body.wi === 'string') {
      const run = c.guard.list().find(run => run.wi === body.wi);
      const item = run ? undefined : await c.client.getWorkItem(body.wi);
      project = run?.lane.project ?? item!.project;
      body.wi = run?.wi ?? item!.id;
    }
    if (path === '/agent/start' || path === '/run/sync' || path === '/run/publish' || path === '/run/merge') {
      const continuing = c.held().some(run => run.wi === body.wi);
      c.admission(String(project), continuing);
    }
    if (identity.kind === 'butler' && project !== identity.claims.project) throw new PfError('AUTH-403', 'Wrong project');
    if (identity.kind === 'butler' && typeof body.wi === 'string' && body.wi && identity.claims.wi && body.wi !== identity.claims.wi) {
      throw new PfError('AUTH-403', 'Wrong work item');
    }
  }
  return c.tools.call(principal, path, body as ToolInputs[keyof ToolInputs], req.signal);
}

export async function answerOwnerMail(services: EngineServices, scope: { hub: string; project: string }, mail: Message,
  text: string | undefined, parked?: (run: Run, text: string) => Promise<unknown> | unknown) {
  const { guard, parkOf, inTurn } = services.hub(scope.hub);
  const wi = mail.to === 'owner' && !mail.read && text !== undefined ? mail.ref?.wi : undefined;
  const run = wi ? guard.list().find(row => row.wi === wi) : undefined;
  const reply = () => ownerReply(services, scope, mail.id, text);
  if (run && parkOf?.(run)) return parked ? parked(run, text!) : reply();
  return run && inTurn ? inTurn(run.wi, reply) : reply();
}

export async function answerOwnerLetter(services: EngineServices, scope: { hub: string; project: string }, mail: Message, text?: string) {
  return answerOwnerMail(services, scope, mail, text, (run, words) => services.hub(scope.hub).answerWaiting!(run.wi, words));
}

/** AIHub names a question by its id alone. */
export async function answerQuestion(services: EngineServices, hub: string, id: string, text: string): Promise<unknown> {
  const mail = services.mailbox.ownerInbox().find(row => row.id === id && row.hub === hub);
  if (!mail?.project || !mail.ref?.wi) throw new PfError('CORE-404', `Unknown question ${id}`);
  const scope = { hub, project: mail.project };
  const newest = (await services.mailbox.questions(scope, mail.ref.wi)).at(-1);
  if (!mail.read && newest?.id !== id) throw new PfError('CORE-409', 'The ticket has asked something else since');
  return answerOwnerLetter(services, scope, mail, text);
}

const invalidAckText = (text: unknown) => typeof text !== 'string' || !text.trim() || text.includes('\0');

export async function ownerReply(services: EngineServices, scope: { hub: string; project: string }, id: string, text?: string) {
  if (text !== undefined && invalidAckText(text)) throw new PfError('CORE-400', 'Invalid message text.');
  const ownerBox = services.mailbox.for({ kind: 'user' }, scope);
  const mail = (await ownerBox.inbox('owner')).find(row => row.id === id && row.to === 'owner' &&
    row.hub === scope.hub && row.project === scope.project && row.from !== 'owner' &&
    row.source !== 'system' && !row.notice && row.ref?.wi !== undefined);
  const fresh = mail !== undefined && !mail.read;
  const formal = fresh && text !== undefined && services.replyOwnerAnswer !== undefined;
  if (formal) {
    await services.replyOwnerAnswer!({ scope, mail: mail!, text: text! });
    await ownerBox.ack('owner', id);
  } else await ownerBox.ack('owner', id, text);
  const wi = mail?.ref?.wi;
  if (fresh && wi && text) {
    const { guard, tools, activityRows } = services.hub(scope.hub);
    const run = guard.list().find(run => run.wi === wi && run.lane.project === scope.project);
    if (run?.awaiting === 'owner' && !ownerPaused(guard, run) && activityRows().some(row => row.wi === wi)) await tools.resume(wi);
  }
}
