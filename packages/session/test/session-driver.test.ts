import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createClaudeAdapter, createPiAdapter, sessions, type SessionOptions, type Sessions } from '@polyforge/session/service';

const principal = { kind: 'butler' };
const select = () => join(import.meta.dirname, 'fixtures/session-script.mjs');
const timeout = 15000;
const profile = { kind: 'step', env: { PF_STEP: 'build' } } as const;

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'session-driver-'));
  const home = process.env.HOME;
  process.env.HOME = cwd;
  process.env.SESSION_TEST_ONLY = 'inherited';
  t.after(() => {
    delete process.env.SESSION_TEST_ONLY;
    process.env.HOME = home;
    rmSync(cwd, { recursive: true, force: true });
  });
  const events: string[] = [];
  const options: SessionOptions = {
    state: cwd, workspace: cwd,
    adapters: {
      pi: createPiAdapter(select, undefined, undefined, () => ({ OWNER_SETTING: 'explicit' })),
      claude: createClaudeAdapter(select),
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
    assert.ok(step.args.includes(harness === 'pi' ? '--no-context-files' : 'dontAsk'));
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
    assert.equal(task.owner, harness === 'pi' ? 'explicit' : undefined);
    assert.equal(eventsForTask(result.rows), 'hello:done');
    assert.equal(task.args[task.args.indexOf('--tools') + 1], harness === 'pi' ? 'read,grep,find,ls,bash' : 'Read,Glob,Grep,Bash,WebSearch,WebFetch');
    assert.equal(service.list(principal).length, 0);
  });
}

function eventsForTask(rows: import('@polyforge/session/service').Row[]) {
  return rows.map(row => row.kind === 'message' && row.message.text).join(':');
}

for (const harness of ['pi', 'claude'] as const) {
  test(`${harness} task exits mid-turn without a settlement frame`, { timeout }, async t => {
    const { cwd, service } = fixture(t);
    await assert.rejects(service.tasks.run(principal, { harness, cwd, env: { PF_TASK_ID: 'local' }, text: 'interrupt' }),
      (error: unknown) => error instanceof PfError && /signal: killed/.test(error.message));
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
