import { socket, type Operation } from '@polyforge/contract';
import type { api, RouteRequest } from '@polyforge/contract/host';
import type { Bus } from '@polyforge/events';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import type { Message, createMailbox } from '@polyforge/messaging';
import type { Sessions } from '@polyforge/session/service';
import type { Guard, runTools, ToolInputs, ToolPrincipal } from '../index.ts';
import { ownerPaused, type Connection } from './connect.ts';

/** What the engine's socket rows read off the station's services (apps/station's StationServices satisfies this shape). */
export interface EngineServices {
  mailbox: ReturnType<typeof createMailbox>;
  bus: Bus;
  sessions: Sessions;
  hub(profile: string): { guard: Guard; tools: ReturnType<typeof runTools>; activityRows(): api.MachineLiveJob[] };
  replyOwnerAnswer?(input: { scope: { hub: string; project: string }; mail: Message; text: string }): Promise<{ id: string }> | { id: string };
}

/** What one engine route's handler reads: the Cell's connection, the decoded body and the request. */
export interface EngineCall {
  c: Connection;
  services: EngineServices;
  body: Record<string, unknown>;
  query: URLSearchParams;
  req: RouteRequest;
}

/** The thin HTTP face's row binder (apps/station/src/engine/routes.ts's route()); its call satisfies EngineCall. */
export type EngineBind<R> = (op: Operation, handle: (call: EngineCall) => Promise<unknown> | unknown) => R;

/** The job routes' shared admission: which run the addressed ticket is, the caller's reach into it, and the refusals. */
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
      if (op === socket.postJobsAnswer) {
        throw new PfError('DAEMON-409', `No step agent to wake for ${ref}`, new GoRawJSON(JSON.stringify({ reason: 'WAKE_BY_CLAIM' })));
      }
      if (localOnly && !manual) throw new PfError('DAEMON-404', `No local run for ${ref}`);
      if (op === socket.getJobsOverrides || op === socket.postJobsOverrides || op === socket.getJobsParams || op === socket.getJobsArtifact) {
        throw new PfError('CORE-404', `No local capsule for ${ref}`);
      }
    }
    return handle(call, wi);
  });
}

/** The tool ops' admission: the caller's principal, the run ticket's project and the host's pause and drain refusals. */
export async function toolCall({ req, c, body }: EngineCall): Promise<unknown> {
  const { identity } = req;
  const path = req.path as keyof ToolInputs;
  const principal: ToolPrincipal = identity.kind === 'user' ? { kind: 'user' } : { kind: identity.kind,
    wi: identity.claims.wi, session: identity.claims.session };
  if (path.startsWith('/run/') || path === '/agent/start') {
    if (identity.kind === 'butler' && path === '/agent/start') {
      if (identity.claims.wi) {
        if (body.role !== 'step') throw new PfError('AUTH-403', '票管家只能操作本票');
        if (typeof body.wi === 'string' && body.wi && body.wi !== identity.claims.wi) {
          throw new PfError('AUTH-403', 'Wrong work item');
        }
      } else if (body.role !== 'ticket-butler') {
        throw new PfError('AUTH-403', '项目管家只能拉起票管家');
      }
    }
    if (identity.kind === 'butler' && identity.claims.wi && typeof body.wi === 'string' && body.wi &&
        body.wi.startsWith('wi_') && body.wi !== identity.claims.wi) {
      throw new PfError('AUTH-403', 'Wrong work item');
    }
    let project = body.project;
    if (typeof body.wi === 'string') {
      const run = c.guard.list().find(run => run.wi === body.wi);
      const item = run ? undefined : await c.client.getWorkItem(body.wi);
      project = run?.lane.project ?? item!.project;
      body.wi = run?.wi ?? item!.id;
    }
    if (path === '/run/start' || path === '/agent/start') {
      const continuing = path === '/agent/start' && body.role === 'step' && c.held().some(run => run.wi === body.wi);
      c.admission(String(project), continuing);
    }
    if (identity.kind === 'butler' && project !== identity.claims.project) throw new PfError('AUTH-403', 'Wrong project');
    if (identity.kind === 'butler' && typeof body.wi === 'string' && body.wi && identity.claims.wi && body.wi !== identity.claims.wi) {
      throw new PfError('AUTH-403', 'Wrong work item');
    }
    if (path === '/agent/start' && body.role === 'ticket-butler' && typeof project === 'string') body.project = project;
  }
  const answer = await c.tools.call(principal, path, body as ToolInputs[keyof ToolInputs], req.signal);
  if (path === '/run/start') {
    const run = c.guard.get(String(body.wi));
    c.projects.rowFor(run.lane.project, run.wi)?.driver.watch(run.wi);
    c.projects.rowFor(run.lane.project)?.driver.watch(run.wi);
  }
  return answer;
}

/** The owner's mail ack: deliver the reply and wake the run that is still waiting on its owner. */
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
    // A reply delivers the words but cannot reclaim a released ticket.
    if (run?.awaiting === 'owner' && !ownerPaused(guard, run) && activityRows().some(row => row.wi === wi)) await tools.resume(wi);
  }
}
