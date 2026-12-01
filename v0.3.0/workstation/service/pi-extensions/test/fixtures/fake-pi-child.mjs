// A stand-in for `pi --mode json -p …`: it records its argv, prints a session header and JSON events the
// way Pi does, and behaves according to the prompt (the argument after `--`). Like Pi (print mode flushes its
// stdout before it exits) it ends by setting the exit code and letting Node drain stdout; `abrupt` and
// `partial` exit at once instead, the way a crashing child would.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const option = name => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const prompt = argv[argv.indexOf('--') + 1];
const sessionDir = option('--session-dir');
const id = option('--session-id');
mkdirSync(sessionDir, { recursive: true });
writeFileSync(join(sessionDir, 'argv.json'), JSON.stringify(argv));
writeFileSync(join(sessionDir, 'pid'), String(process.pid));
const timestamp = new Date().toISOString();
writeFileSync(join(sessionDir, `${timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`), `${JSON.stringify({ type: 'session', id })}\n`);
const out = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const assistant = (text, extra = {}) => out({
  type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', ...extra },
});

function manyEvents() {
  for (let index = 0; index < 20; index += 1) {
    out({ type: 'tool_execution_start', toolCallId: `t${index}`, toolName: 'bash', args: { command: `echo ${index} ${'x'.repeat(2000)}` } });
    out({ type: 'tool_execution_end', toolCallId: `t${index}`, toolName: 'bash', isError: index % 2 === 1, result: {} });
  }
  assistant('y'.repeat(50 * 1024));
}

out({ type: 'session', version: 3, id, timestamp, cwd: process.cwd() });
out({ type: 'agent_start' });
out({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });

if (prompt === 'ok' || prompt === 'slow') {
  if (prompt === 'slow') await new Promise(done => setTimeout(done, 300));
  out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'a.txt', apiKey: 'secret-value' } });
  out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'read', isError: false, result: {} });
  assistant(`child result for ${prompt}`);
  process.exitCode = 0;
} else if (prompt === 'many') {
  manyEvents();
  process.exitCode = 0;
} else if (prompt === 'fail') {
  process.stderr.write('boom from the child\n');
  process.exitCode = 3;
} else if (prompt === 'error') {
  assistant('', { stopReason: 'error', errorMessage: 'model exploded' });
  process.exitCode = 1;
} else if (prompt === 'hang' || prompt === 'stubborn') {
  if (prompt === 'stubborn') process.on('SIGTERM', () => {});
  out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'sleep 300' } });
  setInterval(() => {}, 1000);
} else if (prompt === 'abrupt') {
  // What `many` prints, then an immediate exit: a large last line may still be queued, and is lost mid-line.
  manyEvents();
  process.exit(0);
} else if (prompt === 'partial') {
  process.stdout.write('{"type":"message_end","message":{"role":"assis', () => process.exit(0));
} else {
  assistant('default');
  process.exitCode = 0;
}
