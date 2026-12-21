import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { topics } from '@polyforge/events';
import { butlerAddress } from '@polyforge/messaging';
import { rows } from './inspect.mjs';

const scope = { hub: 'default', project: 'scenario' };

export function observe(services, input, send, replyOwner) {
  const { tickets, answer, point, repo } = input;
  const { bus, mailbox } = services;
  const { guard, tools } = services.hub(scope.hub);
  const byId = new Map(Object.entries(tickets).map(([wi, ticket]) => [ticket.id, wi]));
  const event = (kind, id, data) => send({ event: { kind, wi: byId.get(id), ...data } });
  const record = (id, field, row) => send({ ticket: { wi: byId.get(id), field, row } });
  const box = mailbox.for({ kind: 'user' }, scope);
  const address = butlerAddress(scope);
  const questions = new Map();
  const subscriptions = [topics.mailbox('owner'), topics.butler(scope.hub, scope.project),
    ...[...byId.keys()].map(id => topics.run(scope.hub, id))];
  bus.subscribe(subscriptions, { epoch: bus.epoch, seq: 0 }, ({ kind, data }) => {
    if (kind === 'butler.wake') return send({ event: { kind } });
    if (byId.has(data?.wi) && Number.isInteger(data.seq)) {
      const { wi, seq } = data;
      if (kind === 'run.decided') event(kind, wi, { seq, status: data.status });
      else if (kind === 'tool.started' || kind === 'tool.done') event(kind, wi, { seq, merge: data.step === 'merge' });
      else if (kind.startsWith('step.') || kind.startsWith('run.')) event(kind, wi, { seq });
    }
    if (kind !== 'msg.received' || data.from !== address) return;
    const id = data.ref?.wi;
    if (!byId.has(id)) return;
    questions.set(id, data.id);
    record(id, 'messages', { wi: byId.get(id), seq: guard.get(id).seq, id: data.id, to: 'owner', body: data.text });
  });

  const held = new Set();
  let grants = 0;
  const { landing } = guard;
  const enter = landing.enter.bind(landing);
  const leave = landing.leave.bind(landing);
  landing.enter = async (id, ...args) => {
    await enter(id, ...args);
    if (!held.has(id)) {
      grants++;
      held.add(id);
      event('acquired', id);
    }
  };
  landing.leave = async id => {
    await leave(id);
    if (held.delete(id)) event('released', id);
  };

  function interrupt(id) {
    send({ point, seq: guard.get(id).seq });
    return new Promise(() => {});
  }
  const call = tools.call.bind(tools);
  let advanced = false;
  tools.call = async (principal, path, body, signal) => {
    const { wi: id, step } = body;
    if (path === '/run/merge' && byId.size > 1 && grants === 2 && held.has(id) && !advanced) {
      execFileSync('git', ['commit', '-qm', 'Independent landing', '--allow-empty'], { cwd: repo });
      event('advance', id);
      advanced = true;
    }
    const result = await call(principal, path, body, signal);
    if (principal.kind === 'butler' && path === '/run/check') {
      const seq = guard.get(id).seq;
      record(id, 'checks', { step, seq, rows: result });
      event('check', id, { step, seq });
    }
    if (point === 'session' && path === '/agent/start') {
      const file = join(tickets[byId.get(id)].dir, 'logs/fakepi.jsonl');
      while (guard.get(id).session === result.session) {
        if (rows(file).some(e => e.type === 'open_turn')) return interrupt(id);
        await delay(25, undefined, { signal });
      }
    }
    return result;
  };

  async function afterTurn() {
    let complete = true;
    for (const id of byId.keys()) {
      const run = guard.list().find(r => r.wi === id);
      if (!run || run.status === 'active') complete = false;
      if (run?.status !== 'needs_owner' || !answer || !questions.has(id)) continue;
      const replyTo = questions.get(id);
      questions.delete(id);
      await replyOwner(replyTo, answer);
      const reply = (await box.inbox(address)).find(m => m.id === `reply:${replyTo}`);
      if (!reply || reply.ref?.wi !== id || reply.from !== 'owner') throw Error('Missing owner reply');
      record(id, 'messages', { wi: byId.get(id), seq: run.seq, id: reply.id, from: reply.from, replyTo, body: reply.text });
      complete = false;
    }
    return complete;
  }
  return { interrupt, afterTurn };
}
