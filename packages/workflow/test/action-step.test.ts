// carries: packages/workflow/src/engine/actions.ts, packages/workflow/src/engine/start.ts, packages/workflow/src/engine/guard.ts, packages/workflow/src/engine/butler.ts, packages/workflow/src/engine/runs.ts, packages/workflow/src/model/run.ts
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  Guard, Slots, unmet, workflowRuns, type Action, type ActionMap, type LaneHeader, type LaneSnapshot, type Run,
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

test('a registered non-exclusive action runs in background, wakes butler, keeps awake steps, and stops cleanly', async t => {
  const on = stage(t);
  let gate = Promise.withResolvers<void>();
  let aborted = 0;
  const fetchAction: Action = {
    label: '拉取数据',
    async run({ input, signal }) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          aborted++;
          reject(new Error('aborted'));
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
    await assert.rejects(e.dispatch('draft'), /拉取数据 fetch 还在跑/);
    gate.resolve();
  });

  const doneTurn = await e.turn('tool.done', async () => {
    const last = e.guard.ledger(id).at(-1)!.change;
    assert.deepEqual(last, { kind: 'tool.done', tool: 'fetch', result: { status: 'done', count: 3, context: 'today' } });
    assert.equal(e.guard.members(id).woken.review?.live, true);
  });
  assert.match(doneTurn.text, /"tool":"fetch"/);

  gate = Promise.withResolvers<void>();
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

test('a non-code action interrupted by kill -9 settles on restart and wakes the butler', async t => {
  const root = mkdtempSync(join(tmpdir(), 'action-kill9-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runsDir = join(root, 'runs');
  const runPath = join(runsDir, id);
  mkdirSync(join(runPath, 'lane'), { recursive: true });
  writeFileSync(join(runPath, 'lane', 'LANE.md'), '---\nlane: digest\n---\n');
  const pidFile = join(root, 'worker.pid');
  const resultFile = join(root, 'fetch.result.json');
  const workerScript = join(root, 'worker.mts');
  writeFileSync(workerScript, `
import { writeFileSync } from 'node:fs';
import { Guard, Slots } from ${JSON.stringify(new URL('../index.ts', import.meta.url).href)};
const root = ${JSON.stringify(runsDir)};
const pidFile = ${JSON.stringify(pidFile)};
const actions = {
  fetch: { label: '拉取数据' },
};
const guard = new Guard({
  root, hub: 'here', bus: { publish() {} }, slots: new Slots({ job: 1, task: 1, heavy: 1 }),
  stepTimeoutMs: 60_000, stop: async () => {}, pendingwrites: { async enqueue() {} },
}, {
  dir: runId => root + '/' + runId,
  apart: () => undefined,
  copy: () => undefined,
  unreachable: () => false,
  landing: () => ({ queues: () => false, async leave() {}, async recover() {} }),
  actions,
});
await guard.open(${JSON.stringify(id)}, {
  project: ${JSON.stringify(project)},
  header: { lane: 'digest', steps: [{ id: 'fetch', run: 'tool:fetch' }] },
}, {});
await guard.apply(${JSON.stringify(id)}, { kind: 'tool.started', tool: 'fetch', step: 'fetch' });
writeFileSync(pidFile, String(process.pid));
setInterval(() => {}, 1000);
`);

  const child = spawn(process.execPath, [workerScript], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await until(() => existsSync(pidFile) || child.exitCode !== null);
  assert.equal(child.exitCode, null, stderr);
  child.kill('SIGKILL');
  await new Promise<void>(resolve => child.once('exit', () => resolve()));

  const on = stage(t);
  rmSync(on.root, { recursive: true, force: true });
  on.root = runsDir;
  on.dir = runPath;
  on.place = (runId: string) => join(runsDir, runId);

  writeFileSync(resultFile, JSON.stringify({ rows: 42 }));
  const settledAction: Action = {
    label: '拉取数据',
    async run() { return { rows: 0 }; },
    async settle(run: Run) {
      if (!existsSync(resultFile)) return undefined;
      return { kind: 'tool.done', tool: run.tool!, result: JSON.parse(readFileSync(resultFile, 'utf8')) };
    },
  };
  const restarted = engine(on, { actions: { fetch: settledAction } });
  await restarted.guard.recover();
  assert.equal(restarted.guard.get(id).tool, undefined);
  assert.equal(restarted.guard.get(id).awaiting, 'butler');
  assert.deepEqual(restarted.guard.ledger(id).at(-1)!.change, { kind: 'tool.done', tool: 'fetch', result: { rows: 42 } });
  await restarted.butler.start();
  await restarted.turn('run.recovered', async () => {});
  await restarted.die();
});

test('workflowRuns allows a registered non-code action and readmits its job slot on restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'runs-action-'));
  const alive: (() => void)[] = [];
  t.after(() => {
    for (const die of alive) die();
    rmSync(root, { recursive: true, force: true });
  });
  const work = join(root, 'work');
  mkdirSync(work, { recursive: true });
  const runsRoot = join(root, 'runs');
  const shared = kept();
  const header: LaneHeader = {
    format: 1,
    lane: 'digest',
    summary: 'Fetch',
    steps: [{ id: 'fetch', run: 'tool:fetch' }],
  };
  const lanes = {
    async read() {
      return {
        files: { 'LANE.md': '---\nlane: digest\n---\n' },
        header,
        pin: { source: 'workspace' as const, name: 'digest', version: 0, hash: 'h' },
        hash: 'h',
        builtin: false,
        versionLabel: 'v0',
      };
    },
    async snapshot(_name: string, dir: string) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'LANE.md'), '---\nlane: digest\n---\n');
    },
  };
  const gate = Promise.withResolvers<void>();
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
        fetch: {
          label: '拉取数据',
          async run({ signal }) {
            await Promise.race([
              gate.promise,
              new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true })),
            ]);
            return { ok: true };
          },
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
  await first.it.call(butler, '/agent/start', { wi: opened.id, role: 'step', step: 'fetch' });
  assert.equal(first.it.guard.get(opened.id).tool, 'fetch');
  await first.it.close();

  const second = await startHost();
  assert.equal(second.it.guard.slots.snapshot().job, 1);
  assert.deepEqual(second.it.guard.ledger(opened.id).at(-1)!.change, { kind: 'tool.done', tool: 'fetch', cause: 'station_restart' });
  await second.it.close();
});
