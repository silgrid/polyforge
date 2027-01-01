// carries: packages/session/src/turn-record.ts packages/session/src/host*.ts packages/session/src/store.ts packages/session/src/adapters/pi.ts packages/session/src/service/turns.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { allowAll, createPiAdapter, sessions, type Adapter, type Harness, type RuntimeInput } from '@polyforge/session/host';
import { markTurn, markUsageReady } from '../src/adapters/types.ts';
import { later } from '../../../test/fixtures/teardown.ts';

const user = { kind: 'user' };

type Row = Record<string, unknown>;

async function readTurns(state: string): Promise<Row[]> {
  const dir = join(state, 'turns');
  let names: string[];
  try { names = (await readdir(dir)).filter(name => name.endsWith('.jsonl')).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows: Row[] = [];
  for (const name of names) {
    const text = await readFile(join(dir, name), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line) as Row);
    }
  }
  return rows;
}

function pairs(rows: Row[]) {
  const starts = rows.filter(row => 'openedBy' in row);
  const ends = rows.filter(row => 'how' in row);
  return { starts, ends };
}

type FakeLive = {
  id: string;
  input: RuntimeInput;
  prompts: { text: string; turnId?: string }[];
  emit(event: Record<string, unknown>): void;
  usage(totals: { input: number; output: number; cacheRead: number; cacheWrite: number }, model?: string, turnId?: string): void;
  settle(extra?: Record<string, unknown>, turnId?: string, ready?: Promise<void>): void;
  exit(error?: Error): void;
};

async function openWorld(t: TestContext, options: {
  failStart?: boolean;
  startGate?: () => Promise<void>;
  promptGate?: () => Promise<void>;
  model?: { id: string; provider?: string };
  stepOf?: (id: string) => { hub: string; wi: string; run: string; step: string } | undefined;
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-turn-record-')));
  later(t, () => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'work');
  await mkdir(cwd, { recursive: true });
  const lives: FakeLive[] = [];
  let failStart = options.failStart === true;
  let startGate = options.startGate;
  let promptGate = options.promptGate;
  const makeAdapter = (): Adapter => ({
    available: async () => true,
    accessCapability: async () => ({ refusal: () => undefined }),
    async start(input) {
      if (startGate) await startGate();
      if (failStart) throw new Error('spawn failed');
      const live: FakeLive = {
        id: input.id,
        input,
        prompts: [],
        emit: event => input.onEvent(event),
        usage(totals, model = 'test-model', turnId) {
          input.onEvent(markTurn({
            type: 'context_usage',
            usedTokens: totals.input + totals.output,
            contextWindow: 200_000,
            stats: { model, totals },
          }, turnId));
        },
        settle(extra = {}, turnId, ready) {
          let event: Record<string, unknown> = markTurn({ type: 'agent_settled', ...extra }, turnId);
          if (ready) event = markUsageReady(event, ready);
          input.onEvent(event);
        },
        exit: error => input.onExit(error),
      };
      lives.push(live);
      return {
        access: () => allowAll,
        options: () => ({ busy: false, ...(options.model && { model: options.model }) }),
        async configure() {},
        async prompt(text, _images, turnId) {
          live.prompts.push({ text, turnId });
          if (promptGate) await promptGate();
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        },
        async abort() {
          live.settle({ aborted: true }, live.prompts.at(-1)?.turnId);
        },
        async answer() {},
        close() {
          input.onExit();
        },
      };
    },
  });
  const boot = () => {
    const adapter = makeAdapter();
    const service = sessions({
      state,
      workspace: root,
      adapters: { pi: adapter, claude: adapter, codex: adapter, antigravity: adapter },
      stepOf: options.stepOf,
      publish() {},
    });
    later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));
    return service;
  };
  let service = boot();
  return {
    root,
    state,
    cwd,
    lives,
    get service() { return service; },
    setFailStart(next: boolean) { failStart = next; },
    setStartGate(next?: () => Promise<void>) { startGate = next; },
    setPromptGate(next?: () => Promise<void>) { promptGate = next; },
    latest(id: string) { return lives.findLast(row => row.id === id)!; },
    restart() {
      service = boot();
      return service;
    },
    async waitRows(count: number) {
      for (let i = 0; i < 100; i++) {
        const rows = await readTurns(state);
        if (rows.length >= count) return rows;
        await pause(10);
      }
      const rows = await readTurns(state);
      assert.fail(`expected ${count} rows, got ${rows.length}`);
    },
  };
}

test('two consecutive turns record two start/end pairs with per-turn usage deltas across all four counters', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });

  const first = w.service.turn(user, { id, text: 'first prompt', source: 'user' });
  while (!w.latest(id).prompts.length) await pause(5);
  const live = w.latest(id);
  const t1 = live.prompts[0]!.turnId!;
  live.usage({ input: 100, output: 40, cacheRead: 300, cacheWrite: 50 }, 'claude-sonnet', t1);
  live.settle({}, t1);
  await first;

  const second = w.service.turn(user, { id, text: 'second prompt', source: 'user' });
  while (live.prompts.length < 2) await pause(5);
  const t2 = live.prompts[1]!.turnId!;
  live.usage({ input: 175, output: 95, cacheRead: 520, cacheWrite: 65 }, 'claude-sonnet', t2);
  live.settle({}, t2);
  await second;

  const rows = await readTurns(w.state);
  const { starts, ends } = pairs(rows);
  assert.equal(starts.length, 2);
  assert.equal(ends.length, 2);
  assert.deepEqual(starts.map(row => row.turn), [t1, t2]);
  assert.deepEqual(ends.map(row => row.turn), [t1, t2]);
  assert.equal(starts[0]!.session, id);
  assert.equal(starts[0]!.harness, 'claude');
  assert.equal(starts[0]!.openedBy, 'user');
  assert.deepEqual(ends[0]!.usage, { input: 100, output: 40, cacheRead: 300, cacheWrite: 50 });
  assert.deepEqual(ends[1]!.usage, { input: 75, output: 55, cacheRead: 220, cacheWrite: 15 });
  assert.equal(ends[0]!.how, 'done');
  assert.equal(ends[1]!.how, 'done');
  assert.equal(ends[0]!.model, 'claude-sonnet');

  const files = await readdir(join(w.state, 'turns'));
  assert.equal(files.length, 1);
  assert.match(files[0]!, /^\d{4}-\d{2}\.jsonl$/);
  const info = await stat(join(w.state, 'turns', files[0]!));
  assert.equal(info.mode & 0o777, 0o600);
});

test('decreasing counter resets delta to new totals; forked, edited, and stats-less turns omit usage and next turn computes delta', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'pi', cwd: w.cwd });

  const runTurn = async (sessionId: string, text: string, totals?: { input: number; output: number; cacheRead: number; cacheWrite: number }) => {
    const before = w.latest(sessionId)?.prompts.length ?? 0;
    const done = w.service.turn(user, { id: sessionId, text, source: 'user' });
    let live = w.latest(sessionId);
    while (!(live = w.latest(sessionId)) || live.prompts.length <= before) await pause(5);
    const token = live.prompts.at(-1)!.turnId!;
    if (totals) live.usage(totals, 'openai/gpt-5', token);
    live.settle({}, token);
    await done;
    return token;
  };

  await runTurn(id, 'turn 1', { input: 100, output: 50, cacheRead: 200, cacheWrite: 80 });
  await runTurn(id, 'turn 2 reset', { input: 120, output: 60, cacheRead: 250, cacheWrite: 10 });
  await runTurn(id, 'turn 3 no totals');
  await runTurn(id, 'turn 4 after missing', { input: 200, output: 90, cacheRead: 350, cacheWrite: 40 });

  const host = w.service.hosts.get(id)!;
  await host.edit('edited turn', [], 'row-1', async () => ({}), () => {});
  let editedLive = w.latest(id);
  while (editedLive.prompts.length < 1 || editedLive.prompts.at(-1)!.text !== 'edited turn') {
    await pause(5);
    editedLive = w.latest(id);
  }
  const editedToken = editedLive.prompts.at(-1)!.turnId!;
  editedLive.usage({ input: 500, output: 200, cacheRead: 600, cacheWrite: 100 }, 'openai/gpt-5', editedToken);
  editedLive.settle({}, editedToken);
  while (host.status().running) await pause(5);

  await runTurn(id, 'after edit', { input: 560, output: 230, cacheRead: 700, cacheWrite: 115 });

  const forked = w.service.store.create('pi', w.cwd);
  w.service.store.update(forked, { firstMessage: 'earlier' });
  w.service.store.append(forked.id, { role: 'user', content: [{ type: 'text', text: 'earlier' }] });
  w.service.store.append(forked.id, { role: 'assistant', content: [{ type: 'text', text: 'reply' }] });
  await w.service.resume(user, { id: forked.id });
  await runTurn(forked.id, 'fork first', { input: 400, output: 150, cacheRead: 800, cacheWrite: 90 });
  await runTurn(forked.id, 'fork second', { input: 450, output: 170, cacheRead: 900, cacheWrite: 100 });

  const forkFromFirst = w.service.store.create('pi', w.cwd);
  await w.service.resume(user, { id: forkFromFirst.id });
  await runTurn(forkFromFirst.id, 'first branch', { input: 30, output: 10, cacheRead: 0, cacheWrite: 0 });

  const rows = await readTurns(w.state);
  const bySession = (sessionId: string) => {
    const startTurns = new Set(rows.filter(row => row.session === sessionId).map(row => row.turn));
    return rows.filter(row => 'how' in row && startTurns.has(row.turn));
  };

  const mainEnds = bySession(id);
  assert.equal(mainEnds.length, 6);
  assert.deepEqual(mainEnds[0]!.usage, { input: 100, output: 50, cacheRead: 200, cacheWrite: 80 });
  assert.deepEqual(mainEnds[1]!.usage, { input: 120, output: 60, cacheRead: 250, cacheWrite: 10 });
  assert.equal('usage' in mainEnds[2]!, false);
  assert.deepEqual(mainEnds[3]!.usage, { input: 80, output: 30, cacheRead: 100, cacheWrite: 30 });
  assert.equal('usage' in mainEnds[4]!, false);
  assert.deepEqual(mainEnds[5]!.usage, { input: 60, output: 30, cacheRead: 100, cacheWrite: 15 });

  const forkEnds = bySession(forked.id);
  assert.equal(forkEnds.length, 2);
  assert.equal('usage' in forkEnds[0]!, false);
  assert.deepEqual(forkEnds[1]!.usage, { input: 50, output: 20, cacheRead: 100, cacheWrite: 10 });

  const firstBranchEnds = bySession(forkFromFirst.id);
  assert.equal(firstBranchEnds.length, 1);
  assert.deepEqual(firstBranchEnds[0]!.usage, { input: 30, output: 10, cacheRead: 0, cacheWrite: 0 });
});

test('every termination path records exactly one end row with the expected outcome', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });

  const doneTurn = w.service.turn(user, { id, text: 'normal', source: 'user' });
  while (!w.latest(id).prompts.length) await pause(5);
  w.latest(id).settle({}, w.latest(id).prompts.at(-1)!.turnId);
  await doneTurn;

  const failedTurn = w.service.turn(user, { id, text: 'err', source: 'user' }).catch(() => undefined);
  while (w.latest(id).prompts.length < 2) await pause(5);
  w.latest(id).emit({ type: 'prompt_error', errorMessage: '500 internal error' });
  w.latest(id).settle({}, w.latest(id).prompts.at(-1)!.turnId);
  await failedTurn;

  const stoppedTurn = w.service.turn(user, { id, text: 'stop me', source: 'user' }).catch(() => undefined);
  while (w.latest(id).prompts.length < 3) await pause(5);
  await w.service.hosts.get(id)!.abort();
  await stoppedTurn;

  const exitTurn = w.service.turn(user, { id, text: 'crash', source: 'user' }).catch(() => undefined);
  while (w.latest(id).prompts.length < 4) await pause(5);
  w.latest(id).exit(new Error('exited (1)'));
  await exitTurn;

  const startFailSession = w.service.store.create('claude', w.cwd);
  w.setFailStart(true);
  const failHost = w.service.hostFor(startFailSession);
  await failHost.prompt('cannot start');
  w.setFailStart(false);

  const closing = await w.service.start(user, { harness: 'claude', cwd: w.cwd });
  const closingTurn = w.service.turn(user, { id: closing.id, text: 'will close', source: 'user' }).catch(() => undefined);
  while (!w.latest(closing.id).prompts.length) await pause(5);
  await w.service.close(closing.id);
  await closingTurn;

  const archiving = await w.service.start(user, { harness: 'claude', cwd: w.cwd });
  const archivingTurn = w.service.turn(user, { id: archiving.id, text: 'will archive', source: 'user' }).catch(() => undefined);
  while (!w.latest(archiving.id).prompts.length) await pause(5);
  await w.service.patch(user, { id: archiving.id, archived: true });
  await archivingTurn;

  const switching = await w.service.start(user, { harness: 'claude', cwd: w.cwd });
  const firstOnClaude = w.service.turn(user, { id: switching.id, text: 'before switch', source: 'user' });
  while (!w.latest(switching.id).prompts.length) await pause(5);
  w.latest(switching.id).settle({}, w.latest(switching.id).prompts.at(-1)!.turnId);
  await firstOnClaude;
  const switched = await w.service.command(user, {
    session: w.service.store.sessions.get(switching.id)!,
    input: { type: 'prompt', message: 'after switch', harness: 'codex' },
    images: [],
    verify() {},
    admitWrite() {},
  }) as { sessionId: string };
  while (!w.latest(switched.sessionId)?.prompts.length) await pause(5);
  w.latest(switched.sessionId).settle({}, w.latest(switched.sessionId).prompts.at(-1)!.turnId);
  while (w.service.hosts.get(switched.sessionId)?.status().running) await pause(5);

  const rows = await readTurns(w.state);
  const { starts, ends } = pairs(rows);
  assert.equal(starts.length, ends.length);
  const endByTurn = new Map(ends.map(row => [row.turn, row]));
  const outcomesOf = (sessionId: string) => starts.filter(row => row.session === sessionId).map(row => endByTurn.get(row.turn)!.how);

  assert.deepEqual(outcomesOf(id), ['done', 'failed', 'stopped', 'failed']);
  assert.deepEqual(outcomesOf(startFailSession.id), ['failed']);
  assert.deepEqual(outcomesOf(closing.id), ['closed']);
  assert.deepEqual(outcomesOf(archiving.id), ['closed']);
  assert.deepEqual(outcomesOf(switching.id), ['done']);
  assert.deepEqual(outcomesOf(switched.sessionId), ['done']);
  assert.equal(starts.find(row => row.session === switched.sessionId)!.harness, 'codex');
});

test('failure reasons map in precedence order and records never contain raw error text or prompt words', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });
  const cases: { error: string; resetsAt?: number; expected: string }[] = [
    { error: '429: Too Many Requests - slow down SECRET_ERR_1', expected: 'rate' },
    { error: '429: Too Many Requests SECRET_ERR_2', resetsAt: Date.now() + 60_000, expected: 'quota' },
    { error: 'You hit your 5-hour limit SECRET_ERR_3', expected: 'quota' },
    { error: 'Not logged in. Please sign in SECRET_ERR_4', expected: 'signin' },
    { error: 'Request timed out after 30s SECRET_ERR_5', expected: 'timeout' },
    { error: 'Unexpected model crash SECRET_ERR_6', expected: 'other' },
  ];

  const live = w.latest(id);
  for (const [index, entry] of cases.entries()) {
    const done = w.service.turn(user, { id, text: `PRIVATE_CHAT_${index}`, source: 'user' }).catch(() => undefined);
    while (live.prompts.length <= index) await pause(5);
    live.emit({ type: 'prompt_error', errorMessage: entry.error, ...(entry.resetsAt && { resetsAt: entry.resetsAt }) });
    live.settle({}, live.prompts.at(-1)!.turnId);
    await done;
  }

  const files = await readdir(join(w.state, 'turns'));
  const raw = await readFile(join(w.state, 'turns', files[0]!), 'utf8');
  assert.equal(raw.includes('SECRET_ERR_'), false);
  assert.equal(raw.includes('PRIVATE_CHAT_'), false);
  assert.equal(raw.includes(w.cwd), false);

  const { ends } = pairs(await readTurns(w.state));
  assert.deepEqual(ends.map(row => [row.how, row.reason]), cases.map(entry => ['failed', entry.expected]));
});

test('late Pi usage arriving after the next turn begins attaches to the earlier turn and quota-wait turns still record an end row', async t => {
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 31, 10, 0, 0) });
  later(t, async () => mock.timers.reset());
  const gate = Promise.withResolvers<void>();
  let gated = false;
  const w = await openWorld(t, {
    promptGate: async () => {
      if (gated) await gate.promise;
    },
  });
  const { id } = await w.service.start(user, { harness: 'pi', cwd: w.cwd });
  const live = w.latest(id);

  const usageReady1 = Promise.withResolvers<void>();
  const first = w.service.turn(user, { id, text: 'first', source: 'user' });
  while (!live.prompts.length) await pause(5);
  await new Promise(setImmediate);
  const t1 = live.prompts[0]!.turnId!;
  mock.timers.tick(5_000);
  const settleAt1 = Date.now();
  live.settle({}, t1, usageReady1.promise);
  await first;

  gated = true;
  mock.timers.tick(1_000);
  const second = w.service.turn(user, { id, text: 'second', source: 'user' });
  while (live.prompts.length < 2) await pause(5);
  const t2 = live.prompts[1]!.turnId!;

  mock.timers.tick(3_000);
  live.usage({ input: 200, output: 80, cacheRead: 1000, cacheWrite: 50 }, 'anthropic/claude-sonnet', t1);
  usageReady1.resolve();

  gate.resolve();
  await pause(10);
  mock.timers.tick(2_000);
  const settleAt2 = Date.now();
  live.usage({ input: 350, output: 140, cacheRead: 1500, cacheWrite: 70 }, 'anthropic/claude-sonnet', t2);
  live.settle({}, t2);
  await second;

  const rows = await w.waitRows(4);
  const { starts, ends } = pairs(rows);
  assert.deepEqual(starts.map(row => row.turn), [t1, t2]);
  assert.deepEqual(ends.map(row => row.turn), [t1, t2]);
  assert.equal(ends[0]!.at, settleAt1);
  assert.equal(ends[1]!.at, settleAt2);
  assert.deepEqual(ends[0]!.usage, { input: 200, output: 80, cacheRead: 1000, cacheWrite: 50 });
  assert.deepEqual(ends[1]!.usage, { input: 150, output: 60, cacheRead: 500, cacheWrite: 20 });

  const butler = await w.service.start(user, {
    harness: 'claude',
    cwd: w.cwd,
    profile: { kind: 'interactive', env: {} },
    butler: { cell: 'default', project: 'demo', generation: 1, wi: 'wi_quota' },
  });
  const butlerLive = w.latest(butler.id);
  const butlerTurn = w.service.turn(user, { id: butler.id, text: 'work', source: 'workflow-system' });
  while (!butlerLive.prompts.length) await pause(5);
  const butlerToken = butlerLive.prompts[0]!.turnId!;
  butlerLive.emit({ type: 'prompt_error', errorMessage: '429 limit reached', resetsAt: Date.now() + 3_600_000 });
  butlerLive.settle({}, butlerToken);
  await pause(20);
  assert.ok(w.service.quotaUntil(butler.id));

  const allRows = await readTurns(w.state);
  const butlerEnd = allRows.find(row => 'how' in row && row.turn === butlerToken);
  assert.ok(butlerEnd);
  assert.equal(butlerEnd!.how, 'failed');
  assert.equal(butlerEnd!.reason, 'quota');

  w.service.endQuotaWait(butler.id);
  await butlerTurn.catch(() => undefined);
});

test('Pi fixture marks native and compaction usage refreshes with their turn', { timeout: 30_000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pf-pi-turn-record-')));
  later(t, () => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(dir, 'work');
  const state = join(dir, 'state');
  const binary = join(dir, 'pi.mjs');
  await mkdir(cwd, { recursive: true });
  await copyFile(new URL('../src/adapters/fixtures/pi.mjs', import.meta.url), binary);
  await chmod(binary, 0o700);
  const adapter = createPiAdapter(() => binary);
  const service = sessions({ state, workspace: dir, adapters: { pi: adapter, claude: adapter }, publish() {} });
  later(t, () => Promise.all([...service.hosts.keys()].map(id => service.close(id))));

  const { id } = await service.start(user, { harness: 'pi', cwd });
  await service.turn(user, { id, text: 'report usage', source: 'user' });
  await service.turn(user, { id, text: '/compact', source: 'user' });
  const deadline = performance.now() + 2_000;
  while ((await readTurns(state)).length < 4 && performance.now() < deadline) await pause(20);

  const { starts, ends } = pairs(await readTurns(state));
  assert.equal(starts.length, 2);
  assert.equal(ends.length, 2);
  assert.equal(ends[0]!.how, 'done');
  assert.equal(ends[0]!.model, 'fixture/pi-standard');
  assert.deepEqual(ends[0]!.usage, { input: 100, output: 50, cacheRead: 3000, cacheWrite: 2000 });
  assert.equal(ends[1]!.how, 'done');
  assert.equal('usage' in ends[1]!, false);
});

test('write failures log once without breaking the turn and rejected inputs record nothing', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });
  const live = w.latest(id);

  const running = w.service.turn(user, { id, text: 'in flight', source: 'user' });
  while (!live.prompts.length) await pause(5);
  await new Promise(setImmediate);
  const busy = await w.service.admit({ id, text: 'rejected while busy', source: 'user' });
  assert.equal(busy.outcome, 'deferred');
  live.settle({}, live.prompts[0]!.turnId);
  await running;

  const { starts, ends } = pairs(await readTurns(w.state));
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);

  const brokenState = join(w.root, 'broken-state');
  await mkdir(brokenState, { recursive: true });
  await copyFile(join(w.state, 'turns', (await readdir(join(w.state, 'turns')))[0]!), join(brokenState, 'turns'));
  const logged: string[] = [];
  const { TurnRecorder } = await import('../src/turn-record.ts');
  const recorder = new TurnRecorder({ state: brokenState, log: line => logged.push(line) }, w.service.store.sessions.get(id)!);
  recorder.start('t-fail-write', Date.now(), { source: 'user' });
  recorder.end('t-fail-write', { at: Date.now(), how: 'done' });
  await new Promise(setImmediate);
  assert.equal(logged.length, 2);
});

test('an abrupt crash leaves only the start row and a restarted host appends subsequent turns normally', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });

  const first = w.service.turn(user, { id, text: 'round 1', source: 'user' });
  while (!w.latest(id).prompts.length) await pause(5);
  const t1 = w.latest(id).prompts[0]!.turnId!;
  w.latest(id).usage({ input: 100, output: 40, cacheRead: 0, cacheWrite: 0 }, 'claude-sonnet', t1);
  w.latest(id).settle({}, t1);
  await first;

  void w.service.turn(user, { id, text: 'interrupted by crash', source: 'user' }).catch(() => undefined);
  while (w.latest(id).prompts.length < 2) await pause(5);
  const crashedToken = w.latest(id).prompts[1]!.turnId!;

  const beforeRestart = await readTurns(w.state);
  assert.equal(beforeRestart.filter(row => row.turn === crashedToken).length, 1);
  assert.equal('openedBy' in beforeRestart.at(-1)!, true);

  const nextService = w.restart();
  await nextService.resume(user, { id });
  const after = nextService.turn(user, { id, text: 'round after restart', source: 'user' });
  while (!w.latest(id).prompts.length) await pause(5);
  const t3 = w.latest(id).prompts[0]!.turnId!;
  w.latest(id).usage({ input: 190, output: 75, cacheRead: 10, cacheWrite: 5 }, 'claude-sonnet', t3);
  w.latest(id).settle({}, t3);
  await after;

  const afterRestart = await readTurns(w.state);
  const { starts, ends } = pairs(afterRestart);
  assert.deepEqual(starts.map(row => row.turn), [t1, crashedToken, t3]);
  assert.deepEqual(ends.map(row => row.turn), [t1, t3]);
  assert.deepEqual(ends[1]!.usage, { input: 90, output: 35, cacheRead: 10, cacheWrite: 5 });
});

test('a harness error before process exit preserves its failure reason instead of host exit text', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });

  const done = w.service.turn(user, { id, text: 'hello', source: 'user' }).catch(() => undefined);
  while (!w.latest(id).prompts.length) await pause(5);
  await new Promise(setImmediate);
  w.latest(id).emit({ type: 'prompt_error', errorMessage: 'Not logged in' });
  w.latest(id).exit(new Error('exited (1)'));
  await done;

  const { ends } = pairs(await readTurns(w.state));
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.how, 'failed');
  assert.equal(ends[0]!.reason, 'signin');
});

test('closing a session while its runtime is starting clears inFlight and records one closed row', async t => {
  const gate = Promise.withResolvers<void>();
  let gated = false;
  const w = await openWorld(t, {
    startGate: async () => {
      if (gated) await gate.promise;
    },
  });
  const created = w.service.store.create('claude', w.cwd);
  gated = true;
  const host = w.service.hostFor(created);
  const running = host.prompt('starting turn');
  await pause(10);
  const closing = w.service.close(created.id);
  gate.resolve();
  await Promise.all([closing, running]);

  assert.equal(w.service.store.sessions.get(created.id)!.inFlight, false);
  const { starts, ends } = pairs(await readTurns(w.state));
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.how, 'closed');
});

test('a timer sendId records openedBy timer and timer id, while user and letter turns keep their own openers', async t => {
  const w = await openWorld(t);
  const { id } = await w.service.start(user, { harness: 'claude', cwd: w.cwd });

  const timerTurn = w.service.turn(user, { id, text: '巡检', source: 'user', sendId: 'timer:t-daily:1767229200000' });
  while (w.latest(id).prompts.length < 1) await pause(5);
  w.latest(id).settle();
  await timerTurn;

  const userTurn = w.service.turn(user, { id, text: '追问', source: 'user', sendId: 'req-1' });
  while (w.latest(id).prompts.length < 2) await pause(5);
  w.latest(id).settle();
  await userTurn;

  const letterTurn = w.service.turn(user, { id, text: '来信', source: 'agent', sendId: 'timer:not-a-timer:1' });
  while (w.latest(id).prompts.length < 3) await pause(5);
  w.latest(id).settle();
  await letterTurn;

  const { starts } = pairs(await readTurns(w.state));
  assert.deepEqual(
    starts.map(row => ({ openedBy: row.openedBy, timer: row.timer, letter: row.letter })),
    [
      { openedBy: 'timer', timer: 't-daily', letter: undefined },
      { openedBy: 'user', timer: undefined, letter: undefined },
      { openedBy: 'letter', timer: undefined, letter: 'timer:not-a-timer:1' },
    ],
  );
});
