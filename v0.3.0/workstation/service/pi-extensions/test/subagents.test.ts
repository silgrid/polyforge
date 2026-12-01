// carries: v0.3.0/workstation/service/pi-extensions/subagents/* v0.3.0/workstation/service/pi-extensions/common.ts
// The Agent tool with a fake `pi` and a fake child Pi (fixtures/fake-pi-child.mjs) behind the real guard:
// child arguments, progress details the host projection accepts, foreground stop, background entries and
// wake, the host's stop, the host's death, recovery and shutdown. No Pi needed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { subagentProjection } from '../../tool-projection.ts';
import { procStartTime } from '../common.ts';
import type { ToolResult } from '../common.ts';
import { registerSubagents } from '../subagents/index.ts';
import { spawnGuarded } from '../subagents/guard.ts';
import { BUILTIN_PROFILES } from '../subagents/profiles.ts';
import {
  SUBAGENT_ENTRY_TYPE, SUBAGENT_NOTIFICATION_TYPE, UPDATE_MAX_BYTES, childArgs, parseAgentParams, piInvocation,
} from '../subagents/runtime.ts';
import { fakePi, groupAlive, pollUntil } from './helpers.ts';

type Context = { after(fn: () => unknown): void };
const fakeChild = fileURLToPath(new URL('./fixtures/fake-pi-child.mjs', import.meta.url));

async function setup(t: Context, graceMs = 2_000) {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-'));
  const fake = fakePi();
  const agents = registerSubagents(fake.pi, {
    root, invocation: { command: process.execPath, args: [fakeChild] }, graceMs, wakePollMs: 10,
  });
  const ctx = fake.ctx('session-1', root);
  t.after(async () => {
    await fake.emit('session_shutdown', ctx);
    await rm(root, { recursive: true, force: true });
  });
  await fake.emit('session_start', ctx);
  const updates: ToolResult[] = [];
  const call = (params: Record<string, unknown>, signal?: AbortSignal) =>
    fake.tools.get('Agent')!.execute('tool-1', params, signal, update => updates.push(update), ctx);
  return { root, fake, agents, ctx, call, updates };
}

const argvOf = (sessionFile: string) => JSON.parse(readFileSync(join(sessionFile, '..', 'argv.json'), 'utf8')) as string[];

test('the child runs with a clean context: no extensions, skills, prompt templates or MCP, its own session dir', () => {
  const profile = BUILTIN_PROFILES.get('explore')!;
  const args = childArgs({ sessionDir: '/d/s/a', agentId: 'a', profile, model: 'p/m', thinking: 'off', prompt: '--not-a-flag' });
  for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp', '--no-approve', '--offline', '-p']) {
    assert.ok(args.includes(flag), flag);
  }
  const value = (flag: string) => args[args.indexOf(flag) + 1];
  assert.equal(value('--mode'), 'json');
  assert.equal(value('--session-dir'), '/d/s/a');
  assert.equal(value('--session-id'), 'a');
  assert.equal(value('--tools'), 'read,grep,find,ls,bash');
  assert.equal(value('--model'), 'p/m');
  assert.equal(value('--thinking'), 'off');
  assert.match(value('--append-system-prompt'), /exploration subagent/);
  // The prompt comes after `--`, so a prompt that looks like a flag stays a prompt.
  assert.deepEqual(args.slice(-2), ['--', '--not-a-flag']);
  assert.equal(args.includes('--no-session'), false);
});

test('two built-in profiles; general-purpose is the default with the full tool set', () => {
  assert.deepEqual([...BUILTIN_PROFILES.keys()], ['general-purpose', 'explore']);
  assert.deepEqual(BUILTIN_PROFILES.get('general-purpose')!.tools, ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']);
});

test('Agent parameters are checked', () => {
  assert.deepEqual(parseAgentParams({ description: ' d ', prompt: ' p ' }), { description: 'd', prompt: 'p' });
  assert.throws(() => parseAgentParams({ description: '', prompt: 'p' }), /description/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: '' }), /prompt/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', subagent_type: 'planner' }), /unknown subagent_type "planner"; available: general-purpose, explore/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'p', run_in_background: 'yes' }), /boolean/);
  assert.throws(() => parseAgentParams({ description: 'd', prompt: 'x'.repeat(101 * 1024) }), /exceeds 100 KiB/);
});

test('the child Pi is the one running this extension', () => {
  assert.deepEqual(piInvocation(fakeChild, '/usr/bin/node'), { command: '/usr/bin/node', args: [fakeChild] });
  assert.deepEqual(piInvocation('/$bunfs/root/pi', '/opt/pi/pi'), { command: '/opt/pi/pi', args: [] });
  assert.deepEqual(piInvocation('/nonexistent/pi-cli.js', '/usr/bin/node'), { command: 'pi', args: [] });
});

test('the extension registers Agent only and handshakes in RPC mode', async t => {
  const { fake } = await setup(t);
  assert.deepEqual([...fake.tools.keys()], ['Agent']);
  const schema = fake.tools.get('Agent')!.parameters as any;
  assert.deepEqual(schema.required, ['description', 'prompt']);
  assert.deepEqual(schema.properties.subagent_type.enum, ['general-purpose', 'explore']);
  assert.deepEqual(JSON.parse(fake.notes[0]), { polyforgeExtension: 'subagents', protocol: 1, version: '1.0.0', tools: ['Agent'] });
});

test('a foreground Agent streams details the host projection accepts and returns the child result', async t => {
  const { root, call, updates, fake } = await setup(t);
  const result = await call({ description: 'read a', prompt: 'ok', subagent_type: 'explore' });
  assert.equal(result.content[0].text, 'child result for ok');
  const details = result.details as any;
  assert.equal(details.status, 'completed');
  assert.ok(details.sessionFile.startsWith(join(root, 'subagents', 'session-1', details.agentId) + '/'));
  assert.ok(existsSync(details.sessionFile));
  const statuses = updates.map(update => (update.details as any).status);
  assert.equal(statuses[0], 'running');
  assert.equal(statuses.at(-1), 'completed');
  for (const update of updates) {
    const value = update.details as any;
    assert.equal(value.kind, 'polyforge-subagent');
    assert.equal(value.background, false);
    assert.equal(value.subagentType, 'explore');
    assert.ok(subagentProjection(value), JSON.stringify(value));
  }
  const last = updates.at(-1)!.details as any;
  const { status, toolCount, tools, result: projected } = subagentProjection(last)!;
  assert.deepEqual({ status, toolCount, tools, result: projected }, {
    status: 'completed', toolCount: 1, tools: [{ name: 'read', status: 'success', args: { path: 'a.txt' } }], result: 'child result for ok',
  });
  // The child received the clean-context flags, the parent's model and thinking level, and the prompt.
  const argv = argvOf(details.sessionFile);
  for (const flag of ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-mcp']) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf('--model') + 1], 'fixture/station-fixture');
  assert.equal(argv[argv.indexOf('--thinking') + 1], 'off');
  assert.equal(argv.at(-1), 'ok');
  // A foreground agent writes no entry and wakes nobody.
  assert.equal(fake.entries.length, 0);
  assert.equal(fake.messages.length, 0);
});

test('progress updates stay under the host bound however many tool calls the child makes', async t => {
  const { call, updates } = await setup(t);
  const result = await call({ description: 'many', prompt: 'many' });
  for (const update of updates) {
    assert.ok(Buffer.byteLength(JSON.stringify(update)) <= UPDATE_MAX_BYTES);
    assert.ok((update.details as any).tools.length <= 12);
  }
  assert.equal((updates.at(-1)!.details as any).toolCount, 20);
  assert.match(result.content[0].text, /\[Result truncated at 32 KiB; the full transcript is .*\.jsonl\]$/);
});

test('a failing child makes the tool fail with its stderr; a model error with its message', async t => {
  const { call, updates } = await setup(t);
  await assert.rejects(call({ description: 'fail', prompt: 'fail' }), /Agent failed: The subagent exited with code 3/);
  assert.equal((updates.at(-1)!.details as any).status, 'failed');
  await assert.rejects(call({ description: 'error', prompt: 'error' }), /Agent failed: model exploded/);
});

test('Stop (the tool signal) stops a foreground child and its group', async t => {
  const { call, updates } = await setup(t);
  const controller = new AbortController();
  const running = call({ description: 'hang', prompt: 'hang' }, controller.signal);
  await pollUntil(() => updates.some(update => (update.details as any).toolCount === 1), 'the child to start');
  const childPid = Number(readFileSync(join((updates.at(-1)!.details as any).sessionFile, '..', 'pid'), 'utf8'));
  assert.notEqual(procStartTime(childPid), null);
  controller.abort();
  await assert.rejects(running, /Agent stopped/);
  const last = updates.at(-1)!.details as any;
  assert.equal(last.status, 'stopped');
  assert.ok(subagentProjection(last));
  await pollUntil(() => procStartTime(childPid) === null, 'the child to be gone');
});

test('a child that ignores SIGTERM is killed with its group after the grace period', async t => {
  const { call, updates } = await setup(t, 300);
  const controller = new AbortController();
  const running = call({ description: 'stubborn', prompt: 'stubborn' }, controller.signal);
  await pollUntil(() => updates.some(update => (update.details as any).toolCount === 1), 'the child to start');
  const started = Date.now();
  controller.abort();
  await assert.rejects(running, /Agent stopped/);
  assert.ok(Date.now() - started < 3_000);
});

test('the guard report survives a busy reader and a child that exits mid-line (no false SIGKILL)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-guard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = async (prompt: string) => {
    const lines: string[] = [];
    const child = spawnGuarded({
      command: process.execPath, args: [fakeChild, '--session-dir', join(dir, prompt), '--session-id', 'a', '--', prompt],
      cwd: dir, env: process.env, onLine: line => lines.push(line),
    });
    // The reader stays busy while the child writes and exits, as a loaded test run (or a busy Pi) does.
    const until = Date.now() + 300;
    while (Date.now() < until) { /* busy */ }
    return { exit: await child.done, lines };
  };
  const many = await run('many');
  assert.deepEqual(many.exit, { code: 0, signal: null, reason: null });
  const events = many.lines.map(line => JSON.parse(line));
  assert.equal(events.at(-1).message.content[0].text.length, 50 * 1024, 'the last, largest line arrives whole');
  // A child that dies with output still queued, or mid-line: its exit status still arrives.
  assert.deepEqual((await run('abrupt')).exit, { code: 0, signal: null, reason: null });
  const partial = await run('partial');
  assert.deepEqual(partial.exit, { code: 0, signal: null, reason: null });
  assert.equal(partial.lines.at(-1), '{"type":"message_end","message":{"role":"assis');
});

test('a background Agent returns at once, writes running and completed entries, and wakes the idle session with its result', async t => {
  const { root, call, fake, agents } = await setup(t);
  fake.idle = false;
  const result = await call({ description: 'slow child', prompt: 'slow', run_in_background: true });
  assert.match(result.content[0].text, /^Started background agent [0-9a-f-]{36} \(general-purpose\): slow child/);
  assert.equal((result.details as any).status, 'running');
  assert.equal((result.details as any).background, true);
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.equal(running.status, 'running');
  assert.equal(running.toolCallId, 'tool-1');
  assert.equal(running.description, 'slow child');
  assert.equal(running.subagentType, 'general-purpose');
  assert.ok(running.sessionFile.startsWith(join(root, 'subagents', 'session-1', running.agentId) + '/'));
  assert.equal(procStartTime(running.childPid), running.childStart);
  await pollUntil(() => fake.entriesOf(SUBAGENT_ENTRY_TYPE).length === 2, 'the completed entry');
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE)[1].status, 'completed');
  await delay(60);
  assert.equal(fake.messages.length, 0, 'no wake mid-turn');
  fake.idle = true;
  await agents.settled();
  const { message, options } = fake.messages[0];
  assert.equal(message.customType, SUBAGENT_NOTIFICATION_TYPE);
  assert.match(message.content, /^Background agent `[0-9a-f]{8}` \(general-purpose\) completed: slow child\nduration [0-9.]+s · transcript: .*\.jsonl\n\nResult:\nchild result for slow$/);
  assert.deepEqual(options, { deliverAs: 'followUp', triggerTurn: true });
  const record = JSON.parse(readFileSync(join(root, 'subagents', 'session-1', running.agentId, 'agent.json'), 'utf8'));
  assert.equal(record.status, 'completed');
});

test('the host stops a background Agent with SIGTERM to its guard: stopped entry and a wake', async t => {
  const { call, fake, agents } = await setup(t);
  await call({ description: 'hang', prompt: 'hang', run_in_background: true });
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.equal(procStartTime(running.childPid), running.childStart);
  process.kill(running.childPid, 'SIGTERM');
  await pollUntil(() => fake.entriesOf(SUBAGENT_ENTRY_TYPE).length === 2, 'the stopped entry');
  await agents.settled();
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE)[1].status, 'stopped');
  assert.match(fake.messages[0].message.content, /was stopped: hang/);
  assert.equal(groupAlive(running.childPid), false);
});

test('at most four background agents per session', async t => {
  const { call } = await setup(t);
  for (let index = 0; index < 4; index += 1) await call({ description: `hang ${index}`, prompt: 'hang', run_in_background: true });
  await assert.rejects(call({ description: 'fifth', prompt: 'hang', run_in_background: true }), /already runs 4 background agents/);
});

test('session_shutdown stops background agents: stopped entries, no wake', async t => {
  const { call, fake, ctx, agents } = await setup(t);
  await call({ description: 'hang', prompt: 'hang', run_in_background: true });
  const [running] = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  await fake.emit('session_shutdown', ctx);
  await agents.settled();
  assert.equal(groupAlive(running.childPid), false);
  assert.equal(fake.entriesOf(SUBAGENT_ENTRY_TYPE).at(-1).status, 'stopped');
  assert.equal(fake.messages.length, 0);
  await assert.rejects(call({ description: 'late', prompt: 'ok' }), /shutting down/);
});

test('session_start marks an orphaned running background agent interrupted; a live guard is left alone', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-subagents-recover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const write = (agentId: string, childPid: number, childStart: number | null) => {
    const dir = join(root, 'subagents', 'session-1', agentId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent.json'), JSON.stringify({
      agentId, sessionId: 'session-1', toolCallId: 't', description: agentId, subagentType: 'explore', status: 'running',
      startedAt: 1, endedAt: null, sessionFile: null, childPid, childStart, error: null,
    }));
  };
  write('dead', 2 ** 22 + 3, 7);
  write('alive', process.pid, procStartTime(process.pid));
  const fake = fakePi();
  registerSubagents(fake.pi, { root });
  await fake.emit('session_start', fake.ctx('session-1', root));
  const entries = fake.entriesOf(SUBAGENT_ENTRY_TYPE);
  assert.deepEqual(entries.map(entry => [entry.agentId, entry.status]), [['dead', 'interrupted']]);
  assert.match(entries[0].error, /Interrupted/);
  assert.equal(fake.messages.length, 0);
});

test('the guard takes the child and its group down when the parent Pi is SIGKILLed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-subagents-host-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lib = fileURLToPath(new URL('../subagents/guard.ts', import.meta.url));
  const hostPath = join(dir, 'host.mts');
  await writeFile(hostPath, `import { spawnGuarded } from ${JSON.stringify(lib)};
const child = spawnGuarded({ command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000); process.on("SIGTERM", () => {})'],
  cwd: ${JSON.stringify(dir)}, env: process.env, graceMs: 300, onLine: () => {} });
await child.ready;
process.stdout.write('READY ' + child.pid + '\\n');
setInterval(() => {}, 1000);
`);
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', hostPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { host.kill('SIGKILL'); } catch { /* gone */ } });
  let output = '';
  host.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  await pollUntil(() => /READY \d+/.test(output), 'the host to report its child');
  const pgid = Number(/READY (\d+)/.exec(output)![1]);
  assert.ok(groupAlive(pgid));
  process.kill(host.pid!, 'SIGKILL');
  await pollUntil(() => !groupAlive(pgid), 'the group to die with its host');
});
