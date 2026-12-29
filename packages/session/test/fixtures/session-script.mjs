#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args.includes('--version')) process.exit(0);
const arg = name => args[args.indexOf(name) + 1];
const pi = args.includes('--mode');
const id = arg(args.includes('--resume') ? '--resume' : '--session-id');
const log = join('logs', pi ? 'fakepi.jsonl' : 'fakeclaude.jsonl');
mkdirSync('logs', { recursive: true });
appendFileSync(log, JSON.stringify({ pid: process.pid }) + '\n');
const say = frame => console.log(JSON.stringify(frame));
let delayedUsage;
appendFileSync('launches', JSON.stringify({ args, id, ambient: process.env.SESSION_TEST_ONLY,
  step: process.env.PF_STEP, owner: process.env.OWNER_SETTING, actor: process.env.PF_ACTOR, profile: process.env.PF_PROFILE,
  project: process.env.PF_BUTLER_PROJECT, session: process.env.PF_SESSION_ID, hasToken: !!process.env.PF_BUTLER_TOKEN,
  socket: process.env.PF_DAEMON_SOCKET, configDir: process.env.POLYFORGE_CONFIG_DIR,
  workspaces: process.env.PF_STATION_WORKSPACES,
  names: Object.keys(process.env).filter(name => /^(PF|POLYFORGE)_/.test(name)),
  isolated: !!process.env.PI_CODING_AGENT_DIR, inbox: process.env.CLAUDE_CODE_HARBOR_KITE }) + '\n');
if (args.includes('-p') && (args.includes('--no-session') || args.includes('--no-session-persistence'))) {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  if (prompt === 'interrupt') process.kill(process.pid, 'SIGKILL');
  if (prompt !== 'hello') process.exit(2);
  const usage = pi ? { input: 4, output: 2, cacheRead: 10 } : { input_tokens: 4, output_tokens: 2 };
  say({ type: pi ? 'message_end' : 'assistant', message: { id: 'a', role: 'assistant', usage, content: [{ type: 'text', text: 'done' }] } });
}
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  const fault = /429 Too Many Requests|401 unauthorized|503 Service Temporarily Unavailable/.exec(line);
  if (fault) {
    console.error(fault[0]);
    process.exit(1);
  }
  appendFileSync(log, line + '\n');
  if (pi) {
    const data = cmd.type === 'get_state' ? { sessionId: id, sessionFile: join(arg('--session-dir'), 'script.jsonl') }
      : cmd.type === 'prompt' ? { disposition: 'started' }
      : cmd.type === 'get_session_stats' && delayedUsage ? delayedUsage : {};
    say({ type: 'response', command: cmd.type, success: true, id: cmd.id, data });
    if (cmd.type === 'steer') {
      say({ type: 'message_end', message: { role: 'user', content: cmd.message } });
      say({ type: 'agent_settled', aborted: false });
    }
    if (cmd.type !== 'prompt') continue;
    say({ type: 'agent_start' });
    say({ type: 'message_end', message: { role: 'user', content: cmd.message } });
    if (cmd.message.startsWith('delayed')) {
      if (cmd.message.includes('usage')) delayedUsage = { contextUsage: { tokens: 900, contextWindow: 1000 } };
      setTimeout(() => {
        say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
        say({ type: 'agent_end' });
        say({ type: 'agent_settled', aborted: false });
      }, 40);
      continue;
    }
    if (cmd.message === 'interrupt') process.kill(process.pid, 'SIGKILL');
    if (cmd.message === 'hold') continue;
    if (cmd.message === 'error') {
      say({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'failed' } });
      say({ type: 'agent_settled', aborted: false });
      continue;
    }
    say({ type: 'message_end', message: { role: 'assistant', usage: { input: 4, output: 2, cacheRead: 10 }, content: [{ type: 'text', text: 'done' }] } });
    say({ type: 'agent_end' });
    say({ type: 'agent_settled', aborted: false });
  } else if (cmd.type === 'control_request') {
    say({ type: 'control_response', response: { subtype: 'success', request_id: cmd.request_id, response: {} } });
  } else if (cmd.type === 'user') {
    say({ type: 'system', subtype: 'init', session_id: id });
    if (JSON.stringify(cmd.message).includes('interrupt')) process.kill(process.pid, 'SIGKILL');
    if (JSON.stringify(cmd.message).includes('provider failed')) {
      say({ type: 'result', subtype: 'error_during_execution', is_error: true, api_error_status: 500, result: 'provider failed' });
      continue;
    }
    say({ type: 'command_lifecycle', command_uuid: cmd.uuid, state: 'queued' });
    say({ type: 'command_lifecycle', command_uuid: cmd.uuid, state: 'started' });
    if (JSON.stringify(cmd.message).includes('hold')) {
      say({ type: 'assistant', session_id: id, message: { id: 'pending', role: 'assistant', content: [{ type: 'text', text: 'pending' }] } });
      continue;
    }
    say({ type: 'assistant', session_id: id, message: { id: 'reply', role: 'assistant', usage: { input_tokens: 4, output_tokens: 2 }, content: [{ type: 'text', text: 'done' }] } });
    say({ type: 'result', session_id: id, subtype: 'success' });
  }
}

if (process.env.PF_DAEMON_ID === 'm-g3') setInterval(() => {}, 60_000);
