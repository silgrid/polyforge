#!/usr/bin/env node
// A Codex that speaks from a script: a prompt that is a JSON list is played step by step, `die` kills it before the turn begins,
// any other is answered 收到.
// Steps: { note, params } and { ask, params } are sent with the turn's ids; { wait } holds until that method was called;
// { stop: { before, after } } are notes it sends right before and right after a stop ends the turn; a sub-agent's turn has this one as its root;
// a stop of a thread it does not keep, a sub-agent's, ends that one's turn; { end, error } ends the turn, and the steps after it are played once it is over.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const home = process.env.CODEX_HOME ?? join(process.env.HOME, '.codex');
const kept = join(home, 'threads.json');
mkdirSync(home, { recursive: true });
const log = line => appendFileSync(join(import.meta.dirname, 'log.jsonl'), `${JSON.stringify(line)}\n`);
const load = () => existsSync(kept) ? JSON.parse(readFileSync(kept, 'utf8')) : {};
const save = threads => writeFileSync(kept, JSON.stringify(threads));
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const calls = [], waiting = new Set(), asked = new Map();
const loaded = new Map();
let serial = 0, turn;

log({ pid: process.pid, argv: process.argv.slice(2), env: Object.fromEntries(
  ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'PF_STATION_SESSION', 'PF_STEP_TOKEN'].map(name => [name, process.env[name] ?? null])) });

const called = method => new Promise(resolve => {
  const at = calls.findIndex(call => call.method === method);
  if (at >= 0) return resolve(calls.splice(at, 1)[0]);
  waiting.add({ method, resolve });
});
const keep = (threadId, change) => {
  const threads = load();
  threads[threadId] ??= { turns: [] };
  change(threads[threadId]);
  save(threads);
};
const userMessage = (input, clientId = null) => ({ type: 'userMessage', id: randomUUID(), clientId, content: input });

function heard(threadId, turnId, input, clientId) {
  const item = userMessage(input, clientId);
  keep(threadId, thread => thread.turns.find(row => row.id === turnId).items.push(item));
  for (const method of ['item/started', 'item/completed']) send({ method, params: { item, threadId, turnId } });
}

async function play(threadId, turnId, steps) {
  let over = false;
  const end = (status, error = null) => {
    over = true;
    if (turn?.id === turnId) turn = undefined;
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status, error, items: [] } } });
  };
  const say = ({ note, params }) => send({ method: note, params: { threadId, turnId, ...params, ...(params?.turn && { turn: { rootTurnId: turnId, ...params.turn } }) } });
  let around = { before: [], after: [] };
  turn.stop = () => {
    around.before.forEach(say);
    send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage } });
    end('interrupted');
    around.after.forEach(say);
  };
  for (const step of steps) {
    if (step.stop) around = step.stop;
    if (step.note) say(step);
    if (step.ask) {
      const id = serial++;
      const answer = new Promise(resolve => asked.set(id, resolve));
      send({ id, method: step.ask, params: { threadId, turnId, ...step.params } });
      await answer;
    }
    if (typeof step.wait === 'number') await new Promise(resolve => setTimeout(resolve, step.wait));
    else if (step.wait) {
      const { params } = await called(step.wait);
      if (step.wait === 'turn/steer') heard(threadId, turnId, params.input, params.clientUserMessageId);
    }
    if (step.die) process.kill(process.pid, 'SIGKILL');
    if (step.end) end(step.end, step.error);
  }
  if (!over) end('completed');
}

const usage = { totalTokens: 310, inputTokens: 300, cachedInputTokens: 100, outputTokens: 10 };
const tokenUsage = { total: usage, last: usage, modelContextWindow: 1000 };

function begin(threadId, input) {
  const id = randomUUID();
  turn = { id, threadId };
  keep(threadId, thread => thread.turns.push({ id, status: 'completed', items: [] }));
  setImmediate(() => {
    if (input?.[0].text === 'die') process.kill(process.pid, 'SIGKILL');
    send({ method: 'turn/started', params: { threadId, turn: { id, status: 'inProgress', items: [] } } });
    if (!input) {
      const item = { type: 'contextCompaction', id: randomUUID() };
      return void play(threadId, id, [{ note: 'item/started', params: { item } }, { note: 'item/completed', params: { item } }]);
    }
    heard(threadId, id, input);
    const text = input.map(block => block.text ?? '').join('');
    void play(threadId, id, text.startsWith('[') ? JSON.parse(text)
      : [{ note: 'item/completed', params: { item: { type: 'agentMessage', id: randomUUID(), text: `收到：${text.slice(0, 200)}` } } },
        { note: 'thread/tokenUsage/updated', params: { tokenUsage } }]);
  });
  return id;
}

const models = [
  { id: 'gpt-a', model: 'gpt-a', displayName: 'GPT-A', hidden: false, isDefault: false, defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort })) },
  { id: 'gpt-b', model: 'gpt-b', displayName: 'GPT-B', hidden: false, isDefault: true, defaultReasoningEffort: 'low',
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(reasoningEffort => ({ reasoningEffort })) },
];

const opened = (id, params) => ({ thread: { id, path: `/rollouts/${id}.jsonl` }, model: params.model ?? 'gpt-b', reasoningEffort: null, approvalPolicy: params.approvalPolicy });
class Refusal extends Error {}
const known = id => { if (!load()[id]) throw new Refusal(`no rollout found for thread id ${id}`); };

const methods = {
  initialize: () => ({ userAgent: 'fake' }),
  'thread/start': params => { const id = randomUUID(); loaded.set(id, true); return opened(id, params); },
  'thread/resume': params => { known(params.threadId); return opened(params.threadId, params); },
  'thread/revert': ({ threadId, beforeTurnId }) => {
    keep(threadId, thread => thread.turns.splice(thread.turns.findIndex(row => row.id === beforeTurnId)));
    return { thread: { id: threadId } };
  },
  'thread/fork': ({ threadId, lastTurnId }) => {
    known(threadId);
    const { turns } = load()[threadId], id = randomUUID();
    keep(id, thread => Object.assign(thread, { from: threadId, turns: turns.slice(0, turns.findIndex(row => row.id === lastTurnId) + 1) }));
    return { thread: { id, forkedFromId: threadId, path: `/rollouts/${id}.jsonl` } };
  },
  'thread/delete': ({ threadId }) => {
    known(threadId);
    const threads = load();
    if (Object.values(threads).some(thread => thread.from === threadId)) throw new Refusal('forked history still references it');
    delete threads[threadId];
    save(threads);
    return {};
  },
  'thread/turns/list': ({ threadId, cursor, limit }) => {
    known(threadId);
    const { turns } = load()[threadId], from = Number(cursor ?? 0);
    return { data: turns.slice(from, from + limit), nextCursor: from + limit < turns.length ? String(from + limit) : null };
  },
  'turn/start': ({ threadId, input }) => ({ turn: { id: turn?.id ?? begin(threadId, input) } }),
  'thread/compact/start': ({ threadId }) => { begin(threadId); return {}; },
  'turn/steer': ({ expectedTurnId }) => {
    if (turn?.id !== expectedTurnId) throw new Refusal('no active turn to steer');
    return { turnId: expectedTurnId };
  },
  'turn/interrupt': ({ threadId, turnId }) => {
    if (!load()[threadId]) {
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted', error: null, items: [] } } });
      return {};
    }
    if (!turn) throw new Refusal('no active turn to interrupt'); turn.stop();
    return {};
  },
  'thread/backgroundTerminals/list': () => ({ data: [{ itemId: 'sleeper', processId: '4711' }], nextCursor: null }),
  'thread/backgroundTerminals/terminate': () => ({ terminated: true }),
  'model/list': () => ({ data: models, nextCursor: null }),
};

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  log(message);
  if (!message.method) { asked.get(message.id)?.(message); return; }
  if (message.id === undefined) return;
  try { send({ id: message.id, result: methods[message.method](message.params) }); }
  catch (error) { send({ id: message.id, error: { code: -32600, message: error.message } }); }
  calls.push(message);
  for (const waiter of waiting) {
    const at = calls.findIndex(call => call.method === waiter.method);
    if (at < 0) continue;
    waiting.delete(waiter);
    waiter.resolve(calls.splice(at, 1)[0]);
  }
}).on('close', () => process.exit(0));
