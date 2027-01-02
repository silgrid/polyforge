import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { sessions, type Adapter, type NextDispatchInput } from '../index.ts';
import { createAcpAdapter } from '../src/adapters/acp.ts';
import type { TurnLimits } from '../src/service/watch.ts';

type Frame = Record<string, any>;
const principal = { kind: 'butler' } as const;
const profile = { kind: 'step' as const, env: {} };
const fixture = new URL('../src/adapters/fixtures/acp.mjs', import.meta.url);
const opts = { timeout: 30_000 };

async function setup(t: TestContext, config: {
  args?: readonly string[];
  limits?: TurnLimits;
  takeNext?: (input: { id: string; token: string; dispatch?: string }) => Promise<NextDispatchInput | undefined>;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-acp-step-'));
  const cwd = join(root, 'work');
  const state = join(root, 'state');
  const executable = join(root, 'acp.mjs');
  const log = join(root, 'fixture.jsonl');
  await mkdir(cwd);
  await mkdir(state);
  await copyFile(fixture, executable);
  await chmod(executable, 0o700);
  const adapter = createAcpAdapter(() => executable, {
    args: config.args, env: { S4_ACP_FIXTURE_LOG: log },
  });
  const published: Frame[] = [];
  const service = sessions({
    state, workspace: root, adapters: { pi: adapter, claude: adapter } as Record<'pi' | 'claude', Adapter>,
    limits: config.limits ?? { silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 },
    ...(config.takeNext ? { takeNextForDispatch: config.takeNext } : {}),
    publish: (_topic, kind, data) => { published.push({ kind, ...data }); },
  });
  let id: string | undefined;
  t.after(async () => {
    if (id) await service.stop(principal, { id }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  async function start() {
    id = (await service.start(principal, { harness: 'pi', cwd, profile })).id;
    return id;
  }
  async function entries(): Promise<Frame[]> {
    const text = await readFile(log, 'utf8').catch(() => '');
    return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line) as Frame) : [];
  }
  const kind = (name: string) => published.filter(event => event.kind === name);
  return { root, cwd, state, log, service, published, start, entries, kind };
}

const methods = (entries: Frame[], pid?: number) => entries
  .filter(entry => (pid === undefined || entry.pid === pid) && entry.kind === 'recv' && typeof entry.message?.method === 'string')
  .map(entry => entry.message.method as string);

async function waitFor(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`missing ${what}`);
    await pause(10);
  }
}

test('two ACP sub-rounds in one dispatch settle once, echo history once and keep the same process and token', opts, async t => {
  const requests: { id: string; token: string; dispatch?: string }[] = [];
  let calls = 0;
  const h = await setup(t, { takeNext: async request => {
    requests.push(request);
    calls++;
    return calls === 1 ? { text: 'next-1', sendId: 'next-1', dispatch: 'wi/demo/fix' } : undefined;
  } });
  const id = await h.start();
  const seen: Frame[] = [];
  const off = h.service.subscribe(principal, { id }, event => seen.push(event));
  t.after(() => off());
  await h.service.turn(principal, { id, text: 'brief', sendId: 'brief-1', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.id, id);
  assert.equal(requests[0]!.dispatch, 'wi/demo/fix');
  assert.equal(requests[1]!.token, requests[0]!.token);
  assert.equal(h.kind('step.ended').length, 1);
  assert.equal(seen.filter(event => event.type === 'agent_settled').length, 1);
  const history = h.service.history(principal, { id, tail: 30 });
  const users = history.rows.filter(row => row.kind === 'message' && row.message.role === 'user');
  assert.deepEqual(users.map(row => row.kind === 'message' && row.message.requestId), ['brief-1', 'next-1']);
  const log = await h.entries();
  const launches = log.filter(entry => entry.kind === 'launch');
  assert.equal(launches.length, 1);
  const pid = launches[0]!.pid;
  assert.deepEqual(methods(log, pid), ['initialize', 'session/new', 'session/prompt', 'session/prompt']);
  const prompts = log.filter(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/prompt');
  assert.deepEqual(prompts.map(entry => entry.message.params.prompt[0].text), ['brief', 'next-1']);
  assert.ok(!methods(log, pid).includes('session/load'));
  assert.equal(h.service.hosts.get(id)!.status().running, false);

  await h.service.stop(principal, { id });
  await h.service.resume(principal, { id, profile });
  await h.service.turn(principal, { id, text: 'resumed', sendId: 'resumed-1', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  const after = await h.entries();
  const secondPid = after.filter(entry => entry.kind === 'launch').at(-1)!.pid;
  assert.notEqual(secondPid, pid);
  assert.deepEqual(methods(after, secondPid), ['initialize', 'session/resume', 'session/prompt']);
  assert.equal(after.filter(entry => entry.kind === 'launch').length, 2);
  const usersAfter = h.service.history(principal, { id, tail: 30 }).rows
    .filter(row => row.kind === 'message' && row.message.role === 'user');
  assert.deepEqual(usersAfter.map(row => row.kind === 'message' && row.message.requestId), ['brief-1', 'next-1', 'resumed-1']);
});

test('a stuck ACP tool reports step.stalled with tool_hung while keeping the session alive', opts, async t => {
  const h = await setup(t, { limits: { toolWindowMs: 100, silenceWindowMs: 600_000, stepTimeoutMs: 0, stallWindowMs: -1 } });
  const id = await h.start();
  const running = h.service.turn(principal, { id, text: 'tool-hang', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  void running.catch(() => {});
  await waitFor(() => h.kind('step.stalled').length > 0 || h.kind('step.ended').length > 0, 'tool_hung stall');
  assert.equal(h.kind('step.stalled').length, 1);
  assert.equal(h.kind('step.stalled')[0]!.cause, 'tool_hung');
  assert.equal(h.kind('step.ended').length, 0);
  assert.equal(h.service.hosts.has(id), true);
  assert.equal(h.service.hosts.get(id)?.status().running, true);
  const log = await h.entries();
  assert.deepEqual(methods(log), ['initialize', 'session/new', 'session/prompt']);
  assert.ok(log.some(entry => entry.kind === 'send' && entry.message?.params?.update?.sessionUpdate === 'tool_call'));
  await h.service.stop(principal, { id });
  await assert.rejects(running, /stopped/i);
});

test('ACP disconnect and write failure end the step once without a success echo', opts, async t => {
  const exit = await setup(t);
  const exitId = await exit.start();
  await assert.rejects(exit.service.turn(principal, { id: exitId, text: 'exit', dispatch: 'wi/demo/fix', source: 'workflow-system' }),
    /Runtime exited|Runtime could not|stopped/i);
  assert.equal(exit.kind('step.ended').length, 1);
  assert.equal(exit.service.history(principal, { id: exitId, tail: 30 }).rows
    .filter(row => row.kind === 'message' && row.message.role === 'user').length, 1);

  const write = await setup(t, { args: ['--close-stdin-after=session/new'] });
  const writeId = await write.start();
  await pause(100);
  await assert.rejects(write.service.turn(principal, { id: writeId, text: 'cannot write', dispatch: 'wi/demo/fix', source: 'workflow-system' }),
    /Runtime could not|stopped|closed|not accepting/i);
  assert.equal(write.kind('step.ended').length, 1);
  assert.equal(write.service.history(principal, { id: writeId, tail: 30 }).rows
    .filter(row => row.kind === 'message' && row.message.role === 'user').length, 0);
});

test('an ACP permission request answers through the session dialog path and settles once', opts, async t => {
  const h = await setup(t);
  const id = await h.start();
  const seen: Frame[] = [];
  const off = h.service.subscribe(principal, { id }, event => seen.push(event));
  t.after(() => off());
  const running = h.service.turn(principal, { id, text: 'permission', sendId: 'perm-1', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  await waitFor(() => seen.some(event => event.type === 'extension_ui_request'), 'permission dialog');
  const dialog = seen.find(event => event.type === 'extension_ui_request')!;
  assert.deepEqual([dialog.method, dialog.always], ['confirm', '总是允许']);
  await h.service.hosts.get(id)!.answer(dialog.id, { confirmed: true });
  await running;
  assert.equal(h.kind('step.ended').length, 1);
  assert.equal(seen.filter(event => event.type === 'agent_settled').length, 1);
  assert.ok(seen.some(event => event.type === 'extension_ui_closed' && event.id === dialog.id));
  const log = await h.entries();
  const answered = log.find(entry => entry.kind === 'recv' && entry.message?.result?.outcome?.optionId === 'allow_once');
  assert.ok(answered);
  const assistant = h.service.history(principal, { id, tail: 30 }).rows
    .flatMap(row => row.kind === 'message' && row.message.role === 'assistant' ? [JSON.stringify(row.message)] : []);
  assert.ok(assistant.join('\n').includes('permission allow_once'));
});

test('ACP slow sub-rounds share one step budget across the boundary', opts, async t => {
  const h = await setup(t, {
    args: ['--delay-ms=160'],
    limits: { stepTimeoutMs: 250, silenceWindowMs: 600_000, stallWindowMs: -1 },
    takeNext: async () => ({ text: 'second', sendId: 'second-1', dispatch: 'wi/demo/fix' }),
  });
  const id = await h.start();
  await h.service.turn(principal, { id, text: 'first', sendId: 'first-1', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  assert.equal(h.kind('step.ended').length, 1);
  assert.ok(h.kind('step.overtime').length >= 1, 'the cumulative step budget fired across the boundary');
  assert.equal(h.kind('step.overtime')[0]!.cause, 'step_timeout_long_task');
  const prompts = (await h.entries()).filter(entry => entry.kind === 'recv' && entry.message?.method === 'session/prompt');
  assert.equal(prompts.length, 2);
});

test('cancelling an active ACP step sends session/cancel and releases a silent agent once', opts, async t => {
  const h = await setup(t);
  const id = await h.start();
  const seen: Frame[] = [];
  const off = h.service.subscribe(principal, { id }, event => seen.push(event));
  t.after(() => off());
  const running = h.service.turn(principal, { id, text: 'ignore-cancel', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  await waitFor(() => seen.some(event => event.type === 'message_update'), 'cancel turn output');
  const rejected = assert.rejects(running, /aborted|stopped/i);
  await h.service.hosts.get(id)!.abort();
  await rejected;
  assert.equal(h.kind('step.ended').length, 1);
  const settled = seen.filter(event => event.type === 'agent_settled');
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.aborted, true);
  const log = await h.entries();
  assert.ok(methods(log).includes('session/cancel'));
  assert.notEqual(h.service.hosts.get(id)?.status().running, true);
});

test('a tool ending into model silence reports step.stalled with model_hung while keeping the session alive', opts, async t => {
  const h = await setup(t, { limits: { silenceWindowMs: 120, toolWindowMs: 60_000, stepTimeoutMs: 0, stallWindowMs: -1 } });
  const id = await h.start();
  const running = h.service.turn(principal, { id, text: 'tool-silent', dispatch: 'wi/demo/fix', source: 'workflow-system' });
  void running.catch(() => {});
  await waitFor(() => h.kind('step.stalled').length > 0 || h.kind('step.ended').length > 0, 'model_hung stall');
  assert.equal(h.kind('step.stalled').length, 1);
  assert.equal(h.kind('step.stalled')[0]!.cause, 'model_hung');
  assert.equal(h.kind('step.ended').length, 0);
  assert.equal(h.service.hosts.has(id), true);
  assert.equal(h.service.hosts.get(id)?.status().running, true);
  const log = await h.entries();
  assert.ok(log.some(entry => entry.kind === 'send' && entry.message?.params?.update?.sessionUpdate === 'tool_call_update' &&
    entry.message.params.update.status === 'completed'));
  await h.service.stop(principal, { id });
  await assert.rejects(running, /stopped/i);
  assert.notEqual(h.service.hosts.get(id)?.status().running, true);
});
