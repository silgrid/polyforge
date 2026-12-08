#!/usr/bin/env node
// The scripted butler on Claude (pf479_butler_e2e_test.go): the stream-json the host's Claude adapter reads, around
// brain.mjs. The watcher's exit is a background command ending: its task_notification, then a turn Claude starts by
// itself (an init with no prompt). The session's transcript is kept under ~/.claude/projects, so a restart resumes it.

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { control, createBrain, guard } from './brain.mjs';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('2.1.337 (Claude Code)\n');
  process.exit(0);
}
guard();
const catalog = [{ value: 'opus', displayName: 'Butler Fixture', resolvedModel: 'fixture-opus', supportsEffort: false }];
if (args.includes('--no-session-persistence')) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const frame = JSON.parse(line);
    console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: catalog, commands: [] } } }));
  }
  process.exit(0);
}
const [mode, id] = args.slice(-2);
const modelArg = args.indexOf('--model');
let model = modelArg === -1 ? 'fixture-opus' : catalog.find(row => row.value === args[modelArg + 1])?.resolvedModel ?? args[modelArg + 1];
const transcript = join(homedir(), '.claude', 'projects', 'butler-fixture', `${id}.jsonl`);
if (control) appendFileSync(join(control, 'launches.jsonl'), `${JSON.stringify({ session: id, mode, pid: process.pid, transcript })}\n`);
mkdirSync(join(homedir(), '.claude', 'projects', 'butler-fixture'), { recursive: true });

const emit = frame => process.stdout.write(`${JSON.stringify({ session_id: id, ...frame })}\n`);
let turns = 0;
let queue = Promise.resolve();
const serial = job => { queue = queue.then(job, job); return queue; };

/** The transcript line of what the turn takes in, written first, as Claude does (a process killed mid-turn resumes). */
function heard(user) {
  appendFileSync(transcript, `${JSON.stringify({ sessionId: id, type: 'user', message: { role: 'user', content: user } })}\n`);
}

/** A turn starts with its init: the host counts the session running from there. */
function begin() {
  emit({ type: 'system', subtype: 'init', model, tools: ['Bash', 'Read', 'Write', 'Edit'] });
}

function turn(text) {
  turns += 1;
  emit({ type: 'assistant', parent_tool_use_id: null, message: { id: `msg_${process.pid}_${turns}`, role: 'assistant', model,
    content: [{ type: 'text', text }], usage: { input_tokens: brain.tokens(), output_tokens: 10 } } });
  emit({ type: 'result', subtype: 'success', modelUsage: { [model]: { contextWindow: 1_000_000 } } });
  appendFileSync(transcript, `${JSON.stringify({ sessionId: id, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
}

let tasks = 0;
const brain = createBrain({ sessionId: id, harness: 'claude', selfTurn: work => serial(async () => {
  tasks += 1;
  emit({ type: 'system', subtype: 'task_notification', task_id: `watch-${process.pid}-${tasks}`, status: 'completed', summary: 'watch.mjs' });
  heard('(task notification: watch.mjs)');
  begin();
  turn(await work());
}) });

const reply = (requestId, response) => emit({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
const refuse = (requestId, error) => emit({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('close', () => { brain.stop(); process.exit(0); });
for await (const line of input) {
  if (!line.trim()) continue;
  const frame = JSON.parse(line);
  if (frame.type === 'user') {
    const text = typeof frame.message.content === 'string' ? frame.message.content
      : frame.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
    void serial(async () => {
      heard(text);
      begin();
      turn(brain.prompt(text));
    });
  } else if (frame.type === 'control_request') {
    const request = frame.request;
    if (request.subtype === 'set_model') {
      model = catalog.find(row => row.value === request.model)?.resolvedModel ?? request.model;
      reply(frame.request_id, { model });
    } else if (request.subtype === 'set_permission_mode') reply(frame.request_id, { mode: request.mode });
    else if (request.subtype === 'apply_flag_settings') reply(frame.request_id, {});
    else refuse(frame.request_id, `Unsupported control request subtype: ${request.subtype}`);
  }
}
