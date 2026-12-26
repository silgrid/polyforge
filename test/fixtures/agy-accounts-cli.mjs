#!/usr/bin/env node
// An Antigravity of a host with several accounts, for tests with a HOME of their own. As the real one does with
// `--app_data_dir <name>` before the subcommand, it keeps its login and its conversations in ~/.gemini/<name>, and it
// writes each run, prompt and exit to ~/agy.jsonl with the login it ran on.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const argv = process.argv.slice(2), home = homedir();
if (argv.includes('--version')) { console.log('1.6.1'); process.exit(0); }
const [name, args] = argv[0] === '--app_data_dir' ? [argv[1], argv.slice(2)] : ['antigravity-cli', argv];
const dir = join(home, '.gemini', name), login = join(dir, 'antigravity-oauth-token'), conversations = join(dir, 'conversations');
const signIn = existsSync(login) ? readFileSync(login, 'utf8') : 'none';
const log = row => appendFileSync(join(home, 'agy.jsonl'), `${JSON.stringify({ ...row, signIn, pid: process.pid })}\n`);
/** Waits for the test to make ~/<name>. */
const told = async name => { while (!existsSync(join(home, name))) await delay(10); };
log({ event: 'run', args: argv, step: process.env.PF_STEP ?? null, actor: process.env.PF_ACTOR ?? null });

switch (args.join(' ')) {
  case 'login --status': process.exit(signIn === 'none' ? 1 : 0);
  case 'login --no-browser':
    console.log('https://antigravity.google/oauth/authorize?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcallback&state=s');
    for await (const _ of createInterface({ input: process.stdin })) break;
    writeFileSync(login, 'login of a new account');
    process.exit(0);
  case 'logout': rmSync(login, { force: true }); process.exit(0);
  case 'usage --json':
    console.log(JSON.stringify({ command: { data: { groups: [{ name: signIn, buckets: [{ id: 'weekly', window: 'weekly', remaining_fraction: 1 }] }] } } }));
    process.exit(0);
}
const file = id => join(conversations, `${id}.jsonl`);
if (args[0] === 'conversations') { rmSync(file(args.at(-1))); process.exit(0); }
if (args.join(' ') !== 'acp') throw new Error(`Not a command of this Antigravity: ${argv.join(' ')}`);

let session;
const say = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const models = { currentModelId: 'fixture', availableModels: [{ modelId: 'fixture', name: signIn }] };
async function answer({ id, method, params }) {
  const result = value => say({ id, result: value });
  const error = message => say({ id, error: { code: -32000, message } });
  if (method === 'initialize') result({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } });
  else if (method === 'session/new') {
    session = `conversation-${process.pid}`;
    mkdirSync(conversations, { recursive: true });
    writeFileSync(file(session), '');
    log({ event: 'new', session });
    if (existsSync(join(home, 'hold-new'))) await told('go');
    result({ sessionId: session, models });
  } else if (method === 'session/resume') {
    log({ event: 'resume', session: params.sessionId });
    if (existsSync(join(home, 'refuse'))) return error(`${signIn} may not open this conversation.`);
    if (!existsSync(file(params.sessionId))) return error('No such conversation.');
    session = params.sessionId;
    result({ models });
  } else if (method === 'session/set_model') {
    if (params.modelId === 'only-default' && name !== 'antigravity-cli') error(`${signIn} has no model only-default.`);
    else result({});
  } else if (method === 'session/prompt') {
    const text = params.prompt.map(block => block.text).join('');
    log({ event: 'prompt', session, text });
    appendFileSync(file(session), `${JSON.stringify({ text, signIn })}\n`);
    if (text.includes('hold')) await told('go');
    say({ method: 'session/update', params: { sessionId: session,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${signIn}: ${text}` } } } });
    result({ stopReason: 'end_turn' });
  }
}
for await (const line of createInterface({ input: process.stdin })) void answer(JSON.parse(line));
// The host closed its input: like the real one it takes a moment to go.
await delay(100);
log({ event: 'exit', session });
process.exit(0);
