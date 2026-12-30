#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [control, ...args] = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log('2.1.337 (Claude Code)');
  process.exit(0);
}
const lines = input => createInterface({ input, crlfDelay: Infinity });
const models = [{ value: 'opus', displayName: 'Typing Fixture', resolvedModel: 'fixture-opus', supportsEffort: false }];
const listing = args.includes('--no-session-persistence');
const id = args.at(-1), log = join(control, 'log.jsonl');
const emit = frame => process.stdout.write(`${JSON.stringify({ session_id: id, ...frame })}\n`);
const note = row => appendFileSync(log, `${JSON.stringify({ id, pid: process.pid, ...row })}\n`);
const alive = pid => existsSync(`/proc/${pid}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'));
const transcript = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects', 'typing-fixture', `${id}.jsonl`);

let turn = [], holding = false, lingers = false;
const receipt = uuid => { for (const state of ['queued', 'started']) emit({ type: 'command_lifecycle', command_uuid: uuid, state }); };
const commands = {
  hold() { holding = true; },
  linger() { lingers = true; },
  settle() {
    emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: 'fixture-opus', content: [{ type: 'text', text: '好了。' }] } });
    emit({ type: 'result', subtype: 'success', user_message_uuids: turn });
    for (const uuid of turn.splice(0)) emit({ type: 'command_lifecycle', command_uuid: uuid, state: 'completed' });
  },
  pf: typed => new Promise(resolve => execFile('pf', typed, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))),
};

if (!listing) {
  const before = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const old = [...new Set(before.filter(row => row.id === id).map(({ pid }) => pid))].filter(alive);
  mkdirSync(join(transcript, '..'), { recursive: true });
  await new Promise(resolve => createServer(socket => lines(socket).on('line', async line => {
    const [name, ...typed] = JSON.parse(line);
    socket.end(JSON.stringify(await commands[name](typed) ?? {}));
  })).listen(join(control, String(process.pid)), resolve));
  note({ kind: 'launch', old, run: process.env.PF_BUTLER_WI ?? process.env.PF_WI_ID, step: process.env.PF_STEP });
}

for await (const line of lines(process.stdin)) {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') {
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models, commands: [] } } });
    if (frame.request.subtype === 'interrupt') emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['interrupted'], user_message_uuids: turn.splice(0) });
    continue;
  }
  const { content } = frame.message;
  appendFileSync(transcript, `${JSON.stringify({ cwd: process.cwd(), sessionId: id, uuid: frame.uuid, type: 'user', message: { role: 'user', content } })}\n`);
  note({ kind: holding ? 'held' : 'input', text: typeof content === 'string' ? content : content.map(({ text }) => text).join('\n') });
  if (holding) continue;
  if (!turn.length) emit({ type: 'system', subtype: 'init', model: 'fixture-opus', tools: ['Bash', 'Read', 'Write', 'Edit'] });
  turn.push(frame.uuid);
  receipt(frame.uuid);
}
if (!lingers) process.exit(0);
