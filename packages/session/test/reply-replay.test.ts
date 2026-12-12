// carries: packages/session/src/host.ts packages/session/src/live-reply.ts packages/session/src/adapters/claude.ts packages/session/src/adapters/pi.ts packages/contract/src/wire/client/wire.ts
// A watch that joins while a reply streams gets the reply so far — its start as it was, with the text up to now at each
// block's place — and then its deltas, as a page that watched all along has it; a reply that ended is not sent again
// (the history has it). With a test runtime, then with each harness's adapter against its fixture CLI.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as pause, setImmediate } from 'node:timers/promises';
import { agentEvent } from '../../contract/src/wire/client/wire.ts';
import { claude } from '../src/adapters/fixtures/claude-adapter.ts';
import { createPiAdapter } from '../src/adapters/pi.ts';
import type { Adapter, RuntimeInput } from '../src/adapters/types.ts';
import { SessionHost } from '../src/host.ts';
import { SessionStore } from '../src/store.ts';

type Event = Record<string, unknown>;
const opts = { timeout: 30_000 };

/** A listener's events and the reply as a page folds them (wire.ts agentEvent, SessionView's blocks). */
function watch(host: SessionHost) {
  const events: Event[] = [];
  const stop = host.subscribe(event => events.push(event));
  // The starts of replies: Pi also starts the user's message.
  const starts = () => events.filter(event => event.type === 'message_start' && (event.message as Event).role === 'assistant').length;
  return { events, stop, starts };
}
function page(events: Event[], id: string) {
  let blocks: Record<number, string> = {};
  let stamp: unknown;
  for (const event of events) {
    const seen = agentEvent(event, id);
    if (seen?.type === 'snapshot') {
      blocks = { ...seen.blocks };
      stamp = seen.reply;
    } else if (seen?.type === 'delta') blocks[seen.index] = (blocks[seen.index] ?? '') + seen.text;
    else if (seen?.type === 'text-end') blocks[seen.index] = seen.text;
    else if (seen?.type === 'message' && seen.message.role === 'assistant') blocks = {};
  }
  return { text: Object.values(blocks).join('\n'), stamp };
}

/** What the at-work line names, as the page reads it (wire.ts `activity`). */
const activityOf = (events: Event[], id: string) => events.flatMap(event => {
  const seen = agentEvent(event, id);
  return seen?.type === 'activity' || seen?.type === 'activity-end' ? [seen] : [];
});

async function root(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pf-reply-replay-')));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const workspace = join(dir, 'work');
  await mkdir(workspace);
  return { dir, workspace, store: new SessionStore(join(dir, 'state')) };
}

/** A session on a test runtime that holds each prompt: `emit` speaks for it. */
async function held(t: TestContext) {
  const { workspace, store } = await root(t);
  const { id } = store.create('pi', workspace);
  let input: RuntimeInput | undefined;
  const adapter: Adapter = {
    available: async () => true,
    async start(started) {
      input = started;
      return {
        async prompt(text) {
          started.onEvent({ type: 'agent_start' });
          started.onEvent({ type: 'message_end', message: { role: 'user', content: text } });
        },
        async abort() { started.onEvent({ type: 'agent_settled', aborted: true }); },
        close() {},
      };
    },
  };
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const first = watch(host);
  host.prompt('hold');
  while (!first.events.some(event => event.type === 'message_end')) await setImmediate();
  const emit = (event: Event) => input!.onEvent(event);
  const delta = (contentIndex: number, text: string) =>
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex, delta: text } });
  return { id, host, first, emit, delta };
}

// Pi's start of a reply (modes/json-event.js): the whole message, content still empty.
const piStart = (timestamp: number) => ({ type: 'message_start', message: { role: 'assistant', content: [], api: 'openai-completions',
  provider: 'zai', model: 'glm-5.3', usage: { input: 10, output: 0 }, stopReason: 'stop', timestamp } });

test('a watch that joins while a reply streams gets its start as it was, with the text so far at each block, then its deltas', opts, async t => {
  const { id, host, first, emit, delta } = await held(t);
  const start = piStart(1_764_900_000_000);
  emit(start);
  emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '想' } });
  delta(1, '前半段，');
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: '前半段，改过。' } });
  delta(3, '第二块');

  const late = watch(host);
  const replayed = late.events.filter(event => event.type === 'message_start');
  assert.deepEqual(replayed, [{ type: 'message_start', message: { ...start.message, content: [
    { type: 'thinking', thinking: '想' }, { type: 'text', text: '前半段，改过。' }, { type: 'thinking', thinking: '' }, { type: 'text', text: '第二块' },
  ] } }]);
  delta(3, '接着流。');
  // Both pages read the reply alike: the whole text so far, under the start's stamp, which keys its rate.
  const stamp = { timestamp: 1_764_900_000_000, provider: 'zai', model: 'glm-5.3' };
  assert.deepEqual(page(late.events, id), { text: '前半段，改过。\n第二块接着流。', stamp });
  assert.deepEqual(page(first.events, id), page(late.events, id));
  assert.equal(first.starts(), 1);
  assert.equal(late.starts(), 1);
});

test('a watch that joins while the model thinks or writes a call\'s arguments gets that too, after the reply so far', opts, async t => {
  const { id, host, emit, delta } = await held(t);
  const update = (assistantMessageEvent: Event) => emit({ type: 'message_update', assistantMessageEvent });
  emit(piStart(1_764_900_000_000));
  delta(0, '先说一句');
  update({ type: 'thinking_start', contentIndex: 1 });
  update({ type: 'toolcall_start', contentIndex: 2, id: 'call-w', toolName: 'Write' });
  update({ type: 'toolcall_delta', contentIndex: 2, id: 'call-w', toolName: 'Write', bytes: 2048 });
  const activity = (events: Event[]) => activityOf(events, id);
  const late = watch(host);
  const at = late.events.findIndex(event => event.type === 'message_start');
  assert.ok(at >= 0);
  // After the reply so far: what the model is at, the call with its size so far.
  assert.deepEqual(activity(late.events.slice(at)), [
    { type: 'activity', index: 1, kind: 'thinking' },
    { type: 'activity', index: 2, kind: 'toolcall', toolName: 'Write', id: 'call-w', bytes: 2048 },
  ]);
  // What ended is not sent again.
  update({ type: 'thinking_end', contentIndex: 1 });
  assert.deepEqual(activity(watch(host).events), [{ type: 'activity', index: 2, kind: 'toolcall', toolName: 'Write', id: 'call-w', bytes: 2048 }]);
  update({ type: 'toolcall_end', contentIndex: 2, id: 'call-w', toolName: 'Write' });
  assert.deepEqual(activity(watch(host).events), []);
});

test('a reply that ended is not sent again; the next one of the turn is; nothing once the turn is over', opts, async t => {
  const { id, host, emit, delta } = await held(t);
  emit(piStart(1_764_900_000_000));
  delta(0, '第一段');
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '第一段' }], timestamp: 1_764_900_000_000 } });
  emit({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'a.md' } });
  // The turn runs on (a tool call), its reply recorded: a watch joining now reads it from the history only.
  assert.equal(host.status().running, true);
  assert.equal(watch(host).starts(), 0);

  // A start the user's own message makes is no reply.
  emit({ type: 'message_start', message: { role: 'user', content: '引导' } });
  assert.equal(watch(host).starts(), 0);
  // The turn's next reply streams: a watch joining gets that one, not the first.
  emit(piStart(1_764_900_005_000));
  delta(0, '第二段');
  const second = watch(host);
  assert.equal(second.starts(), 1);
  assert.deepEqual(page(second.events, id), { text: '第二段', stamp: { timestamp: 1_764_900_005_000, provider: 'zai', model: 'glm-5.3' } });

  // A reply the turn's end finds unended (Claude leaves one without text so) goes with the turn.
  emit({ type: 'agent_settled' });
  assert.equal(host.status().running, false);
  assert.equal(watch(host).starts(), 0);
});

test('a turn that stops mid-reply leaves nothing to replay', opts, async t => {
  const { host, emit, delta } = await held(t);
  emit(piStart(1_764_900_000_000));
  delta(0, '半截');
  await host.abort();
  assert.equal(host.status().running, false);
  assert.equal(watch(host).starts(), 0);
});

test('two watches joining one reply at different points each get it whole, once', opts, async t => {
  const { id, host, first, emit, delta } = await held(t);
  emit(piStart(1_764_900_000_000));
  delta(0, '一');
  const a = watch(host);
  delta(0, '二');
  const b = watch(host);
  delta(0, '三');
  // One leaves; the other and the page that watched all along go on.
  a.stop();
  delta(0, '四');
  assert.deepEqual([a.starts(), b.starts(), first.starts()], [1, 1, 1]);
  assert.equal(page(a.events, id).text, '一二三');
  assert.equal(page(b.events, id).text, '一二三四');
  assert.deepEqual(page(first.events, id), page(b.events, id));
  // Each got the reply once, as it stood when it joined.
  assert.deepEqual(a.events.find(event => event.type === 'message_start'), { type: 'message_start',
    message: { ...piStart(1_764_900_000_000).message, content: [{ type: 'text', text: '一' }] } });
  assert.deepEqual(b.events.find(event => event.type === 'message_start'), { type: 'message_start',
    message: { ...piStart(1_764_900_000_000).message, content: [{ type: 'text', text: '一二' }] } });
});

/**
 * Sets `vars` for this test (undefined deletes): the fixtures' homes, pf's data dir and the harness CLIs all lie under the
 * test's own directory, never the machine's.
 */
function withEnv(t: TestContext, vars: Record<string, string | undefined>) {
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

async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await pause(10);
  }
}

/**
 * The fixture CLI's `stream held` turn through the harness's adapter: a reply stopped mid-stream, a watch joining it, the
 * rest of the reply, then a tool call holding the turn while another watch joins.
 */
async function harnessTurn(t: TestContext, harness: 'claude' | 'pi', adapter: Adapter, workspace: string, store: SessionStore) {
  const { id } = store.create(harness, workspace);
  const host = new SessionHost(store, store.sessions.get(id)!, adapter, workspace);
  t.after(() => host.close());
  const first = watch(host);
  host.prompt('stream held');
  const deltas = () => first.events.filter(event => event.type === 'message_update' &&
    (event.assistantMessageEvent as Event).type === 'text_delta').length;
  await until(() => deltas() === 1, 'the first delta');
  const [original] = first.events.filter(event => event.type === 'message_start' && (event.message as Event).role === 'assistant');
  assert.ok(original);

  const late = watch(host);
  const replayed = late.events.filter(event => event.type === 'message_start');
  // Its thinking so far comes with it: Pi's fixture streams a summary, Claude's a thinking block with none.
  assert.deepEqual(replayed, [{ type: 'message_start', message: { ...original.message as Event,
    content: [{ type: 'thinking', thinking: harness === 'pi' ? '想一想' : '' }, { type: 'text', text: '前半段，' }] } }]);
  await writeFile(join(workspace, '.fixture-release'), '');
  await until(() => first.events.some(event => event.type === 'tool_execution_start'), 'the tool call');
  // The reply's end came to both; until it did, each page had the same text under the same stamp.
  const ended = (events: Event[]) => events.slice(0, events.findIndex(event => event.type === 'message_end' && (event.message as Event).role === 'assistant'));
  const message = original.message as Event;
  const stamp = { timestamp: message.timestamp, provider: message.provider, model: message.model };
  assert.deepEqual(page(ended(late.events), id), { text: '前半段，后半段。', stamp });
  assert.deepEqual(page(ended(first.events), id), page(ended(late.events), id));
  assert.equal(late.starts(), 1);

  // The reply ended; the turn runs on. A watch joining now gets none.
  assert.equal(host.status().running, true);
  const after = watch(host);
  assert.equal(after.starts(), 0);
  await writeFile(join(workspace, '.fixture-release-2'), '');
  await until(() => !host.status().running, 'the end of the turn');
  assert.equal(after.starts(), 0);
  assert.equal(first.starts(), 1);
  return message;
}

test('Claude: a watch joining mid-reply gets the reply so far under its own stamp; one joining after its end gets none', opts, async t => {
  const { dir, workspace, store } = await root(t);
  const executable = join(dir, 'claude.mjs');
  await copyFile(new URL('../src/adapters/fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const home = join(dir, 'home');
  await mkdir(home);
  withEnv(t, {
    PF_STATION_CLAUDE: executable, PF_STATION_CLAUDE_FIXTURE_LOG: join(dir, 'fixture.jsonl'), PF_STATION_CLAUDE_FIXTURE_RECORDINGS: dir,
    PF_STATION_CLAUDE_FIXTURE_REPLAY: '', PF_STATION_CLAUDE_FIXTURE_PERMISSION: '', HOME: home, POLYFORGE_DATA_DIR: join(dir, 'pf data'),
    CLAUDE_CONFIG_DIR: undefined, PI_CODING_AGENT_DIR: undefined, CLAUDECODE: undefined,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  });
  const message = await harnessTurn(t, 'claude', claude, workspace, store);
  assert.equal(message.provider, 'claude');
  assert.equal(message.model, 'fixture-model');
});

test('Claude: a watch joining while the model thinks, then while it writes a call\'s arguments, gets that at once — before any text', opts, async t => {
  const { dir, workspace, store } = await root(t);
  const executable = join(dir, 'claude.mjs');
  await copyFile(new URL('../src/adapters/fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const home = join(dir, 'home');
  await mkdir(home);
  withEnv(t, {
    PF_STATION_CLAUDE: executable, PF_STATION_CLAUDE_FIXTURE_LOG: join(dir, 'fixture.jsonl'), PF_STATION_CLAUDE_FIXTURE_RECORDINGS: dir,
    PF_STATION_CLAUDE_FIXTURE_REPLAY: '', PF_STATION_CLAUDE_FIXTURE_PERMISSION: '', HOME: home, POLYFORGE_DATA_DIR: join(dir, 'pf data'),
    CLAUDE_CONFIG_DIR: undefined, PI_CODING_AGENT_DIR: undefined, CLAUDECODE: undefined,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
  });
  const { id } = store.create('claude', workspace);
  const host = new SessionHost(store, store.sessions.get(id)!, claude, workspace);
  t.after(() => host.close());
  const first = watch(host);
  host.prompt('tool input stream');
  // Claude thinks before it writes any text: no reply streams yet, the page knows only what the model is at.
  await until(() => activityOf(first.events, id).some(item => item.type === 'activity' && item.kind === 'thinking'), 'thinking');
  assert.equal(first.starts(), 0);
  assert.deepEqual(activityOf(watch(host).events, id).map(item => item.type === 'activity' && item.kind), ['thinking']);
  await until(() => activityOf(first.events, id).some(item => item.type === 'activity' && item.kind === 'toolcall' && item.bytes > 0), 'arguments');
  const writing = activityOf(watch(host).events, id);
  assert.equal(writing.length, 1);
  assert.ok(writing[0].type === 'activity' && writing[0].kind === 'toolcall' && writing[0].toolName === 'Write' && writing[0].bytes > 0);
  await until(() => !host.status().running, 'the end of the turn');
  assert.deepEqual(activityOf(watch(host).events, id), []);
});

test('Pi: a watch joining mid-reply gets the reply so far under its own stamp; one joining after its end gets none', opts, async t => {
  const { dir, workspace, store } = await root(t);
  const executable = join(dir, 'pi.mjs');
  await copyFile(new URL('../src/adapters/fixtures/pi.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const home = join(dir, 'home');
  await mkdir(home);
  withEnv(t, { PF_STATION_PI: executable, HOME: home, POLYFORGE_DATA_DIR: join(dir, 'pf data'), PI_CODING_AGENT_DIR: undefined,
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) });
  // No Bundle extensions: the fixture is no Pi they could check.
  const pi = createPiAdapter(undefined, { launch: async () => undefined, startFailed: async () => false, status: async () => ({ state: 'enabled' }) });
  const message = await harnessTurn(t, 'pi', pi, workspace, store);
  assert.equal(message.provider, 'fixture');
  assert.equal(message.model, 'pi-standard');
});
