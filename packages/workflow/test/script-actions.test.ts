// carries: packages/workflow/src/model/header.ts, packages/workflow/src/engine/script.ts, packages/workflow/src/engine/script-run.ts, packages/workflow/src/engine/runs.ts, packages/workflow/src/engine/records.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LaneActionMeta, LaneFiles, LaneHeader } from '@polyforge/contract';
import {
  customWorkflowsDir, freezeHeader, Slots, workflow, workflowRuns,
  type Action, type ActionMap, type LaneSnapshot,
} from '@polyforge/workflow/host';
import { engine, id, project, stage, type World } from './engine-world.ts';
import { fakeHost, kept, until } from './stand-ins.ts';
import { laneCode, makeFactory, temp } from './write-lane.ts';

const T = { timeout: 30_000 };
const rows = (on: World, file: string): any[] =>
  existsSync(join(on.dir, file))
    ? readFileSync(join(on.dir, file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
const last = (e: ReturnType<typeof engine>) => e.guard.ledger(id).at(-1)!.change as any;

async function laneHost(t: TestContext, actions?: Readonly<Record<string, LaneActionMeta>>) {
  const root = await temp(t, 'actions-lane-');
  const { lanes } = workflow({
    factory: await makeFactory(t),
    custom: customWorkflowsDir(root),
    ...(actions && { fields: { actions } }),
  });
  const makeCopy = async (files: LaneFiles) => {
    const { id: copyId } = await lanes.openCopy({ kind: 'new', name: 'digest' });
    for (const [path, content] of Object.entries(files)) await lanes.writeCopy(copyId, { path, content });
    return copyId;
  };
  return { lanes, makeCopy };
}

test('actions header validation reads LaneFields.actions and refuses non-script steps or unknown action names', T, async t => {
  const meta: Record<string, LaneActionMeta> = {
    notify: { label: '发通知', mode: 'inline' },
    'audit-log': { label: '记审计', mode: 'background' },
  };
  const { lanes, makeCopy } = await laneHost(t, meta);
  const good: LaneFiles = {
    'LANE.md': [
      '---',
      'format: 1',
      'lane: digest',
      'summary: notify after write',
      'steps:',
      '  - id: send',
      '    run: scripts/send.ts',
      '    budget: 5m',
      '    actions: [notify, audit-log]',
      '---',
      '正文',
    ].join('\n'),
    'scripts/send.ts': "export default () => ({ status: 'done', text: 'ok' });\n",
  };
  const saved = await lanes.saveCopy(await makeCopy(good));
  assert.deepEqual(saved.header.steps[0]!.actions, ['notify', 'audit-log']);

  const badCopy = await lanes.openCopy({ kind: 'new', name: 'bad-actions' });
  await lanes.writeCopy(badCopy.id, { path: 'write.md', content: 'Write.' });
  await lanes.writeCopy(badCopy.id, { path: 'scripts/send.ts', content: good['scripts/send.ts']! });
  for (const [name, md, pattern] of [
    ['session step', '---\nformat: 1\nlane: bad-actions\nsummary: bad\nsteps:\n  - id: write\n    run: session\n    brief: write.md\n    actions: [notify]\n---\n正文\n', /write\.actions.*只有脚本步骤能写/],
    ['script reserved', good['LANE.md']!.replace('lane: digest', 'lane: bad-actions').replace('[notify, audit-log]', '[script]'), /send\.actions.*保留.*script/],
    ['unknown action', good['LANE.md']!.replace('lane: digest', 'lane: bad-actions').replace('[notify, audit-log]', '[unknown]'), /send\.actions.*unknown.*未登记/],
    ['empty action', good['LANE.md']!.replace('lane: digest', 'lane: bad-actions').replace('[notify, audit-log]', '[""]'), /send\.actions.*非空/],
    ['not an array', good['LANE.md']!.replace('lane: digest', 'lane: bad-actions').replace('[notify, audit-log]', 'notify'), /send\.actions.*列表/],
  ] as const) {
    await lanes.writeCopy(badCopy.id, { path: 'LANE.md', content: md });
    assert.match((await lanes.readCopy(badCopy.id)).errors.join('\n'), pattern, name);
    await assert.rejects(lanes.saveCopy(badCopy.id), (error: Error) => laneCode('lane-invalid')(error) && pattern.test(error.message), name);
  }

  const defaultHost = await laneHost(t);
  const copyId = await defaultHost.makeCopy(good);
  assert.match((await defaultHost.lanes.readCopy(copyId)).errors.join('\n'), /send\.actions.*notify.*未登记/);
});

test('a code-free pipeline invokes a declared business action via call(), logs calls separately, and marks host-written evidence synthetic', T, async t => {
  const received: unknown[] = [];
  const notifyAction: Action<{ title: string; body: string; count: number }, { id: string }> = {
    label: '发通知',
    mode: 'background',
    async run({ input }) {
      received.push(input);
      return { id: `msg-${input.count}` };
    },
  };
  const { lanes, makeCopy } = await laneHost(t, { notify: notifyAction });
  const fetchCode = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export default async ({ inputs, record }) => {
      mkdirSync('artifacts', { recursive: true });
      const sources = inputs.sources.split(',');
      const got = await Promise.all(sources.map(src =>
        record('fetch', [process.execPath, '-e', 'console.log(' + JSON.stringify(src) + ')'], { unit: src })));
      if (got.some(row => row.exit !== 0)) return { status: 'fail', text: 'failed' };
      writeFileSync('artifacts/sources.json', JSON.stringify(sources));
      return { status: 'done', text: 'fetched ' + sources.length, fields: { count: sources.length } };
    };
  `;
  const sendCode = `
    import { readFileSync } from 'node:fs';
    export default async ({ inputs, call }) => {
      const body = readFileSync(inputs.summary, 'utf8').trim();
      const sent = await call('notify', { title: inputs.title, body, count: Number(inputs.count) });
      return { status: 'done', text: 'sent ' + sent.id, fields: { message: sent.id } };
    };
  `;
  const saved = await lanes.saveCopy(await makeCopy({
    'LANE.md': [
      '---',
      'format: 1',
      'lane: digest',
      'summary: fetch, write, notify',
      'params: {sources: "a.example,b.example"}',
      'done: [{handoff: message}]',
      'steps:',
      '  - id: fetch',
      '    run: scripts/fetch.ts',
      '    budget: 1m',
      '    inputs: {sources: "param:sources"}',
      '    owes: [{file: artifacts/sources.json}, {handoff: count}, {evidence: fetch}]',
      '  - id: write',
      '    run: session',
      '    brief: write.md',
      '    owes: [{file: artifacts/summary.md}, {handoff: title}]',
      '  - id: send',
      '    run: scripts/send.ts',
      '    budget: 1m',
      '    inputs: {title: "handoff:write.title", summary: "file:artifacts/summary.md", count: "handoff:fetch.count"}',
      '    actions: [notify]',
      '    owes: [{handoff: message}]',
      '---',
      '正文',
    ].join('\n'),
    'write.md': 'Write summary.',
    'scripts/fetch.ts': fetchCode,
    'scripts/send.ts': sendCode,
  }));

  const on = stage(t);
  const scriptsDir = join(on.dir, 'lane', 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, 'fetch.ts'), fetchCode);
  writeFileSync(join(scriptsDir, 'send.ts'), sendCode);
  const e = engine(on, { actions: { notify: notifyAction } });
  await e.guard.open(id, { project, header: freezeHeader(saved.header) } as unknown as LaneSnapshot, {});

  await e.dispatch('fetch');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'done');

  await e.dispatch('write');
  writeFileSync(join(on.dir, 'artifacts/summary.md'), 'All good.\n');
  await e.handoff('write', 'done', '---\ntitle: Weekly\n---\nReady.');

  await e.dispatch('send');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'done');
  assert.deepEqual(last(e).result.fields, { message: 'msg-2' });
  assert.deepEqual(received, [{ title: 'Weekly', body: 'All good.', count: 2 }]);

  const calls = rows(on, 'scripts/send@3.calls.jsonl');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'notify');
  assert.deepEqual(calls[0].input, { title: 'Weekly', body: 'All good.', count: 2 });
  assert.deepEqual(calls[0].result, { id: 'msg-2' });
  assert.ok(calls[0].started && calls[0].ended);

  assert.equal(e.guard.ledger(id).some(entry => JSON.stringify(entry).includes('msg-2') && entry.change.kind !== 'tool.done'), false);
  const allEvidence = rows(on, 'evidence.jsonl');
  assert.equal(allEvidence.some(row => row.label === 'notify'), false);
  const fetchRecorded = allEvidence.filter(row => row.step === 'fetch' && !row.synthetic);
  const fetchSynthetic = allEvidence.filter(row => row.step === 'fetch' && row.synthetic === true);
  assert.equal(fetchRecorded.length, 2);
  assert.equal(fetchSynthetic.length, 1);
  const sendSynthetic = allEvidence.filter(row => row.step === 'send');
  assert.equal(sendSynthetic.length, 1);
  assert.equal(sendSynthetic[0].synthetic, true);

  await e.decide('done', 'done');
  await e.die();
});

test('undeclared, unprovided and exclusive actions are refused before running and at call time with clear reasons', T, async t => {
  const on = stage(t);
  const scriptsDir = join(on.dir, 'lane', 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, 'undeclared.ts'), `
    export default async ({ call }) => {
      try {
        await call('notify', { msg: 'hi' });
        return { status: 'done', text: 'unexpected' };
      } catch (error) {
        return { status: 'fail', text: (error as Error).message };
      }
    };
  `);
  writeFileSync(join(scriptsDir, 'ok.ts'), `export default () => ({ status: 'done', text: 'ok' });`);
  writeFileSync(join(scriptsDir, 'failing.ts'), `
    export default async ({ call }) => {
      try {
        await call('broken', { key: 'k1' });
        return { status: 'done', text: 'unexpected' };
      } catch (error) {
        return { status: 'fail', text: (error as Error).message };
      }
    };
  `);

  const actions: ActionMap = {
    notify: { label: '通知', mode: 'inline', async run() { return { ok: true }; } },
    lock: { label: '独占动作', mode: 'background', alone: true, async run() { return { ok: true }; } },
    broken: { label: '坏动作', mode: 'inline', async run() { throw new Error('upstream down'); } },
  };
  const header = freezeHeader({
    format: 1,
    lane: 'check-actions',
    summary: 'check action guards',
    steps: [
      { id: 'undeclared', run: 'scripts/undeclared.ts', budget: '1m' },
      { id: 'missing', run: 'scripts/ok.ts', budget: '1m', actions: ['absent'] },
      { id: 'exclusive', run: 'scripts/ok.ts', budget: '1m', actions: ['lock'] },
      { id: 'failing', run: 'scripts/failing.ts', budget: '1m', actions: ['broken'] },
    ],
  });
  const e = engine(on, { actions });
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});

  await assert.rejects(e.dispatch('missing'), /absent.*没有提供/);
  assert.equal(e.guard.get(id).tool, undefined);

  await assert.rejects(e.dispatch('exclusive'), /lock.*独占/);
  assert.equal(e.guard.get(id).tool, undefined);

  await e.dispatch('undeclared');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'fail');
  assert.match(last(e).result.text, /没有.*声明.*notify/);

  await e.dispatch('failing');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'fail');
  assert.match(last(e).result.text, /upstream down/);
  const failedCalls = rows(on, 'scripts/failing@2.calls.jsonl');
  assert.equal(failedCalls.length, 1);
  assert.equal(failedCalls[0].action, 'broken');
  assert.match(failedCalls[0].error, /upstream down/);
  await e.die();
});

test('workflowRuns refuses unprovided or exclusive script actions before creating a run directory', T, async t => {
  const root = mkdtempSync(join(tmpdir(), 'runs-script-actions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, 'work');
  mkdirSync(work, { recursive: true });
  const runsRoot = join(root, 'runs');
  const shared = kept();
  const host = fakeHost(shared);
  t.after(() => host.die());

  const byName = new Map<string, LaneHeader>([
    ['unprovided', {
      format: 1, lane: 'unprovided', summary: 'uses missing action',
      steps: [{ id: 'send', run: 'scripts/send.ts', budget: '1m', actions: ['notify'] }],
    }],
    ['exclusive', {
      format: 1, lane: 'exclusive', summary: 'uses exclusive action',
      steps: [{ id: 'send', run: 'scripts/send.ts', budget: '1m', actions: ['lock'] }],
    }],
  ]);
  const it = workflowRuns({
    root: runsRoot,
    bus: host.bus,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stepTimeoutMs: () => 3_600_000,
    sessionMessages: s => [s],
    sessions: { ...host.steps, ...host.butlers } as never,
    lanes: {
      async read(name) {
        const header = byName.get(name)!;
        return {
          files: { 'LANE.md': `---\nlane: ${name}\n---\n` },
          header,
          pin: { source: 'workspace', name, version: 0, hash: 'h' },
          hash: 'h',
          builtin: false,
          versionLabel: 'v0',
        };
      },
      async snapshot(_name, dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'LANE.md'), '---\nlane: x\n---\n');
      },
    },
    actions: {
      lock: { label: '独占动作', mode: 'background', alone: true, async run() { return { ok: true }; } },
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
  t.after(() => it.close());

  await assert.rejects(it.start({ name: 'unprovided', workspace: work }), /notify.*没有提供/);
  await assert.rejects(it.start({ name: 'exclusive', workspace: work }), /lock.*独占/);
  assert.equal(existsSync(join(work, 'capsules')), false);
});

test('stopping or timing out a script rejects later calls and waits for in-flight action cleanup before settling', T, async t => {
  for (const mode of ['stop', 'timeout'] as const) {
    const on = stage(t);
    const scriptsDir = join(on.dir, 'lane', 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(join(scriptsDir, 'wait.ts'), `
      export default async ({ call }) => {
        process.on('SIGTERM', () => {
          void call('after', { late: true }).catch(() => {}).finally(() => process.exit(1));
        });
        await call('hold', { mode: ${JSON.stringify(mode)} }).catch(() => {});
        await call('after', { afterHold: true }).catch(() => {});
        return { status: 'done', text: 'finished' };
      };
    `);

    const entered = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const releaseCleanup = Promise.withResolvers<void>();
    let afterCalls = 0;
    let holdFinished = false;
    const actions: ActionMap = {
      hold: {
        label: '慢动作',
        mode: 'inline',
        async run({ signal }) {
          entered.resolve();
          await new Promise<void>(resolve => {
            if (signal?.aborted) {
              aborted.resolve();
              resolve();
              return;
            }
            signal?.addEventListener('abort', () => {
              aborted.resolve();
              resolve();
            }, { once: true });
          });
          await releaseCleanup.promise;
          holdFinished = true;
          throw new Error('cancelled');
        },
      },
      after: {
        label: '后续动作',
        mode: 'inline',
        async run() {
          afterCalls++;
          return { ok: true };
        },
      },
    };
    const header = freezeHeader({
      format: 1,
      lane: `cut-${mode}`,
      summary: 'cut script call',
      steps: [{ id: 'wait', run: 'scripts/wait.ts', budget: mode === 'timeout' ? '200ms' : '1m', actions: ['hold', 'after'] }],
    });
    const e = engine(on, { actions });
    await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});

    await e.dispatch('wait');
    await entered.promise;

    let stopPromise: Promise<unknown> | undefined;
    if (mode === 'stop') {
      stopPromise = e.call({ kind: 'user' }, '/run/stop', { wi: id });
    }
    await aborted.promise;
    await new Promise(resolve => setTimeout(resolve, 150));

    assert.equal(holdFinished, false, `${mode}: cleanup has not finished yet`);
    assert.equal(e.guard.get(id).tool, 'script', `${mode}: step must not settle while action is still cleaning up`);
    await assert.rejects(e.dispatch('wait'), /脚本 wait 还在跑/, `${mode}: next round must wait for in-flight action`);
    assert.equal(afterCalls, 0, `${mode}: late call after abort must not run`);

    releaseCleanup.resolve();
    if (stopPromise) await stopPromise;
    await until(() => !e.guard.get(id).tool);
    assert.equal(holdFinished, true, mode);
    assert.equal(afterCalls, 0, `${mode}: no call may execute after abort`);
    assert.equal(last(e).cause, mode === 'stop' ? 'stopped' : 'step.overtime', mode);
    await e.die();
  }
});
