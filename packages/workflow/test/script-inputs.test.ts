// carries: packages/workflow/src/model/header.ts, packages/workflow/src/engine/inputs.ts, packages/workflow/src/engine/script.ts, packages/workflow/src/engine/script-run.ts, packages/workflow/src/engine/start.ts, packages/workflow/src/service/copies.ts, packages/workflow/src/service/index.ts
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { LaneFiles, LaneStep } from '@polyforge/contract';
import { customWorkflowsDir, freezeHeader, workflow, type LaneSnapshot, type VersionMark } from '@polyforge/workflow/host';
import { resolveInputs } from '../src/engine/inputs.ts';
import { project as projectRun, type LedgerEntry, type Run } from '../src/model/run.ts';
import { engine, id, project, stage, type World } from './engine-world.ts';
import { until } from './stand-ins.ts';
import { laneCode, makeFactory, temp } from './write-lane.ts';

const T = { timeout: 30_000 };
const rows = (on: World, file: string): any[] =>
  existsSync(join(on.dir, file)) ? readFileSync(join(on.dir, file), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const last = (e: ReturnType<typeof engine>) => e.guard.ledger(id).at(-1)!.change as any;

async function laneHost(t: TestContext) {
  const root = await temp(t, 'inputs-lane-');
  const { lanes } = workflow({ factory: await makeFactory(t), custom: customWorkflowsDir(root) });
  const makeCopy = async (files: LaneFiles) => {
    const { id: copyId } = await lanes.openCopy({ kind: 'new', name: 'digest' });
    for (const [path, content] of Object.entries(files)) await lanes.writeCopy(copyId, { path, content });
    return copyId;
  };
  return { lanes, makeCopy };
}

test('invalid input references are refused on save with their exact line numbers', T, async t => {
  const { lanes, makeCopy } = await laneHost(t);
  const base: LaneFiles = {
    'LANE.md': [
      '---',
      'format: 1',
      'lane: digest',
      'summary: weekly digest',
      'params: {sources: "a,b"}',
      'steps:',
      '  - id: fetch',
      '    run: scripts/fetch.ts',
      '    budget: 5m',
      '    owes: [{handoff: count}]',
      '  - id: send',
      '    run: scripts/send.ts',
      '    budget: 5m',
      '    inputs:',
      '      missingParam: param:channel',
      '      missingStep: handoff:write.title',
      '      missingField: handoff:fetch.title',
      '      selfRef: handoff:send.message',
      '    owes: [{handoff: message}]',
      '---',
      '正文',
    ].join('\n'),
    'scripts/fetch.ts': "export default () => ({ status: 'done', text: 'ok', fields: { count: 1 } });\n",
    'scripts/send.ts': "export default () => ({ status: 'done', text: 'ok', fields: { message: '1' } });\n",
  };
  const copyId = await makeCopy(base);
  const view = await lanes.readCopy(copyId);
  const joined = view.errors.join('\n');
  assert.match(joined, /第 15 行.*channel/);
  assert.match(joined, /第 16 行.*write/);
  assert.match(joined, /第 17 行.*title/);
  assert.match(joined, /第 18 行.*send/);
  await assert.rejects(lanes.saveCopy(copyId), (error: Error) => laneCode('lane-invalid')(error) && /第 15 行/.test(error.message));

  const badSyntax = base['LANE.md']!.replace('missingParam: param:channel', 'missingParam: bogus:channel');
  await lanes.writeCopy(copyId, { path: 'LANE.md', content: badSyntax });
  assert.match((await lanes.readCopy(copyId)).errors.join('\n'), /第 15 行/);
  await assert.rejects(lanes.saveCopy(copyId), (error: Error) => laneCode('lane-invalid')(error) && /第 15 行/.test(error.message));

  const seqInputs = base['LANE.md']!.replace(
    '    inputs:\n      missingParam: param:channel\n      missingStep: handoff:write.title\n      missingField: handoff:fetch.title\n      selfRef: handoff:send.message',
    '    inputs: [a, b]',
  );
  await lanes.writeCopy(copyId, { path: 'LANE.md', content: seqInputs });
  assert.match((await lanes.readCopy(copyId)).errors.join('\n'), /第 14 行/);
  await assert.rejects(lanes.saveCopy(copyId), (error: Error) => laneCode('lane-invalid')(error) && /第 14 行/.test(error.message));

  const badValueShape = base['LANE.md']!.replace('missingParam: param:channel', 'missingParam: [1, 2]');
  await lanes.writeCopy(copyId, { path: 'LANE.md', content: badValueShape });
  assert.match((await lanes.readCopy(copyId)).errors.join('\n'), /第 15 行/);
});

test('a code-free pipeline passes params, handoffs and files from fetch through write to send, and stops on partial fetch failure', T, async t => {
  const { lanes, makeCopy } = await laneHost(t);
  const fetchCode = `
    import { mkdirSync, writeFileSync } from 'node:fs';
    export default async ({ inputs, record }) => {
      mkdirSync('artifacts', { recursive: true });
      const sources = inputs.sources.split(',');
      const got = await Promise.all(sources.map(src =>
        record('fetch', [process.execPath, '-e', src === 'bad.example' ? 'process.exit(1)' : 'console.log(' + JSON.stringify(src) + ')'], { unit: src })));
      const bad = sources.filter((_, i) => got[i].exit !== 0);
      if (bad.length) return { status: 'fail', text: '没拉到：' + bad.join('、'), fields: { missing: bad.join(',') } };
      writeFileSync('artifacts/sources.json', JSON.stringify(sources));
      return { status: 'done', text: '拉到 ' + sources.length + ' 个来源', fields: { count: sources.length } };
    };
  `;
  const sendCode = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { isAbsolute } from 'node:path';
    export default async ({ inputs }) => {
      if (!isAbsolute(inputs.summary)) throw new Error('summary is not absolute');
      const body = readFileSync(inputs.summary, 'utf8').trim();
      const payload = { title: inputs.title, count: inputs.count, body, note: inputs.note ?? null };
      writeFileSync('artifacts/sent.json', JSON.stringify(payload));
      return { status: 'done', text: '已发送：' + inputs.title, fields: { message: 'msg-1' } };
    };
  `;
  const laneMd = [
    '---',
    'format: 1',
    'lane: digest',
    'summary: weekly digest',
    'params: {sources: "a.example,b.example", extra: ""}',
    'done: [{handoff: message}]',
    'steps:',
    '  - id: fetch',
    '    run: scripts/fetch.ts',
    '    budget: 1m',
    '    inputs: {sources: "param:sources"}',
    '    owes: [{file: artifacts/sources.json}, {handoff: count}, {evidence: fetch}]',
    '  - id: bonus',
    '    run: session',
    '    brief: check.md',
    '    owes: [{handoff: note}]',
    '  - id: write',
    '    run: session',
    '    brief: write.md',
    '    inputs: {sourcesFile: "file:artifacts/sources.json", count: "handoff:fetch.count", extra: "param:extra?"}',
    '    owes: [{file: artifacts/summary.md}, {handoff: title}]',
    '  - id: send',
    '    run: scripts/send.ts',
    '    budget: 1m',
    '    inputs: {title: "handoff:write.title", summary: "file:artifacts/summary.md", count: "handoff:fetch.count", note: "handoff:bonus.note?"}',
    '    owes: [{handoff: message}]',
    '---',
    '正文',
  ].join('\n');
  const saved = await lanes.saveCopy(await makeCopy({
    'LANE.md': laneMd,
    'write.md': 'Write summary.',
    'check.md': 'Optional bonus.',
    'scripts/fetch.ts': fetchCode,
    'scripts/send.ts': sendCode,
  }));

  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'fetch.ts'), fetchCode);
  writeFileSync(join(scripts, 'send.ts'), sendCode);
  const makeHeader = (sources: string) => freezeHeader({ ...saved.header, params: { ...saved.header.params, sources } });

  const e = engine(on);
  await e.guard.open(id, { project, header: makeHeader('a.example,b.example') } as unknown as LaneSnapshot, {});
  await e.dispatch('fetch');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'done');
  const fetchLaunch = JSON.parse(readFileSync(join(on.dir, 'scripts', 'fetch@1.json'), 'utf8'));
  assert.deepEqual(fetchLaunch.input.inputs, { sources: 'a.example,b.example' });

  await e.dispatch('write');
  const writeStarted = e.guard.ledger(id).at(-1)!.change as any;
  assert.deepEqual(writeStarted.inputs, { sourcesFile: join(on.dir, 'artifacts/sources.json'), count: '2' });
  assert.match(on.texts.get('s1')!, new RegExp(`sourcesFile.*${join(on.dir, 'artifacts/sources.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(on.texts.get('s1')!, /count.*2/);

  writeFileSync(join(on.dir, 'artifacts/summary.md'), 'Weekly summary body\n');
  await e.handoff('write', 'done', '---\ntitle: Week 1\n---\nSummary ready.');

  await e.dispatch('send');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.status, 'done');
  assert.deepEqual(JSON.parse(readFileSync(join(on.dir, 'artifacts/sent.json'), 'utf8')), {
    title: 'Week 1', count: '2', body: 'Weekly summary body', note: null,
  });
  await e.decide('done', 'all sent');
  await e.die();

  const onFail = stage(t);
  mkdirSync(join(onFail.dir, 'lane', 'scripts'), { recursive: true });
  writeFileSync(join(onFail.dir, 'lane', 'scripts', 'fetch.ts'), readFileSync(join(scripts, 'fetch.ts')));
  writeFileSync(join(onFail.dir, 'lane', 'scripts', 'send.ts'), readFileSync(join(scripts, 'send.ts')));
  const eFail = engine(onFail);
  await eFail.guard.open(id, { project, header: makeHeader('a.example,bad.example') } as unknown as LaneSnapshot, {});
  await eFail.dispatch('fetch');
  await until(() => !eFail.guard.get(id).tool);
  assert.equal(last(eFail).cause, undefined);
  assert.equal(last(eFail).result.status, 'fail');
  assert.match(last(eFail).result.text, /bad\.example/);
  assert.deepEqual(last(eFail).result.fields, { missing: 'bad.example' });
  await assert.rejects(eFail.dispatch('write'), /缺少输入/);
  await eFail.die();
});

test('a script claiming done without its owed file, handoff field or passing evidence is marked failed immediately and on recovery', T, async t => {
  for (const [name, owes, body, expected] of [
    ['missing file', [{ file: 'artifacts/out.json' }], "export default () => ({ status: 'done', text: 'wrote it' });", /artifacts\/out\.json/],
    ['missing handoff field', [{ handoff: 'count' }], "export default () => ({ status: 'done', text: 'counted' });", /count/],
    ['missing evidence', [{ evidence: 'suite' }], "export default () => ({ status: 'done', text: 'tested' });", /evidence:suite/],
    ['failed evidence', [{ evidence: 'suite' }], `
      export default async ({ record }) => {
        await record('suite', [process.execPath, '-e', 'process.exit(1)'], { unit: 'u1' });
        return { status: 'done', text: 'pretend ok' };
      };
    `, /evidence:suite/],
    ['failed sh -c without command', [{ evidence: 'suite' }], `
      export default async ({ record }) => {
        await record('suite', ['sh', '-c'], { unit: 'u2' });
        return { status: 'done', text: 'pretend ok' };
      };
    `, /evidence:suite.*sh -c/],
  ] as const) {
    const on = stage(t);
    const scripts = join(on.dir, 'lane', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'run.ts'), body);
    const header = freezeHeader({
      lane: 'check',
      steps: [{ id: 'run', run: 'scripts/run.ts', budget: '1m', owes: [...owes] }],
    } as unknown as Parameters<typeof freezeHeader>[0]);
    const e = engine(on);
    await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
    await e.dispatch('run');
    await until(() => !e.guard.get(id).tool);
    assert.equal(last(e).result.status, 'fail', name);
    assert.equal(last(e).cause, undefined, name);
    assert.match(last(e).result.text, expected, name);
    assert.equal(rows(on, 'handoffs.jsonl')[0].status, 'fail', name);
    await e.die();
  }

  const onRecover = stage(t);
  const scripts = join(onRecover.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'run.ts'), `
    import { writeFileSync } from 'node:fs';
    export default () => {
      writeFileSync('artifacts/out.json', '{}');
      return { status: 'done', text: 'ok', fields: { ready: 'yes' } };
    };
  `);
  writeFileSync(join(scripts, 'after.ts'), `
    export default ({ inputs }) => ({ status: 'done', text: inputs.ready });
  `);
  const header = freezeHeader({
    lane: 'check',
    steps: [
      { id: 'run', run: 'scripts/run.ts', budget: '1m', owes: [{ file: 'artifacts/out.json' }, { handoff: 'ready' }] },
      { id: 'after', run: 'scripts/after.ts', budget: '1m', inputs: { ready: 'handoff:run.ready' } },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  let e = engine(onRecover);
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
  await e.dispatch('run');
  await until(() => !e.guard.get(id).tool);
  assert.equal(rows(onRecover, 'handoffs.jsonl')[0].status, 'done');
  assert.equal(rows(onRecover, 'evidence.jsonl')[0].exit, 0);
  await e.guard.close();
  await e.die();

  const ledgerFile = join(onRecover.dir, 'ledger.jsonl');
  const kept = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(line => JSON.parse(line).change.kind !== 'tool.done');
  writeFileSync(ledgerFile, `${kept.join('\n')}\n`);
  rmSync(join(onRecover.dir, 'artifacts/out.json'));

  e = engine(onRecover);
  await e.guard.recover();
  assert.equal(last(e).result.status, 'fail');
  assert.match(last(e).result.text, /artifacts\/out\.json/);
  assert.equal(rows(onRecover, 'handoffs.jsonl').length, 1);
  assert.equal(rows(onRecover, 'handoffs.jsonl')[0].status, 'fail');
  assert.equal(rows(onRecover, 'evidence.jsonl').length, 1);
  assert.equal(rows(onRecover, 'evidence.jsonl')[0].exit, 1);
  assert.equal(rows(onRecover, 'evidence.jsonl')[0].passed, false);
  assert.match(readFileSync(join(onRecover.dir, 'handoff.md'), 'utf8'), /run@1 fail/);
  await assert.rejects(e.dispatch('after'), /缺少输入.*run/);
  await e.die();
});

test('reworking a step whose new round fails blocks downstream inputs instead of reusing the earlier round, while version changes do not invalidate handoff inputs', T, async t => {
  let rev = 'v1';
  const { lanes, makeCopy } = await laneHost(t);
  const consumeCode = `
    export default ({ inputs }) => ({ status: 'done', text: inputs.title + '|' + String(inputs.opt) });
  `;
  const saved = await lanes.saveCopy(await makeCopy({
    'LANE.md': [
      '---',
      'format: 1',
      'lane: digest',
      'summary: rework inputs',
      'steps:',
      '  - id: write',
      '    run: session',
      '    brief: write.md',
      '    owes: [{handoff: title}]',
      '  - id: bonus',
      '    run: session',
      '    brief: check.md',
      '    owes: [{handoff: note}]',
      '  - id: consume',
      '    run: scripts/consume.ts',
      '    budget: 1m',
      '    inputs: {title: "handoff:write.title", opt: "handoff:bonus.note?"}',
      '---',
      '正文',
    ].join('\n'),
    'write.md': 'Write.',
    'check.md': 'Bonus.',
    'scripts/consume.ts': consumeCode,
  }));
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'consume.ts'), consumeCode);
  const header = freezeHeader(saved.header);
  const e = engine(on, { stamp: async (): Promise<VersionMark> => ({ version: `app=${rev}` }) });
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});

  await e.dispatch('write');
  await e.handoff('write', 'done', '---\ntitle: First Title\n---\nReady.');

  rev = 'v2';
  await e.dispatch('consume');
  await until(() => !e.guard.get(id).tool);
  assert.deepEqual([last(e).result.status, last(e).result.text], ['done', 'First Title|undefined']);

  await e.decide('rework', 'redo write', { target: 'write' });
  await e.dispatch('write');
  await e.call({ kind: 'step', wi: id, session: e.guard.get(id).session! }, '/step/handoff', { status: 'fail', body: 'Broken.' });

  await assert.rejects(e.dispatch('consume'), /缺少输入.*write/);
  assert.equal(e.guard.get(id).tool, undefined);

  await e.dispatch('write');
  await e.handoff('write', 'done', '---\ntitle: Second Title\n---\nFixed.');
  await e.dispatch('consume');
  await until(() => !e.guard.get(id).tool);
  assert.deepEqual([last(e).result.status, last(e).result.text], ['done', 'Second Title|undefined']);
  await e.die();
});

test('failures are distinguished between script_error cause, business fail without cause, and ask without cause', T, async t => {
  const cases: [string, string, string, string | undefined][] = [
    ['throws', "export default () => { throw new Error('boom'); };", 'fail', 'script_error'],
    ['business fail', "export default () => ({ status: 'fail', text: 'check red', fields: { bad: 'u1' } });", 'fail', undefined],
    ['ask', "export default () => ({ status: 'ask', text: 'which branch?' });", 'ask', undefined],
  ];
  for (const [name, body, status, cause] of cases) {
    const on = stage(t);
    const scripts = join(on.dir, 'lane', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'step.ts'), body);
    const header = freezeHeader({
      lane: 'three-ways',
      steps: [{ id: 'step', run: 'scripts/step.ts', budget: '1m' }],
    } as unknown as Parameters<typeof freezeHeader>[0]);
    const e = engine(on);
    await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
    await e.dispatch('step');
    await until(() => !e.guard.get(id).tool);
    assert.equal(last(e).result.status, status, name);
    assert.equal(last(e).cause, cause, name);
    await e.die();
  }
});

test('a woken session step resolves inputs on promotion and refuses promotion when a required input is missing', T, async t => {
  const on = stage(t);
  const header = freezeHeader({
    lane: 'wake-inputs',
    steps: [
      { id: 'write', run: 'session', brief: 'write.md', owes: [{ handoff: 'title' }] },
      { id: 'check', run: 'session', brief: 'check.md', inputs: { title: 'handoff:write.title' } },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  const e = engine(on);
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
  await e.dispatch('write');
  assert.equal((await e.life.wake({ wi: id, step: 'check', from: 'write' })).state, 'started');
  await e.call({ kind: 'step', wi: id, session: e.guard.get(id).session! }, '/step/handoff', { status: 'fail', body: 'Not ready.' });
  await assert.rejects(e.dispatch('check'), /缺少输入.*write/);
  await e.dispatch('write');
  await e.handoff('write', 'done', '---\ntitle: Ready Title\n---\nDone.');
  await e.dispatch('check');
  const started = e.guard.ledger(id).at(-1)!.change as any;
  assert.deepEqual(started.inputs, { title: 'Ready Title' });
  assert.match(on.texts.get('s2')!, /这一步的输入：\n- title：Ready Title/);
  await e.die();
});

test('a skipped upstream step cannot supply prior handoff inputs to downstream steps', T, async t => {
  const on = stage(t);
  const scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, 'req.ts'), `export default ({ inputs }) => ({ status: 'done', text: inputs.title });`);
  writeFileSync(join(scripts, 'opt.ts'), `export default ({ inputs }) => ({ status: 'done', text: String(inputs.title) });`);
  const header = freezeHeader({
    lane: 'skip-inputs',
    steps: [
      { id: 'write', run: 'session', brief: 'write.md', owes: [{ handoff: 'title' }] },
      { id: 'req', run: 'scripts/req.ts', budget: '1m', inputs: { title: 'handoff:write.title' } },
      { id: 'opt', run: 'scripts/opt.ts', budget: '1m', inputs: { title: 'handoff:write.title?' } },
    ],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  const e = engine(on);
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
  await e.dispatch('write');
  await e.handoff('write', 'done', '---\ntitle: Old Title\n---\nDone.');
  await e.guard.settings(id, run => ({ settings: { ...run.settings, step: { write: { skip: true } } }, result: undefined }));
  await assert.rejects(e.dispatch('req'), /缺少输入.*write/);
  await e.dispatch('opt');
  await until(() => !e.guard.get(id).tool);
  assert.equal(last(e).result.text, 'undefined');
  await e.die();
});

test('a session step records the exact inputs it received even when parameters change during preparation, and the next round uses the updated value', T, async t => {
  const on = stage(t);
  const header = freezeHeader({
    lane: 'session-params',
    params: { target: 'old' },
    steps: [{ id: 'write', run: 'session', brief: 'write.md', inputs: { target: 'param:target' } }],
  } as unknown as Parameters<typeof freezeHeader>[0]);
  const reached = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  let pausedOnce = false;
  const e = engine(on, {
    background: async () => {
      if (!pausedOnce) {
        pausedOnce = true;
        reached.resolve();
        await go.promise;
      }
      return [];
    },
  });
  await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
  const starting = e.dispatch('write');
  await reached.promise;
  await e.guard.settings(id, run => ({ settings: { ...run.settings, step: { write: { params: { target: 'new' } } } }, result: undefined }));
  go.resolve();
  await starting;
  const firstStarted = e.guard.ledger(id).at(-1)!.change as any;
  assert.deepEqual(firstStarted.inputs, { target: 'old' });
  assert.match(on.texts.get('s1')!, /这一步的输入：\n- target：old/);

  await e.handoff('write', 'done', 'First round.');
  await e.dispatch('write');
  const secondStarted = e.guard.ledger(id).at(-1)!.change as any;
  assert.deepEqual(secondStarted.inputs, { target: 'new' });
  assert.match(on.texts.get('s2')!, /这一步的输入：\n- target：new/);
  await e.die();
});

test('returning an unserializable BigInt or circular value records script_error immediately instead of hanging', { timeout: 10_000 }, async t => {
  for (const [name, body, pattern] of [
    ['bigint', "export default () => ({ status: 'done', text: 'ok', fields: { n: 1n } });", /BigInt/i],
    ['circular', "export default () => { const v: any = { status: 'done', text: 'ok' }; v.self = v; return v; };", /circular/i],
  ] as const) {
    const on = stage(t);
    const scripts = join(on.dir, 'lane', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'step.ts'), body);
    const header = freezeHeader({
      lane: 'bad-json',
      steps: [{ id: 'step', run: 'scripts/step.ts', budget: '5s' }],
    } as unknown as Parameters<typeof freezeHeader>[0]);
    const e = engine(on);
    await e.guard.open(id, { project, header } as unknown as LaneSnapshot, {});
    const startedAt = Date.now();
    await e.dispatch('step');
    await until(() => !e.guard.get(id).tool);
    assert.ok(Date.now() - startedAt < 3000, name);
    assert.equal(last(e).result.status, 'fail', name);
    assert.equal(last(e).cause, 'script_error', name);
    assert.match(last(e).result.text, pattern, name);
    await e.die();
  }
});

test('an input taken from a briefed action step reads the handoff of that step\'s session', T, async t => {
  const dir = await temp(t, 'inputs-brief-');
  const header = { lane: 'digest', steps: [
    { id: 'clarify', run: 'tool:clarify', brief: 'steps/clarify.md' },
    { id: 'send', run: 'scripts/send.ts', inputs: { title: 'handoff:clarify.title' } },
  ] };
  const changes = [
    { kind: 'run.opened', lane: { header }, settings: {} },
    { kind: 'step.started', step: 'clarify', session: 's1' },
  ];
  const actions = { clarify: { label: '澄清', brief: true, mode: 'background' as const } };
  const ledger = changes.map((change, i) => ({ seq: i + 1, at: '2027-01-01T00:00:00Z', change })) as unknown as LedgerEntry[];
  const run = ledger.reduce<Run | undefined>((prev, entry) => projectRun(id, prev, entry, actions), undefined)!;
  writeFileSync(join(dir, 'handoffs.jsonl'), `${JSON.stringify({ step: 'clarify', round: 1, session: 's1', status: 'done', header: { title: '周报' }, body: 'ok' })}\n`);
  const resolved = resolveInputs({ run, ledger, dir, actions }, header.steps[1] as LaneStep, {});
  assert.deepEqual(resolved, { title: '周报' });
});
