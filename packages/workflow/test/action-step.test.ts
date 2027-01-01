// carries: packages/workflow/src/engine/actions.ts, packages/workflow/src/engine/start.ts, packages/workflow/src/engine/guard.ts, packages/workflow/src/engine/butler.ts, packages/workflow/src/engine/runs.ts, packages/workflow/src/model/run.ts, packages/workflow/src/model/header.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseHeader, Slots, unmet, validateHeader, workflow, workflowRuns,
  type Action, type ActionMap, type LaneHeader, type LaneSnapshot, type Run,
} from '@polyforge/workflow/host';
import { engine, id, owner, project, stage } from './engine-world.ts';
import { fakeHost, kept, until } from './stand-ins.ts';

const butler = { kind: 'butler' } as const;

const nonCodeHeader: LaneHeader = {
  format: 1,
  lane: 'digest',
  summary: 'Fetch and summarize',
  steps: [
    { id: 'draft', run: 'session', brief: 'write.md' },
    { id: 'fetch', run: 'tool:fetch' },
    { id: 'lock', run: 'tool:lock' },
    { id: 'review', run: 'session', brief: 'check.md' },
  ],
};

test('unmet blocks only unregistered tool actions', () => {
  const header: LaneHeader = {
    format: 1,
    lane: 'digest',
    summary: 'Fetch',
    steps: [
      { id: 'fetch', run: 'tool:fetch' },
      { id: 'upload', run: 'tool:upload' },
    ],
  };
  assert.deepEqual(unmet(header, []), { tools: ['fetch', 'upload'], verbs: [], evidence: [] });
  assert.deepEqual(unmet(header, [], { fetch: { label: '抓取' } }), { tools: ['upload'], verbs: [], evidence: [] });
  assert.equal(unmet(header, [], { fetch: { label: '抓取' }, upload: { label: '上传' } }), undefined);
});

test('header validation reads registered actions and rejects unknown tool actions', () => {
  const md = `---
format: 1
lane: digest
summary: Fetch digest
steps:
  - {id: fetch, run: tool:fetch}
  - {id: clarify, run: tool:clarify, brief: steps/clarify.md}
---
Run fetch.
`;
  const actions = {
    fetch: { label: '拉取数据', mode: 'background' as const },
    clarify: { label: '澄清', mode: 'background' as const, brief: true },
  };
  assert.throws(() => parseHeader(md, 'digest'), /fetch\.run/);
  const parsed = validateHeader(md, ['steps/clarify.md'], 'digest', parseHeader, { actions });
  assert.deepEqual(parsed.steps.map(s => s.run), ['tool:fetch', 'tool:clarify']);
  assert.throws(
    () => parseHeader(md.replace('tool:fetch', 'tool:other'), 'digest', { actions }),
    /fetch\.run/,
  );
  assert.throws(
    () => parseHeader(md.replace('{id: fetch, run: tool:fetch}', '{id: fetch, run: tool:fetch, brief: steps/clarify.md}'), 'digest', { actions }),
    /fetch\.brief/,
  );
});

test('a registered non-exclusive action runs in background, wakes butler, keeps awake steps, and stops cleanly', async t => {
  const on = stage(t);
  let gate = Promise.withResolvers<void>();
  let aborted = 0;
  let lateReturn = false;
  const fetchAction: Action = {
    label: '拉取数据',
    mode: 'background',
    async run({ input, signal }) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          aborted++;
          if (lateReturn) resolve();
          else reject(new Error('aborted'));
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        gate.promise.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return { status: 'done', count: 3, context: (input as { context?: string }).context };
    },
  };
  const lockAction: Action = {
    label: '独占动作',
    mode: 'background',
    alone: true,
    async run() {
      return { status: 'done' };
    },
  };
  const actions: ActionMap = { fetch: fetchAction, lock: lockAction };
  const e = engine(on, { actions });
  await e.guard.open(id, { project, header: nonCodeHeader } as unknown as LaneSnapshot, {});
  await e.butler.start();
  await e.turn('run.opened', async () => {
    assert.deepEqual(await e.life.wake({ wi: id, step: 'review', from: 'draft' }), { state: 'started', session: 's1', step: 'review' });
    assert.deepEqual(await e.dispatch('fetch', { context: 'today' }), { step: 'fetch', round: 1 });
    assert.equal(e.guard.get(id).tool, 'fetch');
    assert.equal(e.guard.alone(e.guard.get(id)), false);
    assert.equal(e.guard.holdsHost(e.guard.get(id)), false);
    assert.equal(e.guard.members(id).woken.review?.live, true);
    assert.ok(!on.calls.includes('stop s1'));
    await assert.rejects(e.dispatch('draft'), /拉取数据 fetch 还在运行/);
    gate.resolve();
  });

  const doneTurn = await e.turn('tool.done', async () => {
    const last = e.guard.ledger(id).at(-1)!.change;
    assert.deepEqual(last, { kind: 'tool.done', tool: 'fetch', result: { status: 'done', count: 3, context: 'today' } });
    assert.equal(e.guard.members(id).woken.review?.live, true);
  });
  assert.match(doneTurn.text, /"tool":"fetch"/);

  gate = Promise.withResolvers<void>();
  lateReturn = true;
  await e.dispatch('fetch');
  assert.equal(e.guard.get(id).tool, 'fetch');
  await e.call(owner, '/run/stop', { wi: id });
  assert.equal(aborted, 1);
  assert.equal(e.guard.get(id).tool, undefined);
  assert.equal(e.guard.get(id).awaiting, 'butler');
  assert.deepEqual(e.guard.ledger(id).at(-1)!.change, { kind: 'tool.done', tool: 'fetch', cause: 'stopped' });

  await e.life.wake({ wi: id, step: 'review', from: 'draft' });
  assert.equal(e.guard.members(id).woken.review?.live, true);
  await e.guard.apply(id, { kind: 'tool.started', tool: 'lock', step: 'lock' });
  assert.equal(e.guard.alone(e.guard.get(id)), true);
  assert.equal(e.guard.holdsHost(e.guard.get(id)), true);
  assert.equal(e.guard.members(id).woken.review?.live, false);
  await e.guard.apply(id, { kind: 'tool.done', tool: 'lock', result: { status: 'done' } });
  await e.die();
});

test('a stop arriving before a background action starts skips run and records stopped', async t => {
  const on = stage(t);
  let ran = 0;
  const holdCommit = Promise.withResolvers<void>();
  const enteredFollow = Promise.withResolvers<void>();
  const fetchAction: Action = {
    label: '拉取数据',
    mode: 'background',
    async run({ signal }) {
      ran++;
      await new Promise<void>(resolve => {
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { ok: true };
    },
  };
  const e = engine(on, {
    actions: { fetch: fetchAction },
    follow: {
      async committed({ run }) {
        if (run.tool !== 'fetch') return;
        enteredFollow.resolve();
        await holdCommit.promise;
      },
    },
  });
  await e.guard.open(id, { project, header: nonCodeHeader } as unknown as LaneSnapshot, {});
  const starting = e.dispatch('fetch');
  await enteredFollow.promise;
  const stopping = e.call(owner, '/run/stop', { wi: id });
  holdCommit.resolve();
  await Promise.all([starting, stopping]);
  assert.equal(ran, 0);
  assert.equal(e.guard.get(id).tool, undefined);
  assert.deepEqual(e.guard.ledger(id).at(-1)!.change, { kind: 'tool.done', tool: 'fetch', cause: 'stopped' });
  await e.die();
});

test('an exclusive background action does not start when stopping awake members fails', async t => {
  const on = stage(t);
  let ran = 0;
  let failMemberWrite = false;
  const lockAction: Action = {
    label: '独占动作',
    mode: 'background',
    alone: true,
    async run() {
      ran++;
      return { ok: true };
    },
  };
  const e = engine(on, {
    actions: { lock: lockAction },
    crashpoint(point) {
      if (failMemberWrite && point === 'beforeMemberWrite') throw new Error('disk full');
    },
  });
  await e.guard.open(id, { project, header: nonCodeHeader } as unknown as LaneSnapshot, {});
  await e.life.wake({ wi: id, step: 'review', from: 'draft' });
  assert.equal(e.guard.members(id).woken.review?.live, true);
  failMemberWrite = true;
  await assert.rejects(e.dispatch('lock'), /disk full/);
  assert.equal(ran, 0);
  assert.equal(e.guard.get(id).tool, undefined);
  assert.equal(e.guard.get(id).awaiting, 'butler');
  assert.deepEqual(e.guard.ledger(id).at(-1)!.change, { kind: 'tool.done', tool: 'lock', cause: 'disk full' });
  await e.die();
});

test('a non-code action dispatched via /agent/start and interrupted by kill -9 settles once across two restarts and wakes the butler', async t => {
  const root = mkdtempSync(join(tmpdir(), 'action-kill9-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = join(root, 'runs');
  const runPath = join(runsDir, id);
  mkdirSync(join(runPath, 'lane'), { recursive: true });
  writeFileSync(join(runPath, 'lane', 'LANE.md'), '---\nformat: 1\nlane: digest\nsummary: Fetch\nsteps:\n  - {id: fetch, run: tool:fetch}\n---\n');
  const readyFile = join(root, 'ready');
  const resultFile = join(root, 'fetch.result.json');
  const workerScript = join(root, 'worker.mts');
  writeFileSync(workerScript, `
import { writeFileSync } from 'node:fs';
import { Guard, runs, runWords, serve, Slots } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
const root = ${JSON.stringify(runsDir)};
const readyFile = ${JSON.stringify(readyFile)};
const resultFile = ${JSON.stringify(resultFile)};
const guard = new Guard({
  root, hub: 'here', bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
  stepTimeoutMs: 60_000, stop: async () => {},
}, {
  dir: runId => root + '/' + runId,
  apart: () => undefined,
});
const options = {
  hub: 'here',
  guard,
  sessions: {
    async start() { return { id: 's1' }; },
    async resume() { return { id: 's1' }; },
    async deliver() { return { accepted: true }; },
    stop() {},
  },
  dispatch: () => ({ env: {}, revoke() {} }),
};
const { handlers } = runs(options, {
  dir: runId => root + '/' + runId,
  words: runWords,
  actions: {
    fetch: {
      label: '拉取数据',
      mode: 'background',
      async run() {
        writeFileSync(resultFile, JSON.stringify({ rows: 42 }), { flush: true });
        writeFileSync(readyFile, String(process.pid), { flush: true });
        await new Promise(() => setInterval(() => {}, 1000));
      },
    },
  },
  ask: async () => {},
  candidate: () => ({ harness: 'pi' }),
  prepare: () => ({}),
  program: async () => ({ workspace: root, env: {} }),
  opening: () => '',
  background: async () => [],
  cleanup() {},
});
const call = serve(options, handlers);
await guard.open(${JSON.stringify(id)}, {
  project: ${JSON.stringify(project)},
  header: { lane: 'digest', steps: [{ id: 'fetch', run: 'tool:fetch' }] },
}, {});
await call({ kind: 'butler' }, '/agent/start', { wi: ${JSON.stringify(id)}, role: 'step', step: 'fetch' });
setInterval(() => {}, 1000);
`);

  const child = spawn(process.execPath, [workerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await until(() => existsSync(readyFile) || child.exitCode !== null);
  assert.equal(child.exitCode, null, stderr);
  assert.equal(existsSync(resultFile), true);
  child.kill('SIGKILL');
  await new Promise<void>(resolve => child.once('exit', () => resolve()));

  const settledAction: Action = {
    label: '拉取数据',
    mode: 'background',
    async run() { return { rows: 0 }; },
    async settle(run: Run) {
      if (!existsSync(resultFile)) return undefined;
      return { kind: 'tool.done', tool: run.tool!, result: JSON.parse(readFileSync(resultFile, 'utf8')) };
    },
  };

  let ledgerLen = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    const on = stage(t);
    rmSync(on.root, { recursive: true, force: true });
    on.root = runsDir;
    on.dir = runPath;
    on.place = (runId: string) => join(runsDir, runId);
    const restarted = engine(on, { actions: { fetch: settledAction } });
    await restarted.guard.recover();
    assert.equal(restarted.guard.get(id).tool, undefined);
    assert.equal(restarted.guard.get(id).awaiting, 'butler');
    const ledger = restarted.guard.ledger(id);
    if (attempt === 0) ledgerLen = ledger.length;
    else assert.equal(ledger.length, ledgerLen);
    assert.deepEqual(ledger.at(-1)!.change, { kind: 'tool.done', tool: 'fetch', result: { rows: 42 } });
    await restarted.butler.start();
    await restarted.turn('run.recovered', async () => {});
    await restarted.die();
  }
});

test('workflowRuns parses a real LANE.md with custom exclusive and brief actions, readmits slots, and replays cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'runs-action-'));
  const alive: (() => void)[] = [];
  t.after(() => {
    for (const die of alive) die();
    rmSync(root, { recursive: true, force: true });
  });
  const work = join(root, 'work');
  const factory = join(root, 'factory');
  const custom = join(root, 'custom');
  mkdirSync(work, { recursive: true });
  mkdirSync(factory, { recursive: true });
  mkdirSync(join(custom, 'digest', 'steps'), { recursive: true });
  writeFileSync(join(custom, 'digest', 'steps', 'clarify.md'), 'Ask or fix.\n');
  writeFileSync(join(custom, 'digest', 'LANE.md'), `---
format: 1
lane: digest
summary: Exclusive fetch and brief action
steps:
  - {id: lockfetch, run: tool:lockfetch}
  - {id: clarify, run: tool:clarify, brief: steps/clarify.md}
---
Run lockfetch then clarify.
`);
  const runsRoot = join(root, 'runs');
  const shared = kept();
  const gate = Promise.withResolvers<void>();
  const actionMeta = {
    lockfetch: { label: '独占拉取', alone: true, mode: 'background' as const },
    clarify: { label: '澄清', brief: true, mode: 'background' as const },
  };
  const { lanes } = workflow({ factory, custom, fields: { actions: actionMeta } });

  const startHost = async () => {
    const host = fakeHost(shared);
    const sessions = {
      ...host.steps,
      ...host.butlers,
      start: (p: never, input: { profile: { kind: string } }) =>
        input.profile.kind === 'step' ? host.steps.start(p, input as never) : host.butlers.start(p, input as never),
      resume: (p: never, input: { profile: { kind: string } }) =>
        input.profile.kind === 'step' ? host.steps.resume(p, input as never) : host.butlers.resume(p, input as never),
      stop: (p: never, input: { id: string }) => input.id.startsWith('b') ? host.butlers.stop(p, input) : host.steps.stop(p, input),
    } as never;
    const it = workflowRuns({
      root: runsRoot,
      bus: host.bus,
      slots: new Slots({ job: 1, task: 1, heavy: 1 }),
      stepTimeoutMs: () => 3_600_000,
      sessionMessages: s => [s],
      sessions,
      lanes,
      actions: {
        lockfetch: {
          label: actionMeta.lockfetch.label,
          alone: actionMeta.lockfetch.alone,
          mode: 'background',
          async run({ signal }) {
            await Promise.race([
              gate.promise,
              new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })),
            ]);
            return { ok: true };
          },
        },
        clarify: {
          label: actionMeta.clarify.label,
          brief: actionMeta.clarify.brief,
          mode: 'background',
          async run() { return { ok: true }; },
        },
      },
      home: workspace => join(workspace, 'capsules'),
      dispatch: () => ({ env: {}, revoke() {} }),
      mailbox: { async resume() {}, async migrate() {}, async migrateSession() {} },
      tell() {},
      steps: {
        candidate: () => ({ harness: 'pi' }),
        prepare: () => ({}),
        opening: () => '',
        background: async () => [],
        cleanup() {},
        program: async () => ({ workspace: work, env: {} }),
      },
      executor: {
        select: async () => ({ harness: 'pi', requested: undefined }),
        handbook: async () => '手册',
        addressBook: () => '',
        threshold: () => Infinity,
        pass: () => ({ env: {}, bind() {}, revoke() {} }),
      },
      projects: { freeze: () => ({}), agent: () => undefined },
      elsewhere: { evidence: [], refusal: (name, missing) => `${name} ${JSON.stringify(missing)}` },
      admission() {},
      async reap() {},
      log() {},
    });
    alive.push(() => { host.die(); for (const row of it.rows.values()) row.driver.stop(); });
    await it.recover();
    it.serve();
    return { it, host };
  };

  const first = await startHost();
  const opened = await first.it.start({ name: 'digest', workspace: work });
  await first.it.call(butler, '/agent/start', { wi: opened.id, role: 'step', step: 'lockfetch' });
  assert.equal(first.it.guard.get(opened.id).tool, 'lockfetch');
  await first.it.close();

  const second = await startHost();
  assert.equal(second.it.guard.slots.snapshot().job, 1);
  assert.deepEqual(second.it.guard.ledger(opened.id).at(-1)!.change, { kind: 'tool.done', tool: 'lockfetch', cause: 'station_restart' });

  await second.it.call(butler, '/agent/start', { wi: opened.id, role: 'step', step: 'clarify' });
  assert.equal(second.it.find(opened.id).step, 'clarify');
  await second.it.close();
});
