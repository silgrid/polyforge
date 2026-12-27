#!/usr/bin/env node
// A Claude Code of a host with several accounts, for tests with a HOME of their own. It takes its sign-in in the real one's
// order (a token in `--settings`, settings.json or the environment, then the login of its config directory), keeps a
// session's history under `projects`, and writes each start, prompt and exit to ~/claude.jsonl with that sign-in.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2), home = homedir();
if (args.includes('--version')) { console.log('2.1.355 (Claude Code)'); process.exit(0); }
const after = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const read = path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const dir = process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), login = join(dir, '.credentials.json');
const env = { ...process.env, ...JSON.parse(read(join(dir, 'settings.json')) || '{}').env, ...JSON.parse(after('--settings') ?? '{}').env };
const signIn = env.ANTHROPIC_AUTH_TOKEN ? `token for ${env.ANTHROPIC_BASE_URL}` : read(login) || 'none';
const log = row => appendFileSync(join(home, 'claude.jsonl'), `${JSON.stringify({ ...row, signIn, pid: process.pid })}\n`);
const say = frame => console.log(JSON.stringify(frame));

if (args.includes('auth')) {
  if (args.at(-1) === 'login') {
    console.log(`https://claude.ai/oauth/authorize?z-${'aB3_-'.repeat(8)}xyz`);
    for await (const _ of createInterface({ input: process.stdin })) break;
    writeFileSync(login, 'login of a new account');
    process.exit(0);
  }
  if (args.at(-1) === 'logout') { rmSync(login, { force: true }); process.exit(0); }
  const authMethod = signIn.startsWith('token') ? 'oauth_token' : signIn === 'none' ? 'none' : 'claude.ai';
  console.log(JSON.stringify({ loggedIn: authMethod !== 'none', authMethod, ...(authMethod === 'claude.ai' && { email: 'owner@example.invalid' }) }));
  process.exit(authMethod === 'none' ? 1 : 0);
}

const kind = args.includes('--permission-mode') && args.includes('--no-session-persistence') ? 'task'
  : args.includes('--no-session-persistence') ? 'probe' : args.includes('--safe-mode') ? 'step' : 'session';
const session = after('--resume') ?? after('--session-id');
log({ event: 'start', kind, session, resumed: args.includes('--resume'), args, configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  dialog: process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG ?? null });

if (kind === 'task') {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  log({ event: 'prompt', kind, text });
  say({ type: 'assistant', message: { id: 'a', role: 'assistant', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: signIn }] } });
  say({ type: 'result', subtype: 'success', is_error: false, result: signIn });
  process.exit(0);
}

const history = session && join(dir, 'projects', 'fixture', `${session}.jsonl`);
if (history && existsSync(history) !== args.includes('--resume')) throw new Error('No history to resume, or one it was not told of.');
const frame = value => say({ session_id: session, ...value });
/** Waits for the test to make ~/<name>. */
const told = async name => { while (!existsSync(join(home, name))) await delay(10); };
let told429 = '';
async function prompt(command) {
  const { content } = command.message, text = typeof content === 'string' ? content : content.find(block => block.type === 'text').text;
  log({ event: 'prompt', kind, session, text });
  mkdirSync(join(dir, 'projects', 'fixture'), { recursive: true });
  appendFileSync(history, `${JSON.stringify({ text, signIn })}\n`);
  frame({ type: 'system', subtype: 'init', model: 'fixture', permissionMode: after('--permission-mode'), tools: [] });
  for (const state of ['queued', 'started']) frame({ type: 'command_lifecycle', command_uuid: command.uuid, state });
  if (text.includes('hold')) await told('go');
  const usage = { input_tokens: 1, output_tokens: 1 };
  if (text.includes('background')) {
    frame({ type: 'assistant', message: { id: 'b', role: 'assistant', usage, content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'serve', run_in_background: true } }] } });
    frame({ type: 'system', subtype: 'task_started', task_id: 'bg', tool_use_id: 'toolu_bg', task_type: 'local_bash', description: 'serve' });
    frame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Command running in background with ID: bg' }] } });
    void told('bg-end').then(() => frame({ type: 'system', subtype: 'task_notification', task_id: 'bg', tool_use_id: 'toolu_bg', status: 'stopped' }));
  }
  // ~/limit names the sign-in whose allowance is used up, ~/reset when it is back, in seconds: told once for each time, as
  // Claude Code does, and not at all without the file, as for another 429.
  if (read(join(home, 'limit')) === signIn) {
    const reset = read(join(home, 'reset'));
    if (reset && reset !== told429) frame({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Number(reset), rateLimitType: 'five_hour' } });
    told429 = reset;
    const words = reset ? "You've hit your 5-hour limit · resets 4:04pm (UTC)" : 'API Error: Request rejected (429)';
    frame({ type: 'assistant', error: 'rate_limit', message: { id: command.uuid, role: 'assistant', usage, content: [{ type: 'text', text: words }] } });
    frame({ type: 'result', subtype: 'success', is_error: true, api_error_status: 429, result: words, user_message_uuids: [command.uuid] });
    return frame({ type: 'command_lifecycle', command_uuid: command.uuid, state: 'completed' });
  }
  if (told429) frame({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  told429 = '';
  if (text.includes('no model')) {
    frame({ type: 'result', subtype: 'success', is_error: true, user_message_uuids: [command.uuid],
      result: "There's an issue with the selected model (fixture). It may not exist or you may not have access to it. Run --model to pick a different model." });
    return frame({ type: 'command_lifecycle', command_uuid: command.uuid, state: 'completed' });
  }
  frame({ type: 'assistant', message: { id: command.uuid, role: 'assistant', usage, content: [{ type: 'text', text: `${signIn}: ${text}` }] } });
  frame({ type: 'result', subtype: 'success', is_error: false, result: 'done', user_message_uuids: [command.uuid] });
  frame({ type: 'command_lifecycle', command_uuid: command.uuid, state: 'completed' });
}
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.type === 'user') void prompt(command);
  else {
    const { subtype, mode } = command.request;
    const response = subtype === 'initialize' ? { models: [{ value: 'fixture', displayName: signIn }], commands: [{ name: 'review', description: signIn }] }
      : mode ? { mode } : {};
    say({ type: 'control_response', response: { subtype: 'success', request_id: command.request_id, response } });
  }
}
// The host closed its input: it writes what it has and goes, slowly when the test says so.
if (existsSync(join(home, 'slow'))) { log({ event: 'closing', kind, session }); await told('gone'); }
log({ event: 'exit', kind, session });
process.exit(0);
