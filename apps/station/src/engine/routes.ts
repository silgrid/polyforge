import { modelRef, socket, toolOps, type Operation } from '@polyforge/contract';
import { answerJSON, bindSocket, type Hub, type RouteRequest, type protocol } from '@polyforge/contract/host';
import { topics } from '@polyforge/events';
import type { HubEngine } from '@polyforge/hub/host';
import { readPiModels } from '@polyforge/settings';
import { candidatePicks, type ToolInputs, type ToolPrincipal } from '@polyforge/execution';
import { GoRawJSON, PfError } from '@polyforge/kernel';
import { butlerAddress, type Address, type Content, type LocalAddress, type MailPrincipal } from '@polyforge/messaging';
import { override, overrideView, paramsView } from '@polyforge/workspace';
import { pollEvents } from '../events.ts';
import { record, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';
import { ownerPaused, type Connection } from './connect.ts';
import { readArtifact, remoteWatch, snapshot, transcript } from './watch.ts';

type Context = { services: StationServices; connection(c: Hub): Connection };
type Call = { c: Connection; services: StationServices; body: Data; query: URLSearchParams; req: RouteRequest };
const bad = (message: string) => new PfError('DAEMON-400', message);
function input(body: Uint8Array) {
  if (!body.length) return {};
  try {
    const value = record(JSON.parse(Buffer.from(body).toString()));
    if (value) return value;
  } catch { /* report the same refusal for all malformed bodies */ }
  throw bad('Expected a JSON object');
}
const result = (value: unknown) => answerJSON(200, JSON.stringify(value ?? {}));
function route(op: Operation, handle: (call: Call) => Promise<unknown> | unknown) {
  return bindSocket<Context>(op, 'cell', deps => async req => result(await handle({ c: deps.connection(req.hub!),
    services: deps.services, body: input(req.body), query: new URLSearchParams(req.rawQuery), req })));
}
function ticket(op: Operation, handle: (call: Call, wi: string) => Promise<unknown> | unknown) {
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
async function tool({ req, c, body }: Call) {
  const { identity } = req;
  const path = req.path as keyof ToolInputs;
  const principal: ToolPrincipal = identity.kind === 'user' ? { kind: 'user' } : { kind: identity.kind,
    wi: identity.claims.wi, session: identity.claims.session };
  if (path.startsWith('/run/')) {
    let project = body.project;
    if (typeof body.wi === 'string') {
      const run = c.guard.list().find(run => run.wi === body.wi);
      const item = run ? undefined : await c.client.getWorkItem(body.wi);
      project = run?.lane.project ?? item!.project;
      body.wi = run?.wi ?? item!.id;
    }
    if (path === '/run/start' || path === '/run/step') {
      const continuing = path === '/run/step' && c.held().some(run => run.wi === body.wi);
      c.admission(String(project), continuing);
    }
    if (identity.kind === 'butler' && project !== identity.claims.project) throw new PfError('AUTH-403', 'Wrong project');
  }
  const answer = await c.tools.call(principal, path, body as ToolInputs[keyof ToolInputs], req.signal);
  if (path === '/run/start') {
    const run = c.guard.get(String(body.wi));
    c.projects.rows.get(run.lane.project)?.driver.watch(run.wi);
  }
  return answer;
}
function mail({ req, c, services, body, query }: Call) {
  const who = req.identity;
  const project = who.kind === 'user' ? String(body.project ?? query.get('project') ?? (c.projects.rows.size === 1 ? [...c.projects.rows.keys()][0] : '')) : who.claims.project;
  if (!project || !c.projects.rows.has(project)) throw bad('Expected a mapped project');
  const scope = { hub: c.hub, project };
  const principal: MailPrincipal = who.kind === 'step' ? { kind: 'step', session: who.claims.session! } :
    who.kind === 'butler' ? { kind: 'butler' } : { kind: 'user' };
  const address: LocalAddress = principal.kind === 'step' ? `session:${principal.session}` : principal.kind === 'butler' ? butlerAddress(scope) : 'owner';
  return { address, box: services.mailbox.for(principal, scope), scope };
}
export async function reply(services: StationServices, scope: { hub: string; project: string }, id: string, text?: string) {
  const mail = await services.mailbox.message(scope, id);
  await services.mailbox.for({ kind: 'user' }, scope).ack('owner', id, text);
  const wi = mail?.ref?.wi;
  if (wi && text) {
    const { guard, tools, activityRows } = services.hub(scope.hub);
    const run = guard.list().find(run => run.wi === wi && run.lane.project === scope.project);
    // A reply delivers the words but cannot reclaim a released ticket.
    if (run?.awaiting === 'owner' && !ownerPaused(guard, run) && activityRows().some(row => row.wi === wi)) await tools.resume(wi);
  }
}
export const executionRoutes = [
  ...toolOps.map(op => route(op, tool)),
  bindSocket<Context>(socket.events, 'host', deps => async req => result(await pollEvents(deps.services.bus, new URLSearchParams(req.rawQuery), req.signal))),
  route(socket.msgSend, call => {
    const { address, box, scope } = mail(call);
    const { to, from } = call.body;
    if (from !== undefined && from !== address) throw new PfError('AUTH-403', 'Wrong sender');
    if (typeof to !== 'string') throw bad('Expected message address');
    return box.send(address, to === 'butler' ? butlerAddress(scope) : to as Address, call.body as Content);
  }),
  route(socket.msgInbox, call => {
    const { address, box } = mail(call);
    const target = call.query.get('for');
    if (target && target !== address) throw new PfError('AUTH-403', 'Mailbox out of scope');
    return box.inbox(address, { unread: call.query.get('unread') === 'true', since: call.query.get('since') ?? undefined });
  }),
  route(socket.msgAck, call => {
    const { scope, box, address } = mail(call);
    const { id, reply: text } = call.body;
    if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw bad('Expected id and optional reply');
    return address === 'owner' ? reply(call.services, scope, id, text) : box.ack(address, id, text);
  }),
  route(socket.postStepCall, ({ c, req, body }) => {
    if (req.identity.kind !== 'step') throw new PfError('AUTH-403', 'Expected a step');
    const { wi, session } = req.identity.claims;
    return c.tools.stepCall({ kind: 'step', wi, session }, body as Parameters<typeof c.tools.stepCall>[1], req.signal);
  }),
  route(socket.postJobsClaim, async ({ c, req, body }) => {
    c.admission();
    if (body.models !== undefined && (!Array.isArray(body.models) || !body.models.every(m => typeof m === 'string'))) throw bad('Expected model candidates');
    const result = await c.submit(req.params.wi, body.models as string[] | undefined);
    return body.resume ? { resumed: true, work_item_id: result.work_item_id, deferred: true } : result;
  }),
  route(socket.postJobsAdopt, ({ c, req, body }) => c.claims.adopt(req.params.wi, String(body.bundle))),
  ticket(socket.postJobsAnswer, async ({ c, services, body, req }, wi) => {
    const run = c.guard.get(wi);
    if (typeof body.answer_text !== 'string' || Object.keys(body).some(k => !['answer_text', 'answered_by', 'wake', 'origin'].includes(k))) throw bad('Expected answer_text');
    if (typeof body.answered_by !== 'string' || !body.answered_by.trim()) throw bad('Expected answered_by');
    const released = run.awaiting === 'owner' && !c.claims.sessionID(wi);
    if (released) {
      if (!body.wake) return { status: 'parked', at: '', kind: '', step: run.step, spawn_n: run.round, delivered: false, park: 'parked', wake: 'parked' };
      if (body.wake !== 'parked') throw new PfError('DAEMON-409', 'Expected a parked work item');
      await c.reclaim(wi, req.identity, req.signal);
    } else if (ownerPaused(c.guard, run)) {
      if (!body.wake) return { status: 'parked', at: '', kind: '', step: run.step, spawn_n: run.round, delivered: false, park: 'paused', wake: 'paused' };
      if (body.wake !== 'paused' || !await c.mayAttach(wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    }
    const ack = await services.mailbox.answer({ hub: c.hub, project: run.lane.project }, run, body.answer_text, body.answered_by);
    if (run.status === 'needs_owner' && !released) await c.tools.resume(wi);
    return ack;
  }),
  ticket(socket.postJobsCancel, async ({ c }, wi) => {
    if (c.guard.list().some(run => run.wi === wi)) await c.tools.cancel(wi);
    else await c.client.cancelWorkItem(wi);
    return c.client.getWorkItem(wi);
  }),
  ticket(socket.postJobsPause, async ({ c }, wi) => {
    const manual = c.manual.holds(wi);
    if (manual) await c.manual.pause(wi); else await c.tools.pause(wi);
    return { work_item_id: wi, outcome: manual ? 'session_paused' : 'sealed', status: 'paused' };
  }),
  ticket(socket.postJobsResumePaused, async ({ c }, wi) => {
    if (c.manual.holds(wi)) {
      await c.manual.resume(wi);
      return { resumed: true, work_item_id: wi, outcome: 'session_attached' };
    }
    const run = c.guard.get(wi);
    if (run.awaiting === 'owner' && !c.claims.sessionID(wi)) throw new PfError('DAEMON-409', 'A parked work item requires a new claim');
    if (ownerPaused(c.guard, run) && !await c.mayAttach(wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    if (run.status === 'needs_owner') await c.tools.resume(wi);
    return { resumed: run.status === 'needs_owner', work_item_id: wi, outcome: run.status === 'active' ? 'already_live' : run.status === 'needs_owner' ? 'attached' : 'closed' };
  }),
  ticket(socket.postJobsWrap, async ({ c }, wi) => {
    if (c.manual.holds(wi)) {
      const { slug } = await c.manual.wrap(wi);
      return { work_item_id: wi, slug, outcome: 'session_closed', status: 'done' };
    }
    const { step, round, status } = c.guard.get(wi);
    if (status !== 'done') await c.tools.call({ kind: 'user' }, '/run/decide', { wi, action: 'done', why: 'owner wrap', expect: { step, round } });
    await c.tools.call({ kind: 'user' }, '/run/wrap', { wi });
    return { work_item_id: wi, outcome: 'sealed', status: 'done' };
  }),
  route(socket.postJobsSessionClaim, async ({ c, req, body }) => {
    c.admission();
    const { work_item_id, slug, project, state, claimed_at } = await c.manual.claim(req.params.wi, body.approve === true);
    return { work_item_id, slug, project, state, claimed_at, machine_id: c.machine };
  }),
  ticket(socket.postJobsSessionNote, ({ c, body }, wi) => c.manual.note(wi, body as Parameters<typeof c.manual.note>[1])),
  ticket(socket.getJobsSessionNotes, ({ c }, wi) => c.manual.notes(wi)),
  ticket(socket.postJobsOverrides, async ({ c, req, services, body }, wi) => {
    const request = body as unknown as protocol.OverrideWriteRequest;
    const { cfg } = req.hub as HubEngine;
    const available = request.models && await readPiModels(cfg.harnessRoot || cfg.dataDir);
    // Only the capsule push for this ledger entry counts, not a periodic retry of a previous revision.
    let seq = 0, published = false;
    const stop = services.bus.subscribe([topics.run(c.hub, wi)], null, event => {
      if ('kind' in event && event.kind === 'published' && record(event.data)?.seq === seq) published = true;
    });
    try {
      const result = await c.guard.settings(wi, run => {
        const change = override(run, request);
        if (request.skip != null && c.guard.ledger(wi).some(({ change }) => change.kind === 'step.started' && change.step === request.step)) {
          throw new PfError('DAEMON-409', `Step ${request.step} has already started.`);
        }
        if (request.models) for (const candidate of change.result.step.models!) {
          const pick = candidatePicks(candidate);
          if (!pick || !modelRef(pick.requested.model)) throw bad(`Invalid model candidate: ${candidate}`);
          if (pick.harness === 'pi' && !available?.has(pick.model)) throw bad(`Pi model ${pick.model} is not in step-agent/models.json.`);
        }
        if (run.awaiting === 'owner' && !c.claims.sessionID(wi)) {
          change.result.step.pending = true;
          change.result.note = 'recorded locally for the next claim';
          return { ...change, defer: request.step };
        }
        seq = run.seq + 1;
        return change;
      });
      return { ...result, published };
    } finally { stop(); }
  }),
  ticket(socket.getJobsOverrides, ({ c }, wi) => {
    const run = c.guard.get(wi);
    const pending = c.guard.pendingSettings(run);
    if (!pending) return overrideView(run);
    const view = overrideView({ ...run, settings: pending.settings });
    for (const step of view.steps ?? []) if (pending.steps.includes(step.id)) step.pending = true;
    return view;
  }),
  ticket(socket.getJobsParams, ({ c }, wi) => paramsView(c.guard.get(wi))),
  route(socket.getJobsWatch, async ({ c, req, query }) => {
    const ref = req.params.wi;
    const item = ref.includes('#') ? await c.client.getWorkItem(ref) : undefined;
    const wi = item?.id ?? ref, after = Number(query.get('after'));
    if (c.guard.list().some(run => run.wi === wi)) return snapshot(c.guard, wi, after);
    const local = c.released(wi, after);
    return local.known ? local : remoteWatch(c.client, req.identity, local, after, item);
  }),
  ticket(socket.getJobsArtifact, async ({ c, query }, wi) => {
    const a = await readArtifact(c.root, c.guard, wi, query.get('path') ?? '');
    return { ...a, content: Buffer.from(a.content ?? []).toString('base64') };
  }),
  ticket(socket.getJobsTranscript, ({ c, services, query }, wi) => transcript(c.guard, services.sessions, wi, query)),
  route(socket.postOpsPull, async ({ c, body }) => {
    const rows = [...c.projects.rows.values()].filter(row => !body.project || row.pair.project === body.project);
    if (body.project && !rows.length) throw bad(`this Cell maps no project ${JSON.stringify(body.project)}`);
    await Promise.all(rows.map(row => row.driver.refresh()));
    return { enqueued: [], held: c.held().map(run => run.wi) };
  }),
];
