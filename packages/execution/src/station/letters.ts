import { PfError } from '@polyforge/kernel';
import { butlerAddress, hubUserId, type Content, type LocalAddress, type MailPrincipal, type Project } from '@polyforge/messaging';
import { sendAway, type LocalServices } from '@polyforge/messaging/station';
import { ownerReply, type EngineCall } from './routes.ts';

type LetterCall = EngineCall & { services: LocalServices };
export type MailContext = { kind: 'step' | 'butler' | 'user' | 'agent'; address: LocalAddress; scope?: Project;
  principal?: MailPrincipal; session?: string; wi?: string };
const bad = (message: string) => new PfError('DAEMON-400', message);

function formalBox(call: LetterCall, ctx: MailContext) {
  if (!ctx.scope) throw bad('Expected a mapped project');
  const principal: MailPrincipal = ctx.kind === 'step' ? { kind: 'step', session: ctx.session! } :
    ctx.kind === 'butler' ? { kind: 'butler', ...(ctx.wi && { wi: ctx.wi }) } : { kind: 'user' };
  return { address: ctx.address, scope: ctx.scope, box: call.services.mailbox.for(principal, ctx.scope) };
}

export async function sendLetter(call: LetterCall, ctx: MailContext) {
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
  // What the writer itself gave, not the ticket its credential names.
  const said = { ...((call.body as Content).ref?.wi && { ref: content.ref }), ...(content.options && { options: content.options }) };
  if (ctx.kind === 'butler' && ctx.session) {
    const away = await sendAway(call.services, { kind: 'butler', actor: { kind: 'butler', address: `session:${ctx.session}` }, scope: ctx.scope },
      to, content.text, { ...said, scope: ctx.scope, ...(claims?.wi && { workItem: claims.wi }) });
    if (away) return away;
  }
  if (ctx.kind === 'step' || ctx.kind === 'butler') {
    const { address, box, scope } = formalBox(call, ctx);
    if (ctx.kind === 'butler' && ctx.session && (to === 'butler' || to === butlerAddress(scope))) {
      // From its session: another ticket's butler answers that session, not the address all butlers share.
      const { id, to: taker } = await call.services.mailbox.local({ kind: 'butler', address: `session:${ctx.session}`, generation: claims!.spawnN }).send({
        to: butlerAddress(scope), text: content.text, ref: content.ref, scope });
      return { id, to: taker };
    }
    return box.send(address, to === 'butler' ? butlerAddress(scope) : to as LocalAddress, content);
  }
  let target = to;
  if (to === 'butler') {
    // The ticket a person or a session names says which project's butler, whatever project they write from.
    if (run && call.c.projects.rows.has(run.lane.project)) ctx.scope = { hub: call.c.hub, project: run.lane.project };
    if (!ctx.scope) throw bad('Expected a mapped project');
    target = butlerAddress(ctx.scope);
  }
  if (ctx.kind === 'agent') {
    // A person named by the user id alone, as in a chat: the letter waits for them to pick a session.
    const person = target === 'owner' || target.includes(':') ? undefined : hubUserId(target);
    const away = await sendAway(call.services, { kind: 'session', actor: { kind: 'agent', address: ctx.address },
      ...(call.req.identity.kind === 'user' && call.req.identity.profile && { profile: call.req.identity.profile }) },
    person ? `user:${person}@aihub` : target, content.text, { ...said, ...(ctx.scope && { scope: ctx.scope }) });
    if (away) return away;
    const sent = await call.services.mailbox.local({ kind: 'agent', address: ctx.address }).send({
      to: target, text: content.text, ...(content.ref && { ref: content.ref }),
      ...(content.options && { options: content.options }), ...(ctx.scope && { scope: ctx.scope }) });
    return { id: sent.id, to: sent.to };
  }
  if (to === 'owner') throw new PfError('CORE-400', 'Use user:owner@localhost for ordinary human mail.');
  const sent = await call.services.mailbox.local({ kind: 'user' }).send({
    to: target, text: content.text, ...(content.ref && { ref: content.ref }),
    ...(content.options && { options: content.options }), ...(ctx.scope && { scope: ctx.scope }) });
  return { id: sent.id, to: sent.to };
}

export function readLetters(call: LetterCall, ctx: MailContext) {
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
}

export async function ackLetter(call: LetterCall, ctx: MailContext) {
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
}
