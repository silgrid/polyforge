import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createClaudeAdapter, createPiAdapter, sessions, type SessionOptions, type Sessions } from '@polyforge/session/service';
import { later } from '../../../test/fixtures/teardown.ts';

const principal = { kind: 'butler' };
const select = () => join(import.meta.dirname, 'fixtures/session-script.mjs');
const timeout = 15000;
const profile = { kind: 'step', env: { PF_STEP: 'build' } } as const;

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'session-driver-'));
  const home = process.env.HOME;
  process.env.HOME = cwd;
  process.env.SESSION_TEST_ONLY = 'inherited';
  later(t, () => {
    delete process.env.SESSION_TEST_ONLY;
    process.env.HOME = home;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  const events: string[] = [];
  const options: SessionOptions = {
    state: cwd, workspace: cwd,
    adapters: {
      pi: createPiAdapter(select, undefined, undefined, () => ({ OWNER_SETTING: 'explicit' })),
      claude: createClaudeAdapter(select, cwd),
    },
    publish(topic, kind) { events.push(topic + ':' + kind); },
  };
  const service = sessions(options);
  const launches = () => readFileSync(join(cwd, 'launches'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { cwd, options, service, events, launches };
}

async function turn(service: Sessions, id: string, text: string) {
  const done = Promise.withResolvers<Record<string, unknown>>();
  const unsubscribe = service.subscribe(principal, { id }, event => {
    if (event.type === 'prompt_done' || event.type === 'agent_settled') done.resolve(event);
  });
  try {
    await service.deliver(principal, { id, text });
    return await done.promise;
  } finally { unsubscribe(); }
}

for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} keeps interactive and step launches separate on the same driver`, { timeout }, async t => {
    const { cwd, service, events, launches } = fixture(t);
    for (const current of [undefined, profile]) {
      const { id } = await service.start(principal, { harness, cwd, profile: current });
      try {
        assert.ok(!(await turn(service, id, 'hello')).aborted);
        assert.deepEqual(service.history(principal, { id }).rows.map(r => r.kind === 'message' && r.message.text), ['hello', 'done']);
        assert.equal(events.includes(`session/${id}:step.ended`), !!current);
      } finally { service.stop(principal, { id }); }
    }
    const [chat, step] = launches();
    assert.equal(chat.ambient, 'inherited');
    assert.equal(step.ambient, undefined);
    assert.equal(step.step, 'build');
    assert.equal(step.owner, harness === 'pi' ? 'explicit' : undefined);
    if (harness === 'pi') {
      assert.ok(step.args.includes('--no-extensions'));
      assert.ok(step.args.includes('--no-skills'));
      assert.equal(step.args.includes('--no-context-files'), false);
      assert.ok(!/bg-tasks|ask_question/.test(step.args.join(' ')), 'a step has no way to ask the user');
    } else {
      assert.ok(step.args.includes('dontAsk'));
    }
    assert.ok(!step.args.includes('--append-system-prompt'));
  });

  test(`${harness} runs a one-turn task with only the task tools`, { timeout }, async t => {
    const { cwd, service, launches } = fixture(t);
    assert.ok(await service.probe(principal, { harness }));
    const result = await service.tasks.run(principal, { harness, cwd, env: { PF_TASK_ID: 'local' }, text: 'hello', maxTokens: 6 });
    assert.equal(result.tokens, 6);
    assert.equal(result.tokenCapped, true);
    assert.equal(result.text, 'done');
    const [task] = launches();
    assert.equal(task.ambient, undefined);
    assert.ok(task.args.includes(harness === 'pi' ? '--no-session' : '--no-session-persistence'));
    assert.equal(task.args.includes('--no-context-files'), false);
    assert.equal(task.owner, harness === 'pi' ? 'explicit' : undefined);
    assert.equal(eventsForTask(result.rows), 'hello:done');
    assert.equal(task.args[task.args.indexOf('--tools') + 1], harness === 'pi' ? 'read,grep,find,ls,bash' : 'Read,Glob,Grep,Bash,WebSearch,WebFetch');
    assert.equal(service.list(principal).length, 0);
  });
}

const butler = { cell: 'test', project: 'proj', wi: 'wi_a', generation: 1 };
const butlerProfile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: 'fixture-butler' } };

test('a separate step binary cannot select the butler adapter or inherit its credentials', { timeout }, async t => {
  const { options, cwd, launches } = fixture(t);
  const service = sessions({ ...options, stepAdapters: { pi: options.adapters.pi }, adapters: {
    ...options.adapters, pi: createPiAdapter(select, undefined, undefined, () => ({ OWNER_SETTING: 'native' })),
  } });
  const chat = await service.start(principal, { harness: 'pi', cwd, butler,
    profile: { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'fixture' } } });
  service.stop(principal, chat);
  const step = await service.start(principal, { harness: 'pi', cwd, profile: { ...profile, capsuleDir: cwd } });
  service.stop(principal, step);
  assert.deepEqual(launches().map(l => [l.owner, l.hasToken]), [['native', true], ['explicit', false]]);
  assert.ok(launches()[1].isolated);
  assert.ok(!JSON.stringify(service.list(principal)).includes('fixture'));
});
for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} shares one page host and resumes the project generation until rotation`, { timeout }, async t => {
    const { options, cwd, service, launches, events } = fixture(t);
    const { id } = await service.start(principal, { harness, cwd, butler, profile: butlerProfile });
    const next = sessions.bind(null, options);
    try {
      assert.deepEqual(service.list(principal)[0]?.butler, butler);
      assert.equal(service.hostFor(service.store.sessions.get(id)!), service.hosts.get(id));
      await service.turn(principal, { id, text: 'hello' });
      assert.equal(service.history(principal, { id }).rows.at(-1)?.kind, 'message');
      await assert.rejects(service.turn(principal, { id, text: 'interrupt' }), PfError);
      assert.equal(service.hosts.has(id), false);
    } finally { service.stop(principal, { id }); }
    const resumed = next();
    try {
      assert.deepEqual((await resumed.resume(principal, { id, profile: butlerProfile })).butler, butler);
      await resumed.turn(principal, { id, text: 'continue' });
    } finally { resumed.stop(principal, { id }); }
    const fresh = await resumed.start(principal, { harness, cwd, butler: { ...butler, generation: 2 }, profile: butlerProfile });
    resumed.stop(principal, fresh);
    assert.notEqual(fresh.id, id);
    assert.deepEqual(resumed.list(principal).map(s => s.butler?.generation).sort(), [1, 2]);
    assert.ok(launches().every(l => l.actor === 'butler' && l.profile === 'test' && l.project === 'proj' && l.session === l.id));
    assert.ok(!events.some(e => e.endsWith(':step.ended')));
  });

  test(`${harness} admits a second delivery while a step is busy`, { timeout }, async t => {
    const { service, cwd } = fixture(t);
    const { id } = await service.start(principal, { harness, cwd, profile });
    try {
      const busy = Promise.withResolvers<void>();
      service.subscribe(principal, { id }, event => {
        if (event.type === 'message_end' && (event.message as { role: string }).role === (harness === 'pi' ? 'user' : 'assistant')) busy.resolve();
      });
      await service.deliver(principal, { id, text: 'hold' });
      await busy.promise;
      await service.deliver(principal, { id, text: 'next', sendId: 'inbox' });
      assert.equal(service.list(principal).length, 1);
    } finally { service.stop(principal, { id }); }
  });

  test(`${harness} notifies a step end once per turn including unexpected exit`, { timeout }, async t => {
    const { service, cwd, events } = fixture(t);
    const { id } = await service.start(principal, { harness, cwd, profile });
    const count = () => events.filter(e => e === `session/${id}:step.ended`).length;
    try {
      await service.turn(principal, { id, text: 'hello' });
      assert.equal(count(), 1);
      await assert.rejects(service.turn(principal, { id, text: 'interrupt' }), PfError);
      assert.equal(count(), 2);
    } finally { service.stop(principal, { id }); }
    assert.equal(count(), 2);
  });
}

for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} stop waits for the real child and does not publish a step result`, { timeout }, async t => {
    const { options, cwd, events } = fixture(t);
    const adapter = options.adapters[harness];
    let exited = false;
    options.adapters[harness] = { ...adapter, start: input => adapter.start({ ...input,
      onExit(error) { exited = true; input.onExit(error); },
    }) };
    const service = sessions(options);
    const { id } = await service.start(principal, { harness, cwd, profile });
    await service.deliver(principal, { id, text: 'hold' });
    const first = service.stop(principal, { id });
    await service.stop(principal, { id });
    assert.equal(exited, true);
    await first;
    assert.equal(events.includes(`session/${id}:step.ended`), false);
  });

  test(`${harness} reports settlement, signal and provider failure as distinct causes`, { timeout }, async t => {
    const { options, cwd } = fixture(t);
    const causes: unknown[] = [];
    options.publish = (_, kind, data) => { if (kind === 'step.ended') causes.push(data.cause); };
    const service = sessions(options);
    for (const text of ['hello', 'interrupt', '429 Too Many Requests', '401 unauthorized', '503 Service Temporarily Unavailable']) {
      const { id } = await service.start(principal, { harness, cwd, profile });
      try {
        const result = service.turn(principal, { id, text });
        if (text === 'hello') await result;
        else await assert.rejects(result, PfError);
      } finally { await service.stop(principal, { id }); }
    }
    assert.deepEqual(causes, ['ended_without_result', 'exit_other', 'rate_limited', 'exit_model_class', 'upstream_transient']);
  });
}

test('the step deadline counts time before delivery for silence but not for a live tool', async t => {
  const { options, cwd, events } = fixture(t);
  let feed!: (line: string) => void;
  options.adapters.pi = { available: async () => true, async start(input) {
    feed = input.onRecord!;
    return { async prompt() {}, async abort() {}, close() {} };
  } };
  options.limits = { silenceWindowMs: 2000, toolWindowMs: 2000, stepTimeoutMs: 0 };
  const service = sessions(options);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  later(t, () => service.stop(principal, { id }));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  await service.deliver(principal, { id, text: 'hold' });
  t.mock.timers.tick(1750);
  assert.equal(service.deadlineCause(id, 1999), undefined);
  assert.equal(service.deadlineCause(id, 2000), 'harness_silent');
  feed('{"type":"tool_execution_start","toolCallId":"t","toolName":"bash"}');
  assert.equal(service.deadlineCause(id, 2000), undefined);
  assert.ok(!events.includes(`session/${id}:step.ended`));
});

test('a supervised live step projects only work and ends once with the provider cause', { timeout }, async t => {
  const { options, cwd } = fixture(t);
  const causes: unknown[] = [];
  let feed!: (line: string) => void;
  let message!: () => void;
  let closed = false;
  const prompted = Promise.withResolvers<void>();
  options.adapters.pi = { available: async () => true, async start(input) {
    feed = input.onRecord!;
    message = () => input.onEvent({ type: 'message_end', message: {
      role: 'assistant', content: [], stopReason: 'error', errorMessage: '429 Too Many Requests',
    } });
    return { async prompt() { input.onEvent({ type: 'agent_start' }); prompted.resolve(); }, async deliver() {}, async abort() {}, close() { closed = true; } };
  } };
  options.publish = (_, kind, data) => { if (kind === 'step.ended') causes.push(data.cause); };
  options.limits = { modelErrorGraceMs: 1000 };
  const service = sessions(options);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    await service.deliver(principal, { id, text: 'hold' });
    await prompted.promise;
    t.mock.timers.tick(1500);
    feed('{"type":"extension_ui_request"}');
    assert.deepEqual(service.progress(id), { ageSec: 1 });
    feed('{"type":"turn_start"}');
    t.mock.timers.tick(900);
    assert.deepEqual(service.progress(id), { ageSec: 2, lastWorkAgoSec: 0 });
    message();
    feed('{"type":"agent_end","messages":[{"role":"assistant","stopReason":"error","errorMessage":"429 Too Many Requests"}]}');
    t.mock.timers.tick(1000);
    assert.deepEqual(causes, ['rate_limited']);
    assert.equal(service.deadlineCause(id, 3400), 'rate_limited');
    assert.equal(service.progress(id), undefined);
    assert.equal(service.hosts.has(id), false);
    await service.stop(principal, { id });
    assert.equal(closed, true);
    assert.equal(service.deadlineCause(id, 3400), undefined);
    assert.equal(causes.length, 1);
    assert.ok(service.history(principal, { id }).rows.some(row => row.kind === 'message' && row.message.text === '429 Too Many Requests'));
  } finally { await service.stop(principal, { id }); }
});

test('a failed Claude result uses the structured provider status before the prompt text', { timeout }, async t => {
  const { options, cwd } = fixture(t);
  const causes: unknown[] = [];
  options.publish = (_, kind, data) => { if (kind === 'step.ended') causes.push(data.cause); };
  const service = sessions(options);
  const { id } = await service.start(principal, { harness: 'claude', cwd, profile });
  try {
    await assert.rejects(service.turn(principal, { id, text: 'provider failed' }), PfError);
    assert.deepEqual(causes, ['upstream_transient']);
  } finally { await service.stop(principal, { id }); }
});

test('an ordinary session retains exit diagnostics and holds across runtime restart', { timeout }, async t => {
  const { service, cwd } = fixture(t);
  const { id } = await service.start(principal, { harness: 'pi', cwd });
  const page = service.hosts.get(id)!;
  try {
    await assert.rejects(service.turn(principal, { id, text: 'interrupt' }), PfError);
    assert.equal(service.hosts.has(id), true);
    assert.ok(service.hosts.get(id)?.debug().lastExit?.killed);
    assert.deepEqual(page.holds(), []);
    await service.resume(principal, { id });
    assert.equal(service.hosts.get(id), page);
    assert.equal(page.debug().starts, 2);
  } finally { service.stop(principal, { id }); }
});

test('a settlement in the prompt acknowledgement batch ends the step once and permits the next turn', { timeout }, async t => {
  const { options, cwd, events } = fixture(t);
  options.adapters.pi = {
    available: async () => true,
    async start({ onEvent }) {
      return {
        async prompt() {
          onEvent({ type: 'agent_settled' });
          onEvent({ type: 'prompt_done' });
          await new Promise<void>(resolve => setImmediate(resolve));
        },
        close() {}, async abort() {},
      };
    },
  };
  const service = sessions(options);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  try {
    await service.turn(principal, { id, text: 'first' });
    await service.turn(principal, { id, text: 'second' });
    assert.equal(events.filter(e => e === `session/${id}:step.ended`).length, 2);
  } finally { service.stop(principal, { id }); }
});

test('a failed model turn is not acknowledged and a stopped turn rejects even without a final frame', { timeout }, async t => {
  const { service, cwd } = fixture(t);
  const { id } = await service.start(principal, { harness: 'pi', cwd, butler, profile: butlerProfile });
  try {
    await assert.rejects(service.turn(principal, { id, text: 'error' }), /failed/);
    const entered = Promise.withResolvers<void>();
    service.subscribe(principal, { id }, event => { if (event.type === 'agent_start') entered.resolve(); });
    const held = service.turn(principal, { id, text: 'hold' });
    await entered.promise;
    service.stop(principal, { id });
    await assert.rejects(held, PfError);
  } finally { service.stop(principal, { id }); }
});

function eventsForTask(rows: import('../src/model/index.ts').Row[]) {
  return rows.map(row => row.kind === 'message' && row.message.text).join(':');
}

for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} task exits mid-turn without a settlement frame`, { timeout }, async t => {
    const { cwd, service } = fixture(t);
    await assert.rejects(service.tasks.run(principal, { harness, cwd, env: { PF_TASK_ID: 'local' }, text: 'interrupt' }),
      (error: unknown) => error instanceof PfError && /signal: SIGKILL/.test(error.message));
    assert.deepEqual(service.list(principal), []);
  });
}

test('session history and startup failures stay in the domain', { timeout }, async t => {
  const { cwd, service } = fixture(t);
  await assert.rejects(service.start(principal, { harness: 'pi', cwd: join(cwd, 'absent') }), PfError);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  try {
    assert.throws(() => service.history(principal, { id, before: 'absent' }), PfError);
  } finally { service.stop(principal, { id }); }
});

test('a resumed Pi admits owner mail before the brief and echoes the request only on the completed user frame', { timeout }, async t => {
  const { service, options, cwd } = fixture(t);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  await service.stop(principal, { id });
  const next = sessions(options);
  await next.resume(principal, { id, profile });
  const receipts: unknown[] = [];
  const settled = Promise.withResolvers<void>();
  next.subscribe(principal, { id }, event => {
    const message = event.message as { requestId?: string } | undefined;
    if (message?.requestId) receipts.push([event.type, message.requestId]);
    if (event.type === 'prompt_done') settled.resolve();
  });
  try {
    await next.deliver(principal, { id, text: 'hold', sendId: 'owner-mail' });
    await next.deliver(principal, { id, text: 'continue the step' });
    await settled.promise;
    assert.deepEqual(receipts, [['message_end', 'owner-mail']]);
  } finally { await next.stop(principal, { id }); }
  const rows = sessions(options).store.history(id, 10).messages as { requestId?: string }[];
  assert.deepEqual(rows.map(row => row.requestId), ['owner-mail', undefined]);
  const commands = readFileSync(join(cwd, 'logs', 'fakepi.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(commands.filter(c => c.message).map(c => [c.type, c.message]), [['prompt', 'hold'], ['steer', 'continue the step']]);
});

test('SIGKILL during a real child turn keeps the partial record and a fresh service can resume', { timeout }, async t => {
  const { service, options, cwd, launches } = fixture(t);
  const { id } = await service.start(principal, { harness: 'pi', cwd, profile });
  assert.equal((await turn(service, id, 'interrupt')).interrupted, true);
  const next = sessions(options);
  assert.equal(next.list(principal)[0]?.inFlight, true);
  await next.resume(principal, { id, profile: { kind: 'step', env: { PF_STEP: 'resumed' } } });
  try {
    assert.ok(!(await turn(next, id, 'continue')).aborted);
    assert.deepEqual(launches().map(l => l.id), [id, id]);
    assert.deepEqual(launches().map(l => l.step), ['build', 'resumed']);
    assert.ok(launches().every(l => !l.ambient));
    assert.deepEqual(next.history(principal, { id }).rows.map(row => row.kind === 'message' && row.message.text), ['interrupt', 'continue', 'done']);
    assert.equal(next.list(principal)[0]?.inFlight, false);
  } finally { next.stop(principal, { id }); }
});

test('a delayed Pi settlement admits the waiting turn without a busy refusal', { timeout }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'session-pi-delay-'));
  later(t, () => rmSync(state, { recursive: true, force: true, maxRetries: 5 }));
  const errors: string[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: createPiAdapter(select), claude: createClaudeAdapter(select, state) },
    publish: (_topic, kind, data) => { if (kind === 'session.row' && (data as { type?: string }).type === 'prompt_error') errors.push(String(data)); },
  });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state });
  later(t, () => service.stop(principal, { id }));
  const active = service.admit({ id, text: 'delayed', source: 'user' });
  assert.equal(active instanceof Promise, false);
  if (active instanceof Promise || active.outcome !== 'accepted') return;
  await active.turn.submitted;
  const waiting = service.turn(principal, { id, text: 'waiting-system' });
  await active.turn.done;
  await waiting;
  assert.deepEqual(errors, []);
  assert.deepEqual(service.history(principal, { id }).rows.filter(row => row.kind === 'message' && row.message.role === 'user')
    .map(row => row.kind === 'message' && row.message.text), ['delayed', 'waiting-system']);
});

test('a Pi round exposes its usage refresh before the lifecycle threshold check', { timeout }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'session-pi-usage-'));
  later(t, () => rmSync(state, { recursive: true, force: true, maxRetries: 5 }));
  const checked = Promise.withResolvers<void>();
  const seen: unknown[] = [];
  const service = sessions({ state, workspace: state, adapters: { pi: createPiAdapter(select), claude: createClaudeAdapter(select, state) } });
  const { id } = await service.start(principal, { harness: 'pi', cwd: state, lifecycle: {
    async ended(round) {
      await round.usage;
      seen.push(service.contextUsage(principal, { id: round.id }));
      checked.resolve();
    },
  } });
  later(t, () => service.stop(principal, { id }));
  await service.turn(principal, { id, text: 'delayed usage', source: 'workflow-system' });
  await checked.promise;
  assert.deepEqual(seen.at(-1), { usedTokens: 900, contextWindow: 1000 });
});
