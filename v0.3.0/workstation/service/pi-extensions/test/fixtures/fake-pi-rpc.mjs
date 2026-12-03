// A stand-in for `pi --mode rpc …` (a fake Pi RPC peer): it records its argv, environment and every command it
// receives in its --session-dir, answers set_steering_mode / get_state / prompt / steer / clear_queue / abort the way
// Pi does (docs/rpc-commands.md), and runs a script chosen by the prompt text. Steers are Pi's queue: delivered
// together (steering mode `all`) at the next step boundary as user messages, never interrupting a step; one queued
// during the final step stays queued after agent_settled, as Pi leaves an idle steer. Closing stdin is the orderly
// exit (code 0).
//
// `--script <name>` instead prints a fixed event sequence and exits (guard tests): `many`, `abrupt`, `partial`.
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const option = name => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const sleep = ms => new Promise(done => setTimeout(done, ms));
const assistantEvent = (text, extra = {}) => ({
  type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra },
});

function manyEvents() {
  for (let index = 0; index < 20; index += 1) {
    out({ type: 'tool_execution_start', toolCallId: `t${index}`, toolName: 'bash', args: { command: `echo ${index} ${'x'.repeat(2000)}` } });
    out({ type: 'tool_execution_end', toolCallId: `t${index}`, toolName: 'bash', isError: index % 2 === 1, result: {} });
  }
  out(assistantEvent('y'.repeat(50 * 1024)));
}

const script = option('--script');
if (script === 'many') {
  manyEvents();
  process.exitCode = 0;
} else if (script === 'abrupt') {
  // What `many` prints, then an immediate exit: a large last line may still be queued, and is lost mid-line.
  manyEvents();
  process.exit(0);
} else if (script === 'partial') {
  process.stdout.write('{"type":"message_end","message":{"role":"assis', () => process.exit(0));
} else if (!script) {
  rpc();
}

function rpc() {
  const sessionDir = option('--session-dir');
  const id = option('--session-id');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'argv.json'), JSON.stringify(argv));
  writeFileSync(join(sessionDir, 'env.json'), JSON.stringify({ POLYFORGE_SUBAGENT: process.env.POLYFORGE_SUBAGENT ?? null }));
  writeFileSync(join(sessionDir, 'pid'), String(process.pid));
  // SA3: every start's argv, and Pi's startup failure for a model it cannot resolve (`--model gone/…`).
  appendFileSync(join(sessionDir, 'argv.log'), `${JSON.stringify(argv)}\n`);
  if (option('--model')?.startsWith('gone/')) {
    process.stderr.write(`Error: Model "${option('--model')}" not found. Use --list-models to see available models.\n`);
    process.exit(1);
  }
  // Like Pi's --session-id: an existing session of that id is opened and continued (SA2: resume).
  const existing = readdirSync(sessionDir).find(name => name.endsWith(`_${id}.jsonl`));
  const sessionFile = join(sessionDir, existing ?? `${new Date().toISOString().replace(/[:.]/g, '-')}_${id}.jsonl`);
  const record = value => appendFileSync(sessionFile, `${JSON.stringify(value)}\n`);
  if (!existing) record({ type: 'session', version: 3, id, cwd: process.cwd() });

  let steeringMode = 'one-at-a-time';
  let queue = [];
  let running = false;
  let aborted = false;
  let stubborn = false;
  let wake = () => {};
  const users = [];
  let prompts = 0;

  const respond = (command, extra = {}) => out({ type: 'response', id: command.id, command: command.type, success: true, ...extra });
  const user = text => {
    users.push(text);
    record({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } });
    out({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
  };
  const assistant = (text, extra = {}) => {
    record({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() } });
    out(assistantEvent(text, extra));
  };
  /** A step boundary: what is queued arrives now (all of it, or one in one-at-a-time mode). */
  const boundary = () => {
    if (!queue.length) return;
    const take = steeringMode === 'all' ? queue.splice(0) : queue.splice(0, 1);
    out({ type: 'queue_update', steering: [...queue], followUp: [] });
    for (const text of take) user(text);
  };
  /** A tool that runs `ms` (forever when undefined) unless aborted. */
  const tool = async (callId, name, args, ms) => {
    out({ type: 'tool_execution_start', toolCallId: callId, toolName: name, args });
    const until = ms === undefined ? Infinity : Date.now() + ms;
    while (!aborted && Date.now() < until) await new Promise(done => { wake = done; setTimeout(done, Math.min(20, until - Date.now())); });
    out({ type: 'tool_execution_end', toolCallId: callId, toolName: name, isError: aborted, result: { content: [{ type: 'text', text: aborted ? 'Command aborted' : 'done' }] } });
  };
  const settle = () => {
    running = false;
    out({ type: 'agent_end' });
    out({ type: 'agent_settled' });
  };

  async function run(message) {
    running = true;
    aborted = false;
    prompts += 1;
    out({ type: 'agent_start' });
    user(message);
    if (prompts > 1) {
      // A follow-up prompt (the extension replaying what stayed queued): answer what it says.
      assistant(`followed up: ${message}`);
      return settle();
    }
    if (message.startsWith('sa2:')) return sa2(message);
    // SA4: the script is the prompt's last line (an isolated or input_files prompt starts with the extension's text).
    const sa4Line = /(?:^|\n)sa4:(\S+)(?: ([^\n]*))?\s*$/.exec(message);
    if (sa4Line) return sa4(sa4Line[1], sa4Line[2] ?? '');
    if (message === 'ok' || message === 'slow') {
      if (message === 'slow') await sleep(300);
      out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt', apiKey: 'secret-value' } });
      out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, result: {} });
      assistant(`child result for ${message}`);
      return settle();
    }
    if (message === 'many') {
      manyEvents();
      return settle();
    }
    if (message === 'fail') {
      process.stderr.write('boom from the child\n');
      process.exit(3);
    }
    if (message === 'crash') {
      // A child that dies in the middle of a tool, as an out-of-memory kill would leave it.
      out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'sleep 1' } });
      await sleep(100);
      process.stderr.write('child crashed\n');
      process.exit(1);
    }
    if (message === 'early-exit') {
      process.exit(0);
    }
    if (message === 'error') {
      assistant('', { stopReason: 'error', errorMessage: 'model exploded' });
      return settle();
    }
    if (message === 'hang' || message === 'stubborn') {
      if (message === 'stubborn') {
        stubborn = true;
        process.on('SIGTERM', () => {});
      }
      await tool('t1', 'bash', { command: 'sleep 300' }, stubborn ? Infinity : undefined);
      if (stubborn) return;
      assistant('', { stopReason: 'aborted', errorMessage: 'Operation aborted' });
      return settle();
    }
    if (message.startsWith('steps')) {
      // `steps <ms>`: a tool of <ms>, a boundary, a second tool of <ms>, a boundary, then the final answer listing
      // every user message seen. A steer queued during the final answer stays queued past agent_settled.
      const ms = Number(message.split(' ')[1] || 400);
      await tool('s1', 'bash', { command: 'step one' }, ms);
      if (aborted) { assistant('', { stopReason: 'aborted' }); return settle(); }
      boundary();
      await tool('s2', 'bash', { command: 'step two' }, ms);
      if (aborted) { assistant('', { stopReason: 'aborted' }); return settle(); }
      boundary();
      await sleep(Number(message.split(' ')[2] || 0));
      assistant(`final; users seen=${JSON.stringify(users)}`);
      return settle();
    }
    assistant('default');
    return settle();
  }

  /**
   * SA2's scripts. `sa2:history[ …]`: answers with every user message of the session file (the history a resume
   * continues), after one tool call. `sa2:wait <ms>`: a tool of <ms>, then `waited <ms>`.
   */
  /**
   * SA4's scripts, run in the child's cwd (an isolated agent's worktree). `sa4:write <file> <text>`: writes the file
   * (one tool call). `sa4:look`: answers `cwd=<cwd>`, changing nothing. `sa4:hold <ms>`: a tool of <ms>, then `held`.
   */
  async function sa4(name, rest) {
    if (name === 'write') {
      const [file, ...words] = rest.split(' ');
      out({ type: 'tool_execution_start', toolCallId: 'w1', toolName: 'write', args: { path: file } });
      writeFileSync(join(process.cwd(), file), `${words.join(' ')}\n`);
      out({ type: 'tool_execution_end', toolCallId: 'w1', toolName: 'write', isError: false, result: {} });
      assistant(`wrote ${file} in ${process.cwd()}`);
      return settle();
    }
    if (name === 'hold') {
      await tool('h1', 'bash', { command: 'hold' }, Number(rest) || 300);
      assistant(aborted ? '' : 'held', aborted ? { stopReason: 'aborted' } : {});
      return settle();
    }
    assistant(`cwd=${process.cwd()}`);
    return settle();
  }

  async function sa2(message) {
    if (message.startsWith('sa2:history')) {
      await tool('h1', 'read', { path: 'history.txt' }, 10);
      const seen = readFileSync(sessionFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(entry => entry.type === 'message' && entry.message.role === 'user').map(entry => entry.message.content[0].text);
      assistant(`history=${JSON.stringify(seen)}`);
      return settle();
    }
    if (message.startsWith('sa2:wait')) {
      const ms = Number(message.split(' ')[1] || 300);
      await tool('w1', 'bash', { command: `sleep ${ms}` }, ms);
      if (aborted) { assistant('', { stopReason: 'aborted' }); return settle(); }
      assistant(`waited ${ms}`);
      return settle();
    }
    assistant(`unknown sa2 script ${message}`);
    return settle();
  }

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const command = JSON.parse(line);
      appendFileSync(join(sessionDir, 'commands.jsonl'), `${line}\n`);
      switch (command.type) {
        case 'set_steering_mode':
          steeringMode = command.mode;
          respond(command);
          break;
        case 'get_state':
          respond(command, { data: { sessionId: id, sessionFile, steeringMode, isStreaming: running, pendingMessageCount: queue.length } });
          break;
        case 'prompt':
          respond(command, { data: { disposition: 'started' } });
          void run(command.message);
          break;
        case 'steer':
          queue.push(command.message);
          out({ type: 'queue_update', steering: [...queue], followUp: [] });
          respond(command, { data: { disposition: 'queued' } });
          break;
        case 'clear_queue': {
          const steering = queue;
          queue = [];
          respond(command, { data: { steering, followUp: [] } });
          break;
        }
        case 'abort':
          if (!stubborn) {
            aborted = true;
            wake();
          }
          respond(command);
          break;
        default:
          out({ type: 'response', id: command.id, command: command.type, success: false, error: `Unknown command: ${command.type}` });
      }
    }
  });
  process.stdin.on('end', () => {
    if (stubborn) return setInterval(() => {}, 1000);
    process.exit(0);
  });
}
