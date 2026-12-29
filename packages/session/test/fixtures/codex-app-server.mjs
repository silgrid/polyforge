#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const auth = join(process.env.CODEX_HOME ?? join(process.env.HOME, '.codex'), 'auth.json');
const signIn = () => existsSync(auth) ? JSON.parse(readFileSync(auth, 'utf8')).OPENAI_API_KEY ?? null : null;
const told = name => existsSync(`${process.argv[1]}.${name}`) ? readFileSync(`${process.argv[1]}.${name}`, 'utf8') : undefined;
const log = line => appendFileSync(`${process.argv[1]}.jsonl`, `${JSON.stringify({ ...line, pid: process.pid })}\n`);
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const event = (method, params) => send({ method, params: { threadId: 'main', ...params } });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
log({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME ?? null, sqliteHome: process.env.CODEX_SQLITE_HOME ?? null, signIn: signIn() });

let turns = 0, asked = 0, input = 0, output = 0;
const answers = new Map();

function usage(tokens) {
  input += tokens;
  output += 10;
  const last = { totalTokens: tokens + 10, inputTokens: tokens, cachedInputTokens: 100, outputTokens: 10 };
  event('thread/tokenUsage/updated', { tokenUsage: { last, modelContextWindow: 1000,
    total: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 100, outputTokens: output } } });
}
function say(turnId, text) {
  const id = `msg-${turnId}`;
  event('item/started', { turnId, item: { type: 'agentMessage', id, text: '' } });
  event('item/agentMessage/delta', { turnId, itemId: id, delta: text });
  event('item/completed', { turnId, item: { type: 'agentMessage', id, text, phase: null } });
}
function ask(method, params) {
  const id = asked++;
  send({ id, method, params: { threadId: 'main', ...params } });
  return new Promise(resolve => answers.set(id, resolve));
}
const shell = (id, command, more) => ({ type: 'commandExecution', id, command: `/bin/bash -lc '${command}'`, commandActions: [{ type: 'unknown', command }],
  processId: id, status: 'inProgress', aggregatedOutput: null, exitCode: null, ...more });

const scenarios = {
  async approvals(turnId) {
    const seen = [];
    for (const [method, params] of [
      ['item/commandExecution/requestApproval', { turnId, itemId: 'c', command: "/bin/bash -lc 'git push'", commandActions: [{ type: 'unknown', command: 'git push' }] }],
      ['item/fileChange/requestApproval', { turnId, itemId: 'f' }],
      ['mcpServer/elicitation/request', { turnId, serverName: 'probe', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'echo' } }],
      ['item/tool/requestUserInput', { turnId }],
    ]) {
      const { result, error } = await ask(method, params);
      seen.push(result?.decision ?? result?.action ?? error.code);
    }
    say(turnId, seen.join(' '));
  },
  async hold(turnId) { while (told('go') === undefined) await pause(10); say(turnId, 'held'); },
  async spend() { usage(600); await pause(60_000); },
  async limited() {
    send({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: null } } });
    return scenarios.spent();
  },
  async spent() { return { message: 'You’ve hit your usage limit.', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null }; },
  async think(turnId, ms) {
    for (let left = Number(ms); left > 0; left -= 50) { event('item/agentMessage/delta', { turnId, itemId: 'm', delta: '.' }); await pause(50); }
  },
  async foreground(turnId, ms) {
    event('item/started', { turnId, item: shell('slow', 'make') });
    await pause(Number(ms));
    event('item/completed', { turnId, item: shell('slow', 'make', { status: 'completed', exitCode: 0 }) });
  },
  async released(turnId) {
    event('item/started', { turnId, item: shell('long', 'make all') });
    usage(100);
    event('item/completed', { turnId, item: shell('long', 'make all', { status: 'failed', exitCode: 3, aggregatedOutput: 'broken\n' }) });
    say(turnId, 'it is still running');
  },
  async background(turnId, ms) {
    event('item/started', { turnId, item: shell('long', 'make all') });
    setTimeout(() => event('item/completed', { turnId, item: shell('long', 'make all', { status: 'failed', exitCode: 3, aggregatedOutput: 'broken\n' }) }), Number(ms));
  },
};

const methods = {
  'account/read': () => ({ account: signIn() ? { type: 'chatgpt', email: `${signIn()}@example.com`, planType: 'plus', workspaceName: `Team of ${signIn()}` } : null }),
  'account/login/start': ({ apiKey }) => { writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: apiKey })); return { type: 'apiKey' }; },
  'account/logout': () => { rmSync(auth, { force: true }); return {}; },
  'account/rateLimits/read': () => ({ rateLimits: { limitId: 'codex', limitName: signIn(), primary: { usedPercent: 1, windowDurationMins: 300, resetsAt: null }, secondary: null }, rateLimitsByLimitId: null }),
  'model/list': () => ({ data: [{ model: 'gpt', displayName: signIn(), isDefault: true, supportedReasoningEfforts: [], defaultReasoningEffort: 'low' }] }),
};

async function turn(turnId, text) {
  const own = { id: turnId, rootTurnId: turnId, items: [] };
  event('turn/started', { turn: { ...own, status: 'inProgress', error: null } });
  const [name, value] = text.split(' ');
  const refused = told('refuse') === signIn() && { message: 'The encrypted content rs_1 could not be verified.', codexErrorInfo: null, additionalDetails: null };
  const error = refused || (await scenarios[name]?.(turnId, value) ?? null);
  if (!error) { usage(300); if (!scenarios[name]) say(turnId, `heard ${text}`); }
  event('turn/completed', { turn: { ...own, status: error ? 'failed' : 'completed', error } });
}

createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  log(message);
  const { id, method, params } = message;
  if (!method) { answers.get(id)(message); return; }
  if (id === undefined) return;
  if (method === 'thread/start' && params.model === 'missing') {
    send({ id, error: { code: -32600, message: 'unknown model missing' } });
    return;
  }
  if (method === 'thread/start' || method === 'thread/resume') { send({ id, result: { thread: { id: 'main' }, model: params.model ?? 'gpt-6.1-sol' } }); return; }
  if (method !== 'turn/start') { send({ id, result: methods[method]?.(params) ?? {} }); return; }
  const turnId = `turn-${++turns}`;
  send({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  void turn(turnId, params.input[0].text);
}).on('close', () => process.exit(0));
