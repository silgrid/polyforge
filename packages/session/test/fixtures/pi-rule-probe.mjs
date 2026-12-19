#!/usr/bin/env node
// A Node stand-in for Pi that records the launch facts this suite checks (argv, selected environment, cwd and
// readable marker files) and speaks the small RPC, task and draft protocols the host expects. It never contacts a
// provider or reads credentials.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.4.0');
  process.exit(0);
}

const arg = name => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const cwd = process.cwd();
const markers = {};
for (const path of ['AGENTS.md', '../../AGENTS.md', '../../../../AGENTS.md']) {
  try { markers[path] = readFileSync(resolve(cwd, path), 'utf8').trim(); }
  catch { markers[path] = null; }
}
const appendSystemPrompt = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] !== '--append-system-prompt') continue;
  const value = args[i + 1];
  let content = null;
  try { if (value && existsSync(resolve(value))) content = readFileSync(resolve(value), 'utf8'); } catch { /* literal text */ }
  appendSystemPrompt.push({ value, content });
}
const envNames = ['HOME', 'PI_CODING_AGENT_DIR', 'PF_STEP', 'PF_STEP_WORKSPACE_RULES', 'POLYFORGE_SUBAGENT', 'PF_STATION_SESSION', 'CLAUDE_CONFIG_DIR'];
const env = Object.fromEntries(envNames.map(name => [name, process.env[name] ?? null]));
appendFileSync(join(cwd, '.pi-rule-probe.jsonl'), JSON.stringify({ argv: args, cwd, env, markers, appendSystemPrompt }) + '\n');

const oneShot = args.includes('-p') && args.includes('--no-session');
if (oneShot) {
  let prompt = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) prompt += chunk;
  const say = value => process.stdout.write(JSON.stringify(value) + '\n');
  if (args.includes('--system-prompt')) {
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'probe draft' }], stopReason: 'stop' } });
  } else {
    say({ type: 'turn_start' });
    say({ type: 'message_update', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'probe task' }] } });
  }
  process.exit(0);
}

const sessionDir = arg('--session-dir');
const sessionId = arg('--session-id');
const sessionFile = join(sessionDir ?? cwd, `probe_${sessionId ?? 'session'}.jsonl`);
if (sessionDir) {
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(sessionFile, JSON.stringify({ type: 'session', version: 3, id: sessionId, cwd }) + '\n');
}
const say = value => process.stdout.write(JSON.stringify(value) + '\n');
const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const command = JSON.parse(line);
  const respond = (data = {}) => say({ type: 'response', id: command.id, command: command.type, success: true, data });
  if (command.type === 'get_state') {
    respond({
      sessionId, sessionFile,
      model: { provider: 'fixture', id: 'probe' }, thinkingLevel: 'off', isStreaming: false,
    });
  } else if (command.type === 'get_commands') {
    respond({ commands: [] });
  } else if (command.type === 'get_session_stats') {
    respond({});
  } else if (command.type === 'set_steering_mode' || command.type === 'abort') {
    respond({});
  } else if (command.type === 'clear_queue') {
    respond({ steering: [], followUp: [] });
  } else if (command.type === 'prompt') {
    respond({ disposition: 'started' });
    say({ type: 'agent_start' });
    say({ type: 'message_end', message: { role: 'user', content: command.message } });
    say({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'probe ok' }], stopReason: 'stop' } });
    say({ type: 'agent_end' });
    say({ type: 'agent_settled', aborted: false });
  } else {
    respond({});
  }
}
