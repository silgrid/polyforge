import { candidatePicks, canonicalAgentAddress, modelRef, parseAddress, socket, toolOps, type LaneHeader, type Operation } from '@polyforge/contract';
import { answerJSON, bindSocket, type Hub, type RouteRequest, type protocol } from '@polyforge/contract/host';
import { topics } from '@polyforge/events';
import type { HubEngine } from '@polyforge/hub/host';
import { readPiModels } from '@polyforge/settings';
import { jobTicket, openParkDoor, ownerPaused, ownerReply, readArtifact, remoteWatch, snapshot, toolCall,
  transcript, type Connection } from '@polyforge/execution';
import { PfError } from '@polyforge/kernel';
import { agyStepRefusal } from '@polyforge/session/service';
import { butlerAddress, type Address, type Content, type LocalAddress, type MailPrincipal, type Project } from '@polyforge/messaging';
import { AgentInviteNotice } from '@polyforge/messaging/station';
import { override, overrideView, paramsView } from '@polyforge/workspace';
import { pollEvents } from '../events.ts';
import { formalParty, localAction, stationLocalContext, stationSessionID, type LocalServices } from '../local.ts';
import { record, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';

type Context = { services: StationServices; connection(c: Hub): Connection };
type Call = { c: Connection; services: StationServices; body: Data; query: URLSearchParams; req: RouteRequest };
type HostCall = Omit<Call, 'c'>;
const localServices = (services: StationServices): LocalServices => ({ directory: services.directory, mailbox: services.mailbox,
  machines: cell => {
    const connection = services.hubs.get(cell ?? 'default') ?? (cell ? undefined : services.hubs.size === 1 ? [...services.hubs.values()][0] : undefined);
    return connection ? [connection.machine] : [];
  } });
function hostRoute(op: Operation, handle: (call: HostCall) => Promise<unknown> | unknown) {
  return bindSocket<Context>(op, 'host', deps => async req => result(await handle({ services: deps.services,
    body: input(req.body), query: new URLSearchParams(req.rawQuery), req })));
}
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
function requestedProject({ c, body, query }: Call): string {
  return String(body.project ?? query.get('project') ?? (c.projects.rows.size === 1 ? [...c.projects.rows.keys()][0] : ''));
}
function optionalScope(call: Call): Project | undefined {
  const project = requestedProject(call);
  if (!project) return undefined;
  if (!call.c.projects.rows.has(project)) throw bad('Expected a mapped project');
  return { hub: call.c.hub, project };
}
type MailContext = { kind: 'step' | 'butler' | 'user' | 'agent'; address: LocalAddress; scope?: Project;
  principal?: MailPrincipal; session?: string; wi?: string };
type MailCall = MailContext;
function mail(call: Call): MailContext {
  const { req, c, services, body, query } = call;
  const who = req.identity;
  if (who.kind === 'user') {
    const id = stationSessionID(services, req.headers);
    if (id !== undefined) {
      const scope = optionalScope(call) ?? (() => {
        const project = c.projectOf(id);
        return project && c.projects.rows.has(project) ? { hub: c.hub, project } : undefined;
      })();
      return { kind: 'agent' as const, address: `session:${id}` as LocalAddress, session: id, scope };
    }
    const scope = optionalScope(call);
    return { kind: 'user' as const, address: 'owner' as LocalAddress, scope };
  }
  const project = String(who.claims.project ?? '');
  if (!project || !c.projects.rows.has(project)) throw bad('Expected a mapped project');
  const scope = { hub: c.hub, project };
  const party = formalParty(scope, who.kind as 'step' | 'butler', who.claims.session, who.claims.wi || undefined);
  if (who.kind === 'step' && who.claims.session) {
    const view = c.guard.view(who.claims.session);
    if (!view) throw new PfError('AUTH-403', 'Step dispatch is not active.');
    const fixed = c.memberMailbox?.fixedStep?.(who.claims.session);
    if (fixed) party.address = fixed;
  }
  return { kind: who.kind as 'step' | 'butler', address: party.address, scope, principal: party.principal, session: who.claims.session,
    ...(party.wi && { wi: party.wi }) };
}
function hubUserId(value: string): string | undefined {
  const parsed = parseAddress(value);
  if (parsed?.kind === 'user') return parsed.domain === 'aihub' ? parsed.id : undefined;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) ? value : undefined;
}
function formalBox(call: Call, ctx: MailContext) {
  if (!ctx.scope) throw bad('Expected a mapped project');
  const principal: MailPrincipal = ctx.kind === 'step' ? { kind: 'step', session: ctx.session! } :
    ctx.kind === 'butler' ? { kind: 'butler', ...(ctx.wi && { wi: ctx.wi }) } : { kind: 'user' };
  return { address: ctx.address, scope: ctx.scope, box: call.services.mailbox.for(principal, ctx.scope) };
}
export const executionRoutes = [
  ...toolOps.map(op => route(op, toolCall)),
  bindSocket<Context>(socket.events, 'host', deps => async req => result(await pollEvents(deps.services.bus, new URLSearchParams(req.rawQuery), req.signal))),
  ...([
    [socket.agentSelf, 'self'], [socket.agentList, 'list'], [socket.agentShow, 'show'],
    [socket.msgLocalSend, 'send'], [socket.msgLocalReply, 'reply'], [socket.msgLocalInbox, 'inbox'], [socket.msgLocalStatus, 'status'],
  ] as const).map(([op, action]) => hostRoute(op, ({ services, body, query, req }) =>
    localAction(localServices(services), stationLocalContext(services, req.identity, req.headers), action, { body, query }))),
  route(socket.msgSend, async call => {
    const ctx = mail(call);
    const { to, from } = call.body;
    if (typeof to !== 'string') throw bad('Expected message address');
    if (from !== undefined && from !== ctx.address && !(ctx.kind === 'user' && from === 'user:owner@localhost')) {
      throw new PfError('AUTH-403', 'Wrong sender');
    }
    const claims = call.req.identity.kind === 'user' ? undefined : call.req.identity.claims;
    const named = (call.body as Content).ref?.wi ?? claims?.wi;
    // A letter names its ticket by id or slug.
    const run = named ? call.c.guard.list().find(row => row.wi === named || row.lane.slug === named) : undefined;
    const about = run?.wi ?? named;
    const content: Content = { ...call.body as Content, ...(about && { ref: { ...(call.body as Content).ref, wi: about } }) };
    if (ctx.kind === 'step' || ctx.kind === 'butler') {
      const { address, box, scope } = formalBox(call, ctx);
      if (ctx.kind === 'butler' && ctx.session && (to === 'butler' || to === butlerAddress(scope))) {
        // From its session: another ticket's butler answers that session, not the address all butlers share.
        const { id, to: taker } = await call.services.mailbox.local({ kind: 'butler', address: `session:${ctx.session}`, generation: claims!.spawnN }).send({
          to: butlerAddress(scope), text: content.text, ref: content.ref, scope });
        return { id, to: taker };
      }
      return box.send(address, to === 'butler' ? butlerAddress(scope) : to as Address, content);
    }
    let target = to;
    if (to === 'butler') {
      // The ticket a person or a session names says which project's butler, whatever project they write from.
      if (run && call.c.projects.rows.has(run.lane.project)) ctx.scope = { hub: call.c.hub, project: run.lane.project };
      if (!ctx.scope) throw bad('Expected a mapped project');
      target = butlerAddress(ctx.scope);
    }
    if (ctx.kind === 'agent') {
      const teamTo = to === 'owner' || to === 'user:owner@localhost' || /^(?:agent:|butler:|session:)/.test(target) ? undefined : hubUserId(to);
      if (teamTo !== undefined) {
        if (!call.services.teamSend) throw new PfError('HTTP-503', '团队消息服务未启用。');
        if (typeof content.text !== 'string' || !content.text.trim()) throw new PfError('CORE-400', 'Invalid message text.');
        const project = typeof call.body.project === 'string' ? call.body.project : '';
        if (project && !call.c.projects.rows.has(project)) throw bad('Expected a mapped project');
        const projects = project ? [project] : [...call.c.projects.rows.keys()];
        const text = `${content.text}\n\n${AgentInviteNotice}`;
        const result = await call.services.teamSend({ profile: call.c.hub, verify: () => {}, resolve: async () => ({ cwd: call.c.root, projects }),
          key: globalThis.crypto.randomUUID(), session: ctx.session!, agent: canonicalAgentAddress(ctx.session!), body: { to: teamTo, text } }) as
          { message?: { id?: unknown }; conversationId?: unknown; warning?: unknown };
        if (typeof result?.message?.id !== 'string') throw new PfError('HTTP-502', 'Invalid team message receipt.');
        return { id: result.message.id, conversation_id: typeof result.conversationId === 'string' ? result.conversationId : '',
          ...(typeof result.warning === 'string' && { warning: result.warning }) };
      }
      const sent = await call.services.mailbox.local({ kind: 'agent', address: ctx.address }).send({
        to: target, text: content.text, ...(content.ref && { ref: content.ref }),
        ...(content.options && { options: content.options }), ...(ctx.scope && { scope: ctx.scope }), cell: call.c.hub });
      return { id: sent.id, to: sent.to };
    }
    if (to === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
    const sent = await call.services.mailbox.local({ kind: 'user' }).send({
      to: target, text: content.text, ...(content.ref && { ref: content.ref }),
      ...(content.options && { options: content.options }), ...(ctx.scope && { scope: ctx.scope }), cell: call.c.hub });
    return { id: sent.id, to: sent.to };
  }),
  route(socket.msgInbox, call => {
    const ctx = mail(call);
    const target = call.query.get('for');
    const query = { unread: call.query.get('unread') === 'true', since: call.query.get('since') ?? undefined };
    if (ctx.kind === 'agent') {
      if (target && target !== ctx.address) throw new PfError('AUTH-403', 'Mailbox out of scope');
      return call.services.mailbox.local({ kind: 'agent', address: ctx.address }).inbox(query);
    }
    if (ctx.kind === 'user' && !call.query.get('project') && !target) {
      return call.services.mailbox.local({ kind: 'user' }).inbox(query);
    }
    const { address, box } = formalBox(call, ctx);
    if (target && target !== address) throw new PfError('AUTH-403', 'Mailbox out of scope');
    return box.inbox(address, query);
  }),
  route(socket.msgAck, async call => {
    const ctx = mail(call);
    const { id, reply: text } = call.body;
    if (typeof id !== 'string' || (text !== undefined && typeof text !== 'string')) throw bad('Expected id and optional reply');
    if (ctx.kind === 'agent') {
      const box = call.services.mailbox.local({ kind: 'agent', address: ctx.address });
      return typeof text === 'string' ? box.reply(id, { text }) : box.read(id).then(() => ({}));
    }
    if (ctx.kind === 'user') {
      if (ctx.scope) {
        const found = await call.services.mailbox.message(ctx.scope, id);
        if (found) return ownerReply(call.services, ctx.scope, id, text);
      }
      const box = call.services.mailbox.local({ kind: 'user' });
      return typeof text === 'string' ? box.reply(id, { text }) : box.read(id).then(() => ({}));
    }
    const { scope, box, address } = formalBox(call, ctx);
    return address === 'owner' ? ownerReply(call.services, scope, id, text) : box.ack(address, id, text);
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
  jobTicket(socket.postJobsAnswer, route, async ({ c, body }, wi) => {
    if (typeof body.answer_text !== 'string' || Object.keys(body).some(k => !['answer_text', 'answered_by', 'wake', 'origin'].includes(k))) throw bad('Expected answer_text');
    if (typeof body.answered_by !== 'string' || !body.answered_by.trim()) throw bad('Expected answered_by');
    if (!c.guard.list().some(run => run.wi === wi)) return c.answerMore(wi, body.answer_text, body.answered_by);
    const run = c.guard.get(wi);
    const park = c.parkOf(run);
    if (park && !body.wake) return { status: 'parked', at: '', kind: '', step: run.step, spawn_n: run.round, delivered: false, park, wake: park };
    if (park === 'parked' && body.wake !== park) throw new PfError('DAEMON-409', 'Expected a parked work item');
    if (park === 'paused' && body.wake !== park) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    return c.answer(run, body.answer_text, body.answered_by);
  }),
  jobTicket(socket.postJobsCancel, route, async ({ c }, wi) => {
    if (c.guard.list().some(run => run.wi === wi)) await c.tools.cancel(wi);
    else {
      await c.client.cancelWorkItem(wi);
      c.claims.forget(wi);
      c.starts.cancel(wi);
    }
    return c.client.getWorkItem(wi);
  }),
  jobTicket(socket.postJobsPause, route, async ({ c }, wi) => {
    const manual = c.manual.holds(wi);
    if (manual) await c.manual.pause(wi); else await c.tools.pause(wi);
    return { work_item_id: wi, outcome: manual ? 'session_paused' : 'sealed', status: 'paused' };
  }),
  jobTicket(socket.postJobsResumePaused, route, async ({ c }, wi) => {
    if (c.manual.holds(wi)) {
      await c.manual.resume(wi);
      return { resumed: true, work_item_id: wi, outcome: 'session_attached' };
    }
    const run = c.guard.get(wi);
    if (run.awaiting === 'owner' && !c.claims.sessionID(wi)) throw new PfError('DAEMON-409', 'A parked work item requires a new claim');
    if (ownerPaused(c.guard, run)) {
      await openParkDoor({ hub: c.client }, wi, 'paused', false);
      if (!await c.mayAttach(wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    }
    if (run.status === 'needs_owner') await c.tools.resume(wi);
    return { resumed: run.status === 'needs_owner', work_item_id: wi, outcome: run.status === 'active' ? 'already_live' : run.status === 'needs_owner' ? 'attached' : 'closed' };
  }),
  jobTicket(socket.postJobsWrap, route, async ({ c }, wi) => {
    if (c.manual.holds(wi)) {
      const { slug } = await c.manual.wrap(wi);
      return { work_item_id: wi, slug, outcome: 'session_closed', status: 'done' };
    }
    await c.tools.ownerWrap(wi);
    return { work_item_id: wi, outcome: 'sealed', status: 'done' };
  }),
  route(socket.postJobsSessionClaim, async ({ c, req, body }) => {
    c.admission();
    const { work_item_id, slug, project, state, claimed_at } = await c.manual.claim(req.params.wi, body.approve === true);
    return { work_item_id, slug, project, state, claimed_at, machine_id: c.machine };
  }),
  jobTicket(socket.postJobsSessionNote, route, ({ c, body }, wi) => c.manual.note(wi, body as Parameters<typeof c.manual.note>[1])),
  jobTicket(socket.getJobsSessionNotes, route, ({ c }, wi) => c.manual.notes(wi)),
  jobTicket(socket.postJobsOverrides, route, async ({ c, req, services, body }, wi) => {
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
          const spec = (run.lane.header as LaneHeader | undefined)?.steps?.find(step => step.id === request.step);
          const refusal = pick.harness === 'antigravity' ? agyStepRefusal(spec?.access as Parameters<typeof agyStepRefusal>[0]) : undefined;
          if (refusal) throw bad(refusal);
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
  jobTicket(socket.getJobsOverrides, route, ({ c }, wi) => {
    const run = c.guard.get(wi);
    const pending = c.guard.pendingSettings(run);
    if (!pending) return overrideView(run);
    const view = overrideView({ ...run, settings: pending.settings });
    for (const step of view.steps ?? []) if (pending.steps.includes(step.id)) step.pending = true;
    return view;
  }),
  jobTicket(socket.getJobsParams, route, ({ c }, wi) => paramsView(c.guard.get(wi))),
  route(socket.getJobsWatch, async ({ c, req, query }) => {
    const ref = req.params.wi;
    const item = ref.includes('#') ? await c.client.getWorkItem(ref) : undefined;
    const wi = item?.id ?? ref, after = Number(query.get('after'));
    if (c.guard.list().some(run => run.wi === wi)) return snapshot(c.guard, wi, after);
    const local = c.released(wi, after);
    return local.known ? local : remoteWatch(c.client, req.identity, local, after, item);
  }),
  jobTicket(socket.getJobsArtifact, route, async ({ c, query }, wi) => {
    const a = await readArtifact(c.root, c.guard, wi, query.get('path') ?? '');
    return { ...a, content: Buffer.from(a.content ?? []).toString('base64') };
  }),
  jobTicket(socket.getJobsTranscript, route, ({ c, services, query }, wi) => transcript(c.guard, services.sessions, wi, query)),
];
