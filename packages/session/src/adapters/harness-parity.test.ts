// carries: claude.ts pi.ts acp.ts fixtures/claude.mjs fixtures/pi.mjs fixtures/acp.mjs fixtures/harness-parity.claude.json fixtures/harness-parity.pi.json
// Parity of the adapters across the shared harness package: the stdout
// records decoded by packages/session/src/parse, the stdio framed by packages/session/src/frame, Claude's usage folded by
// its ClaudeContextUsage). The same scripted sessions against the fixture CLIs give, event for event, what the adapters
// gave before the move: the goldens were recorded from the adapters as they were (PF_HARNESS_PARITY_RECORD=1 rewrites
// them), with what varies from run to run normalized — the session id, UUIDs (numbered by first appearance), the
// temporary root, the clock (timestamp, startedAt, expiresAt) and a background task's duration.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import { presets } from '../access/index.ts';
import type { Adapter, Runtime } from './types.ts';
import { createAcpAdapter } from './acp.ts';

type Frame = Record<string, any>;
const record = process.env.PF_HARNESS_PARITY_RECORD === '1';
const goldens = new URL('./fixtures/', import.meta.url);
const recordings = new URL('../../../../test/fixtures/transcripts/claude-2.1.319/', import.meta.url);
const opts = { timeout: 60_000 };

/** Sets `vars` (undefined deletes) for this test only. */
function withEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  const previous = Object.keys(vars).map(key => [key, process.env[key]] as const);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** Waits until `ready()` holds, then until no event has come for 200 ms (the adapter read all the fixture wrote). */
async function quiet(events: unknown[], ready: () => boolean = () => true): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'the adapter did not get there');
    await pause(10);
  }
  let seen = -1;
  while (seen !== events.length) {
    seen = events.length;
    await pause(200);
  }
}

const count = (events: Frame[], type: string) => events.filter(event => event.type === type).length;
const uuidPattern = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const clockKeys = new Set(['timestamp', 'startedAt', 'expiresAt']);

/** The transcript with what varies between runs replaced by stable placeholders. */
function normalized(value: unknown, root: string, id: string): unknown {
  const uuids = new Map<string, string>();
  const text = (s: string) => s.replaceAll(root, '<root>').replaceAll(id, '<session>')
    .replace(uuidPattern, uuid => {
      if (!uuids.has(uuid)) uuids.set(uuid, `<uuid ${uuids.size + 1}>`);
      return uuids.get(uuid)!;
    })
    .replace(/duration \d+(?:\.\d+)?s/g, 'duration <s>');
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string') return text(v);
    if (typeof v === 'number' && key && clockKeys.has(key)) return '<clock>';
    if (Array.isArray(v)) return v.map(item => walk(item));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, walk(item, k)]));
    return v;
  };
  return walk(value);
}

/** Compares the transcript with its golden, or writes the golden in record mode. */
async function golden(name: string, transcript: unknown): Promise<void> {
  const path = fileURLToPath(new URL(name, goldens));
  const text = `${JSON.stringify(transcript, null, 1)}\n`;
  if (record) {
    await writeFile(path, text);
    return;
  }
  assert.ok(existsSync(path), `missing golden ${name}: record it with PF_HARNESS_PARITY_RECORD=1`);
  assert.deepEqual(JSON.parse(text), JSON.parse(await readFile(path, 'utf8')));
}

/** One step of a transcript: what the test did, the events since the previous step, and what the runtime answered. */
type Step = { step: string; events: Frame[]; result?: unknown };
/** A transcript: its steps and how many events they hold (every event lands in exactly one step). */
type Log = Step[] & { consumed?: number };

/** Runs `action` and keeps, as one step, the events since the previous step up to when they stopped coming. */
async function step(log: Log, events: Frame[], name: string, action: () => Promise<unknown>, ready?: () => boolean): Promise<void> {
  let result: unknown;
  try {
    const value = await action();
    if (value !== undefined) result = { value };
  } catch (error) {
    result = { error: error instanceof Error ? `${error.constructor.name === 'DeliveryRefused' ? 'DeliveryRefused' : 'Error'}: ${error.message}` : String(error) };
  }
  await quiet(events, ready);
  note(log, events, name, result);
}

/** Adds a step without an action: the events since the previous step, and `result`. */
function note(log: Log, events: Frame[], name: string, result?: unknown): void {
  const from = log.consumed ?? 0;
  log.consumed = events.length;
  log.push({ step: name, events: events.slice(from), ...(result !== undefined ? { result } : {}) });
}

// ---------------- Claude ----------------

async function claudeEnvironment(t: TestContext, permission = '') {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-parity-claude-'));
  const executable = join(root, 'claude.mjs');
  await copyFile(new URL('./fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(cwd);
  await mkdir(stateDir);
  await mkdir(home);
  withEnv(t, {
    PF_STATION_CLAUDE: executable,
    PF_STATION_CLAUDE_FIXTURE_LOG: join(root, 'fixture.jsonl'),
    PF_STATION_CLAUDE_FIXTURE_RECORDINGS: fileURLToPath(recordings),
    PF_STATION_CLAUDE_FIXTURE_REPLAY: undefined,
    PF_STATION_CLAUDE_FIXTURE_PERMISSION: permission || undefined,
    PF_STATION_CLAUDE_FIXTURE_USAGE: undefined,
    PF_STATION_CLAUDE_FIXTURE_IMAGE: undefined,
    HOME: home,
    POLYFORGE_DATA_DIR: join(root, 'pf data'), // the sessions' NODE_COMPILE_CACHE lies under it
    CLAUDE_CONFIG_DIR: undefined,
    CLAUDECODE: undefined,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  });
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const { claude } = await import('./fixtures/claude-adapter.ts') as { claude: Adapter };
  return { root, cwd, stateDir, claude };
}

async function claudeSession(t: TestContext, env: Awaited<ReturnType<typeof claudeEnvironment>>, profile?: 'confirm') {
  const id = randomUUID();
  const events: Frame[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  let runtime: Runtime | undefined;
  t.after(async () => {
    if (!runtime) return;
    runtime.close();
    await exit.promise;
  });
  const started = await env.claude.start({ id, cwd: env.cwd, stateDir: env.stateDir, access: profile && presets.ask,
    onEvent: event => events.push(event), onExit: exit.resolve }).then(value => { runtime = value; return { runtime: value }; },
    (error: Error) => ({ error: error.message }));
  return { id, events, exit: exit.promise, started, runtime: () => runtime! };
}

test('parity (Claude): the scripted session gives, event for event, the adapter\'s events before the move', opts, async t => {
  const env = await claudeEnvironment(t);
  const s = await claudeSession(t, env);
  assert.ok('runtime' in s.started);
  const runtime = s.runtime();
  const log: Log = [];
  const settled = (n: number) => () => count(s.events, 'agent_settled') >= n;
  let turns = 0;
  for (const prompt of ['hello', 'tool sequence', 'subagent sequence', 'usage stats', 'synthetic', 'error', 'background shell',
    'after tool sequence', 'background shell done']) {
    turns++;
    await step(log, s.events, `prompt ${prompt}`, () => runtime.prompt(prompt), settled(turns));
  }
  note(log, s.events, 'options after the turns', runtime.options!());

  // a permission request, allowed once
  turns++;
  await step(log, s.events, 'prompt approve', () => runtime.prompt('approve'), () => count(s.events, 'extension_ui_request') >= 1);
  const approval = s.events.findLast(event => event.type === 'extension_ui_request')!;
  await step(log, s.events, 'answer allow once', () => runtime.answer!(approval.id, { value: '允许一次' }), settled(turns));

  // AskUserQuestion: a select, a multi-select input, then 「其他…」 and its free text
  turns++;
  const dialogs = () => s.events.filter(event => event.type === 'extension_ui_request');
  let shown = dialogs().length;
  await step(log, s.events, 'prompt question', () => runtime.prompt('question'), () => dialogs().length > shown);
  for (const value of ['A — Alpha', 'X， Y', '其他…', ' W ']) {
    const dialog = dialogs().at(-1)!;
    shown = dialogs().length;
    const last = value === ' W ';
    await step(log, s.events, `answer ${value}`, () => runtime.answer!(dialog.id, { value }), last ? settled(turns) : () => dialogs().length > shown);
  }

  // a request withdrawn by Claude
  turns++;
  await step(log, s.events, 'prompt withdraw', () => runtime.prompt('withdraw'), settled(turns));

  // stopping a turn that waits on a permission request
  turns++;
  shown = dialogs().length;
  await step(log, s.events, 'prompt approve (to stop)', () => runtime.prompt('approve'), () => dialogs().length > shown);
  await step(log, s.events, 'abort', () => runtime.abort(), settled(turns));

  // model and effort, between turns
  await step(log, s.events, 'configure sonnet + low', () => runtime.configure!({ model: { id: 'sonnet' }, effort: 'low' } as never));
  note(log, s.events, 'options after configure', runtime.options!());
  await step(log, s.events, 'configure unknown model', () => runtime.configure!({ model: { id: 'no-such-model' } } as never));
  turns++;
  await step(log, s.events, 'prompt hello again', () => runtime.prompt('hello again'), settled(turns));

  // a steer the browser sends while the turn runs
  turns++;
  await step(log, s.events, 'prompt browser-steer', () => runtime.prompt('browser-steer'));
  await step(log, s.events, 'deliver steer', () => runtime.deliver!('look here', 'steer'), settled(turns));
  await step(log, s.events, 'deliver while idle', () => runtime.deliver!('idle', 'steer'));
  await step(log, s.events, 'deliver followUp', () => runtime.deliver!('later', 'followUp'));

  // background work that ends after the turn: Claude's own follow-up turn
  turns += 2;
  await step(log, s.events, 'prompt background wake', () => runtime.prompt('background wake'), settled(turns));

  await step(log, s.events, 'close', async () => { runtime.close(); return (await s.exit)?.message ?? 'clean exit'; });
  await golden('harness-parity.claude.json', normalized(log, env.root, s.id));
});

test('parity (Claude): the confirm profile\'s mode echo, a refused mode, and an exit with its status', opts, async t => {
  const env = await claudeEnvironment(t);
  const log: Log = [];
  const confirm = await claudeSession(t, env, 'confirm');
  assert.ok('runtime' in confirm.started);
  // The golden keeps the point Claude confirmed: 按需确认.
  note(log, confirm.events, 'start confirm', { access: confirm.runtime().access!() === presets.ask ? 'ask' : 'other' });
  await step(log, confirm.events, 'prompt exit', () => confirm.runtime().prompt('exit'), () => count(confirm.events, 'agent_start') >= 1);
  await step(log, confirm.events, 'exit', async () => (await confirm.exit)?.message);

  process.env.PF_STATION_CLAUDE_FIXTURE_PERMISSION = 'refuse';
  const refused = await claudeSession(t, env, 'confirm');
  const second: Log = [];
  note(second, refused.events, 'start confirm, mode refused', refused.started);
  log.push(...second);
  await golden('harness-parity.claude-start.json', normalized(log, env.root, confirm.id));
});

// ---------------- Pi ----------------

async function piSession(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-parity-pi-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const executable = join(root, 'pi.mjs');
  await copyFile(new URL('./fixtures/pi.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  await mkdir(cwd);
  await mkdir(stateDir);
  withEnv(t, { PF_STATION_PI: executable, PF_STATION_PASSWORD: undefined, PI_WEB_PASSWORD: undefined, PF_STATION_PI_FIXTURE_ARGS: undefined,
    PF_STATION_PI_FIXTURE_TRANSCRIPT: undefined, PF_STATION_PI_FIXTURE_COMPACTION: undefined,
    POLYFORGE_DATA_DIR: join(root, 'pf data') }); // the session's NODE_COMPILE_CACHE lies under it
  const { pi } = await import('./pi.ts') as { pi: Adapter };
  const id = randomUUID();
  const events: Frame[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const runtime = await pi.start({ id, cwd, stateDir, access: undefined, onEvent: event => events.push(event), onExit: exit.resolve });
  let exited = false;
  void exit.promise.then(() => { exited = true; });
  t.after(async () => {
    if (exited) return;
    runtime.close();
    await exit.promise;
  });
  return { root, id, events, runtime, exit: exit.promise };
}

test('parity (Pi): the scripted session gives, event for event, the adapter\'s events before the move', opts, async t => {
  const s = await piSession(t);
  const log: Log = [];
  const done = (n: number) => () => count(s.events, 'prompt_done') >= n;
  let prompts = 0;
  for (const prompt of ['你好 hello', 'tool sequence', 'edit sequence', 'report usage', 'settle normally before abort', 'handled before native run']) {
    prompts++;
    await step(log, s.events, `prompt ${prompt}`, () => s.runtime.prompt(prompt), done(prompts));
  }
  await step(log, s.events, 'prompt refuse', () => s.runtime.prompt('refuse'));
  note(log, s.events, 'options', s.runtime.options!());
  await step(log, s.events, 'configure pi-fast', () => s.runtime.configure!({ model: { provider: 'fixture', id: 'pi-fast' } } as never));
  note(log, s.events, 'options after configure', s.runtime.options!());
  await step(log, s.events, 'configure an unknown model', () => s.runtime.configure!({ model: { provider: 'fixture', id: 'nope' } } as never));

  // the browser's queue while a run holds: a steer and a follow-up, then a stop
  prompts++;
  await step(log, s.events, 'prompt browser-queue', () => s.runtime.prompt('browser-queue'));
  await step(log, s.events, 'deliver steer', () => s.runtime.deliver!('queued steer', 'steer'));
  await step(log, s.events, 'deliver followUp', () => s.runtime.deliver!('queued follow-up', 'followUp'));
  await step(log, s.events, 'abort', () => s.runtime.abort(), done(prompts));

  // a steer answered after a refused follow-up, then a stop
  prompts++;
  await step(log, s.events, 'prompt hold before agent_start', () => s.runtime.prompt('hold before agent_start'));
  const steering = s.runtime.deliver!('steering', 'steer', [{ type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' }]);
  await pause(50);
  await step(log, s.events, 'deliver followUp (refused)', () => s.runtime.deliver!('refused follow-up', 'followUp'));
  await step(log, s.events, 'steer answered', () => steering);
  await step(log, s.events, 'abort', () => s.runtime.abort(), done(prompts));

  await step(log, s.events, 'prompt malformed', () => s.runtime.prompt('malformed').catch((error: Error) => `rejected: ${error.message}`));
  await step(log, s.events, 'exit', async () => (await s.exit)?.message);
  await golden('harness-parity.pi.json', normalized(log, s.root, s.id));
});

test('parity (Pi): an exit reports its status and the end of stderr', opts, async t => {
  const s = await piSession(t);
  const log: Log = [];
  await step(log, s.events, 'prompt exit', () => s.runtime.prompt('exit').catch((error: Error) => `rejected: ${error.message}`));
  await step(log, s.events, 'exit', async () => (await s.exit)?.message);
  await golden('harness-parity.pi-exit.json', normalized(log, s.root, s.id));
});

// ---------------- ACP ----------------

test('parity (ACP): the test-injected fixture translates, answers permission and cancels by protocol', opts, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-harness-parity-acp-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const executable = join(root, 'acp.mjs');
  await copyFile(new URL('./fixtures/acp.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const cwd = join(root, 'work');
  const stateDir = join(root, 'state');
  const log = join(root, 'fixture.jsonl');
  await mkdir(cwd);
  await mkdir(stateDir);
  const adapter = createAcpAdapter(() => executable, { env: { S4_ACP_FIXTURE_LOG: log } });
  const events: Frame[] = [];
  const exit = Promise.withResolvers<Error | undefined>();
  const runtime = await adapter.start({ id: randomUUID(), cwd, stateDir, access: undefined,
    onEvent: event => events.push(event), onExit: exit.resolve });
  t.after(() => runtime.close());
  const idle = async () => { while (runtime.options!().busy) await pause(10); };
  const waitEvent = async (match: (event: Frame) => boolean) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const found = events.find(match);
      if (found) return found;
      assert.ok(Date.now() < deadline, 'missing ACP event');
      await pause(10);
    }
  };
  await runtime.prompt('hello');
  await idle();
  await runtime.prompt('rich');
  await idle();
  await runtime.prompt('permission');
  const dialog = await waitEvent(event => event.type === 'extension_ui_request');
  await runtime.answer!(dialog.id, { value: 'Allow once' });
  await idle();
  await runtime.prompt('cancel');
  await runtime.abort();
  await idle();
  runtime.close();
  assert.equal(await exit.promise, undefined);
  assert.equal(events.filter(event => event.type === 'agent_settled').length, 4);
  assert.equal(events.filter(event => event.type === 'agent_settled').at(-1)?.aborted, true);
  assert.equal(events.some(event => event.type === 'prompt_error'), false);
  assert.ok(events.some(event => event.type === 'tool_execution_start' && event.toolCallId === 'tool-rich'));
  assert.ok(events.some(event => event.type === 'tool_execution_end' && event.toolCallId === 'tool-rich'));
  assert.ok(events.some(event => event.type === 'message_end' && event.message?.role === 'assistant'));
  assert.equal(events.some(event => event.type === 'context_usage'), true);
  const received = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Frame)
    .filter(entry => entry.kind === 'recv' && typeof entry.message.method === 'string').map(entry => entry.message.method);
  assert.deepEqual(received, ['initialize', 'session/new', 'session/prompt', 'session/prompt', 'session/prompt', 'session/prompt', 'session/cancel']);
});
