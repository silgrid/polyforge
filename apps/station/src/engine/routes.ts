import { socket, toolOps, type Operation } from '@polyforge/contract';
import { answerJSON, bindSocket, type Hub, type RouteRequest } from '@polyforge/contract/host';
import { ackLetter, changeSettings, jobTicket, readArtifact, readLetters, remoteWatch, sendLetter, settingsView, snapshot, toolCall,
  transcript, type Connection, type MailContext } from '@polyforge/execution';
import { PfError } from '@polyforge/kernel';
import type { LocalAddress, Project } from '@polyforge/messaging';
import { localAction, type LocalServices } from '@polyforge/messaging/host';
import { paramsView } from '@polyforge/workspace';
import { pollEvents } from '../events.ts';
import { dispatcher, formalParty, stationLocalContext, stationSessionID } from '../local.ts';
import { record, type Data } from '../http.ts';
import { owner } from '../services.ts';
import type { StationServices } from '../services.ts';

type Context = { services: StationServices; connection(c: Hub): Connection };
type Call = { c: Connection; services: StationServices; body: Data; query: URLSearchParams; req: RouteRequest };
type HostCall = Omit<Call, 'c'>;
const localServices = ({ directory, mailbox, office, progress, liaison }: StationServices): LocalServices => ({ directory, mailbox, office, progress, liaison });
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
  } catch {}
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
function mail(call: Call): MailContext {
  const { req, c, services, body, query } = call;
  const who = req.identity;
  if (who.kind === 'user') {
    const id = stationSessionID(services, req.headers);
    if (id !== undefined) {
      const own = services.projectsOf(id);
      const scope = body.project ?? query.get('project') ? optionalScope(call) : own.length === 1 ? own[0] : undefined;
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
export const executionRoutes = [
  ...toolOps.map(op => route(op, toolCall)),
  bindSocket<Context>(socket.events, 'host', deps => async req => result(await pollEvents(deps.services.bus, new URLSearchParams(req.rawQuery), req.signal))),
  ...([
    [socket.agentSelf, 'self'], [socket.agentList, 'list'], [socket.agentShow, 'show'],
    [socket.msgLocalSend, 'send'], [socket.msgLocalReply, 'reply'], [socket.msgLocalInbox, 'inbox'], [socket.msgLocalStatus, 'status'],
    [socket.msgLocalDone, 'done'],
  ] as const).map(([op, action]) => hostRoute(op, ({ services, body, query, req }) =>
    localAction(localServices(services), stationLocalContext(services, req.identity, req.headers), action, { body, query }))),
  hostRoute(socket.agentOpen, async ({ services, body, req }) => {
    const id = stationSessionID(services, req.headers);
    if (id === undefined) throw new PfError('AUTH-403', '只有会话里能派智能体。');
    const text = String(body.text ?? ''), child = await services.sessions.startFrom(owner, id, { ...body, text });
    const letter = await services.mailbox.local({ kind: 'agent', address: `session:${id}` }).send({ to: `session:${child.id}`, text });
    if (letter.state === 'failed') {
      const { reason } = await services.mailbox.local({ kind: 'agent', address: `session:${id}` }).status(letter.id);
      throw new PfError('CORE-409', `会话开了，任务没送进去：${reason}`);
    }
    return { address: `agent:${child.id}@localhost`, session: child.id, name: child.agent?.name, harness: child.harness, letter: letter.id };
  }),
  hostRoute(socket.agentStop, async ({ services, body, req }) => {
    const id = stationSessionID(services, req.headers);
    if (id === undefined) throw new PfError('AUTH-403', '只有会话里能停派出去的会话。');
    const child = services.sessions.startedNamed(id, String(body.session));
    return { address: `agent:${child.id}@localhost`, session: child.id, name: child.name, ...await services.stopAgent(child.id) };
  }),
  hostRoute(socket.workflowStart, async ({ services, body, req }) => {
    const { name, cwd, text, params, project } = body, { sessions } = services, opener = dispatcher(services, req.headers);
    const from = opener ? sessions.store.sessions.get(opener)! : { cwd: String(cwd) }, workspace = services.workspaceOf(from.cwd);
    if (!workspace || services.workspaceState(workspace) !== 'active') throw new PfError('CORE-409', '工作流要在启用的工作空间里开。');
    const runs = services.runs();
    runs.admission();
    const boundTo = await sessions.projectFor(from, project);
    return runs.start({ name: String(name), workspace, opener, ...(boundTo && { boundTo }), ...(typeof text === 'string' && text.trim() && { text }), params: params as Record<string, string> | undefined });
  }),
  hostRoute(socket.workflowStatus, ({ services, query, req }) => {
    dispatcher(services, req.headers);
    const id = query.get('id');
    return id ? services.runs().find(id) : { runs: services.runs().list() };
  }),
  hostRoute(socket.workflowStop, ({ services, body, req }) => {
    dispatcher(services, req.headers);
    return services.runs().stop(String(body.id));
  }),
  hostRoute(socket.workflowContinue, ({ services, body, req }) => {
    const opener = dispatcher(services, req.headers);
    services.runs().admission();
    return services.runs().goOn(String(body.id), { opener, ...(typeof body.text === 'string' && body.text.trim() && { note: body.text }) });
  }),
  hostRoute(socket.agentDraft, ({ services, body }) => services.sessions.agents.place(body)),
  hostRoute(socket.agentTemplates, ({ services }) => services.sessions.templates()),
  hostRoute(socket.msgLocalDraft, ({ services, body, req }) => {
    const { id, state } = services.drafts.write(stationSessionID(services, req.headers), body);
    return { id, state };
  }),
  route(socket.msgSend, call => sendLetter(call, mail(call))),
  route(socket.msgInbox, call => readLetters(call, mail(call))),
  route(socket.msgAck, call => ackLetter(call, mail(call))),
  route(socket.postStepCall, ({ c, req, body }) => {
    if (req.identity.kind !== 'step') throw new PfError('AUTH-403', 'Expected a step');
    const { wi, session } = req.identity.claims;
    return c.tools.stepCall({ kind: 'step', wi, session }, body as Parameters<typeof c.tools.stepCall>[1], req.signal);
  }),
  route(socket.postJobsClaim, async ({ services, c, req, body }) => {
    c.admission();
    if (body.models !== undefined && (!Array.isArray(body.models) || !body.models.every(m => typeof m === 'string'))) throw bad('Expected model candidates');
    const result = await c.submit(req.params.wi, body.models as string[] | undefined, body.resume ? undefined : dispatcher(services, req.headers));
    return body.resume ? { resumed: true, work_item_id: result.work_item_id, deferred: true } : result;
  }),
  route(socket.postJobsAdopt, ({ services, c, req, body }) => {
    dispatcher(services, req.headers);
    return c.claims.adopt(req.params.wi, String(body.bundle));
  }),
  jobTicket(socket.postJobsAnswer, route, async ({ c, body }, wi) => {
    if (typeof body.answer_text !== 'string' || Object.keys(body).some(k => !['answer_text', 'answered_by', 'wake', 'origin'].includes(k))) throw bad('Expected answer_text');
    if (typeof body.answered_by !== 'string' || !body.answered_by.trim()) throw bad('Expected answered_by');
    return c.answerTicket(wi, body.answer_text, body.answered_by, body.wake);
  }),
  jobTicket(socket.postJobsCancel, route, ({ c }, wi) => c.cancel(wi)),
  jobTicket(socket.postJobsPause, route, ({ c }, wi) => c.pause(wi)),
  jobTicket(socket.postJobsResumePaused, route, ({ c }, wi) => c.resumePaused(wi)),
  jobTicket(socket.postJobsWrap, route, ({ c }, wi) => c.wrap(wi)),
  route(socket.postJobsSessionClaim, async ({ services, c, req, body }) => {
    dispatcher(services, req.headers);
    c.admission();
    const { work_item_id, slug, project, state, claimed_at } = await c.manual.claim(req.params.wi, body.approve === true);
    return { work_item_id, slug, project, state, claimed_at, machine_id: c.machine };
  }),
  jobTicket(socket.postJobsSessionNote, route, ({ c, body }, wi) => c.manual.note(wi, body as Parameters<typeof c.manual.note>[1])),
  jobTicket(socket.getJobsSessionNotes, route, ({ c }, wi) => c.manual.notes(wi)),
  jobTicket(socket.postJobsOverrides, route, changeSettings),
  jobTicket(socket.getJobsOverrides, route, settingsView),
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
