#!/usr/bin/env node
// The scripted butler on Pi (pf479_butler_e2e_test.go): the Pi RPC the host's adapter reads, around brain.mjs. The
// watcher's exit is Pi's bg-tasks wake: a turn of its own, with no prompt.

import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBrain, guard } from './brain.mjs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.4.0\n');
  process.exit(0);
}
// The extension self-check: this Pi loads none, so the host goes without them.
if (args.includes('-e')) process.exit(1);
guard();
const flag = name => args[args.indexOf(name) + 1];
const catalog = args.includes('--no-session');
const models = [{ provider: 'fixture', id: 'butler-model', name: 'Butler Fixture', reasoning: true, contextWindow: 1_000_000 }];
let model = models[0];
let thinkingLevel = 'medium';
const sessionId = catalog ? undefined : flag('--session-id');
const sessionFile = catalog ? '' : join(flag('--session-dir'), `${sessionId}.jsonl`);
if (!catalog && !existsSync(sessionFile)) {
  writeFileSync(sessionFile, `${JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
}

const send = event => process.stdout.write(`${JSON.stringify(event)}\n`);
let turn = Promise.resolve();
const queue = job => { turn = turn.then(job, job); return turn; };

function begin(user) {
  send({ type: 'agent_start' });
  if (user !== undefined) {
    send({ type: 'message_start', message: { role: 'user', content: user } });
    send({ type: 'message_end', message: { role: 'user', content: user } });
  }
}

function end(text) {
  const reply = { role: 'assistant', content: [{ type: 'text', text }], api: 'openai-completions', provider: model.provider, model: model.id,
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20 }, stopReason: 'stop', timestamp: Date.now() };
  send({ type: 'message_start', message: reply });
  send({ type: 'message_end', message: reply });
  send({ type: 'agent_end' });
  send({ type: 'agent_settled', aborted: false });
}

const brain = catalog ? undefined : createBrain({ sessionId, harness: 'pi', selfTurn: work => queue(async () => {
  begin(undefined);
  end(await work());
}) });

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => { brain?.stop(); process.exit(0); });
process.stdin.on('data', chunk => {
  const lines = (buffer + chunk).split('\n');
  buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    const respond = (data, error) => send({ id: command.id, type: 'response', command: command.type, success: error === undefined, data, error });
    switch (command.type) {
      case 'get_state':
        respond({ sessionId, sessionFile, model, thinkingLevel, isStreaming: false, isCompacting: false });
        break;
      case 'get_available_models': respond({ models }); break;
      case 'set_model': {
        const next = models.find(item => item.provider === command.provider && item.id === command.modelId);
        if (!next) { respond(undefined, 'Model refused'); break; }
        model = next;
        respond(model);
        break;
      }
      case 'get_available_thinking_levels': respond({ levels: ['off', 'minimal', 'low', 'medium', 'high'] }); break;
      case 'set_thinking_level': thinkingLevel = command.level; respond(); break;
      case 'get_commands': respond({ commands: [] }); break;
      case 'get_session_stats':
        respond({ sessionId, sessionFile, totalMessages: 0, contextUsage: { tokens: brain?.tokens() ?? 0, contextWindow: model.contextWindow, percent: 1 } });
        break;
      case 'prompt':
      case 'follow_up':
        void queue(async () => {
          if (command.type === 'prompt') respond({ disposition: 'started' });
          begin(command.message);
          const text = brain.prompt(command.message);
          if (command.type === 'follow_up') respond({ disposition: 'queued' });
          end(text);
        });
        break;
      case 'steer': respond({ disposition: 'queued' }); break;
      case 'clear_queue': respond({ steering: [], followUp: [] }); break;
      case 'abort': respond(); break;
      default:
        appendFileSync(join(process.env.FAKE_BUTLER_CONTROL ?? '.', 'errors.log'), `fake pi: unexpected ${command.type}\n`);
        respond(undefined, `fake butler: unexpected ${command.type}`);
    }
  }
});
