// carries: packages/workflow/src/engine/script.ts, packages/workflow/src/engine/start.ts, packages/workflow/src/engine/guard.ts, packages/workflow/src/engine/done.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { freezeHeader, Slots, type Heads, type LaneSnapshot, type Run } from '@polyforge/workflow/host';
import { engine, id, owner, project, stage, type World } from './engine-world.ts';
import { until } from './stand-ins.ts';

const butler = { kind: 'butler' } as const;
const heads = (head: string): Heads => ({ web: { head, clean: true } });
const once = `import { appendFileSync } from 'node:fs'; import { join } from 'node:path';
  const ran = dir => appendFileSync(join(dir, 'artifacts', 'ran'), 'x');`;
const waits = (after = '') => `${once}
  import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
  export default async ({ dir }) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    writeFileSync(join(dir, 'artifacts', 'pids'), process.pid + ' ' + child.pid);
    ran(dir);
    ${after}
    await new Promise(() => setInterval(() => {}, 1000));
  };`;

function place(t: TestContext, body: string, { budget = '1m' }: { budget?: string } = {}) {
  const on = stage(t), scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(join(scripts, 'lib'), { recursive: true });
  writeFileSync(join(on.root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(join(scripts, 'lib', 'words.ts'), 'export const loud = (word: string): string => word.toUpperCase();');
  writeFileSync(join(scripts, 'collect.ts'), body);
  const header = freezeHeader({ lane: 'note', params: { since: 'monday', by: 'me' }, done: [{ evidence: 'collect' }, { handoff: 'count' }],
    steps: [{ id: 'write', run: 'session', brief: 'write.md' },
      { id: 'collect', run: 'scripts/collect.ts', budget, owes: [{ handoff: 'count' }, { evidence: 'collect' }] },
      { id: 'check', run: 'session', brief: 'check.md' }] } as unknown as Parameters<typeof freezeHeader>[0]);
  return Object.assign(on, { lane: { project, repos: [], header } as unknown as LaneSnapshot });
}
type Engine = ReturnType<typeof engine>;
const rows = (on: World, file: string): any[] => existsSync(join(on.dir, file)) ? readFileSync(join(on.dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const rest = (e: Engine) => until(() => !e.guard.get(id).tool && e.guard.get(id));
const last = (e: Engine) => e.guard.ledger(id).at(-1)!.change as any;
const ran = (on: World) => readFileSync(join(on.dir, 'artifacts', 'ran'), 'utf8');
const pids = (on: World) => until(() => existsSync(join(on.dir, 'artifacts', 'ran')) && readFileSync(join(on.dir, 'artifacts', 'pids'), 'utf8').split(' ').map(Number));
const alive = (pid: number) => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().replace(/^Z.*/, '');
const gone = (all: number[]) => until(() => !all.some(alive));
const done = (body = "status: 'done', text: 'Collected.', fields: { count: 3 }") => `${once}\nexport default ({ dir }) => { ran(dir); return { ${body} }; };`;

test('a script gets its inputs, and its result is handed off, kept as evidence and told to the butler once', async t => {
  const on = place(t, `import { loud } from './lib/words.ts';
    export default async ({ params, dir, workspace, last, context, run, log }) => {
      log('seen', loud('it'));
      const out = await run(process.execPath, ['-p', '6 * 7']);
      return { status: 'done', text: [params.since, params.by, process.cwd() === dir, workspace, last.step, last.text, context, out.trim()].join('|'), fields: { count: 3 } };
    };`), e = engine(on, { heads: async () => heads('aaa') });
  await e.guard.open(id, on.lane, { step: { collect: { params: { by: 'you' } } } });
  await e.butler.start();
  await e.turn('run.opened', () => e.dispatch('write'));
  await e.handoff('write', 'done', 'Notes are in.');
  await e.turn('step.handed_off', async () => {
    assert.deepEqual(await e.dispatch('collect', { context: 'briefly' }), { step: 'collect', round: 2 });
    await assert.rejects(e.dispatch('collect', { harness: 'pi', model: 'x/y' }), /脚本 collect 还在跑/);
    await rest(e);
  });
  const told = await e.turn('tool.done', async () => {});
  assert.match(told.text, /"tool":"script","result":"done","reason":"monday\|you\|true\|/);
  const text = `monday|you|true|${on.root}|write|Notes are in.|briefly|42`;
  const row = rows(on, 'handoffs.jsonl').at(-1);
  assert.deepEqual([row.step, row.round, row.status, row.session, row.header, row.body, row.heads], ['collect', 2, 'done', undefined, { count: '3' }, text, heads('aaa')]);
  assert.match(readFileSync(join(on.dir, 'handoff.md'), 'utf8'), /## write@1 done · s1 · [\s\S]*## collect@2 done · 脚本 · /);
  const [proof] = rows(on, 'evidence.jsonl');
  assert.deepEqual([proof.label, proof.step, proof.round, proof.exit, proof.session], ['collect', 'collect', 2, 0, undefined]);
  assert.match(readFileSync(join(on.dir, proof.log), 'utf8'), /seen IT/);
  assert.deepEqual(last(e), { kind: 'tool.done', tool: 'script', result: { status: 'done', exit: 0, text, fields: { count: '3' }, log: proof.log, output: 'seen IT' } });
  assert.deepEqual(await e.call(butler, '/run/check', { wi: id, step: 'collect' }), [{ owe: 'handoff:count', status: 'ok' }, { owe: 'evidence:collect', status: 'ok' }]);
  await e.decide('done', 'all there');
  await e.die();
});

for (const [name, body, status, reason, cause] of [
  ['throws', "export default () => { console.log('half way'); throw new Error('no network'); };", 'fail', /^no network\n\n日志 artifacts\/runs\/1\.log 的最后几行：\n\nhalf way/, undefined],
  ['returns something else', "export default () => ({ status: 'ok' });", 'fail', /^返回的 status 要写/, undefined],
  ['exits by itself', 'export default () => process.exit(4);', 'fail', /^没跑完：没交结果就退出了（退出码 4）/, 'no_result'],
  ['asks', "export default () => ({ status: 'ask', text: 'Which one?' });", 'ask', /^Which one\?$/, undefined],
] as const) {
  test(`a script that ${name} is handed off as ${status}`, async t => {
    const on = place(t, body), e = engine(on);
    await e.guard.open(id, on.lane, {});
    await e.dispatch('collect');
    await rest(e);
    const [row] = rows(on, 'handoffs.jsonl');
    assert.equal(row.status, status);
    assert.match(row.body, reason);
    assert.equal(last(e).cause, cause);
    assert.equal(rows(on, 'evidence.jsonl')[0].exit, 1);
    await assert.rejects(e.decide('done', 'try'), /缺/);
    await e.die();
  });
}

test('a script past its budget is stopped with what it started, and a step that is awake stays', async t => {
  const on = place(t, waits(), { budget: '1s' }), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.life.wake({ wi: id, step: 'check', from: 'write' });
  await e.dispatch('collect');
  const all = await pids(on);
  await rest(e);
  await gone(all);
  assert.equal(last(e).cause, 'step.overtime');
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /^没跑完：超过了时长上限/);
  assert.equal(e.guard.members(id).woken.check!.live, true);
  assert.ok(!on.calls.includes('stop s1'));
  await e.die();
});

test('stopping the run stops the script with what it started, and the steps that are awake', async t => {
  const on = place(t, waits()), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.life.wake({ wi: id, step: 'check', from: 'write' });
  await e.dispatch('collect');
  const all = await pids(on);
  await e.call(owner, '/run/stop', { wi: id });
  await gone(all);
  assert.deepEqual([last(e).cause, e.guard.get(id).awaiting], ['stopped', 'butler']);
  assert.equal(rows(on, 'handoffs.jsonl')[0].status, 'fail');
  assert.equal(e.guard.members(id).woken.check!.live, false);
  await e.die();
});

test('while a script runs a letter wakes a step, a failure to wake is told, and another step is refused', async t => {
  const on = place(t, waits()), failed: string[] = [];
  const e = engine(on, { memberFailed: ({ step, reason }) => { failed.push(`${step}: ${reason}`); }, prepare: (_, __, run) => {
    if (run.settings.broken) throw new Error('no access');
    return {};
  } });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await pids(on);
  assert.deepEqual(await e.life.wake({ wi: id, step: 'check', from: 'write' }), { state: 'started', session: 's1', step: 'check' });
  await assert.rejects(e.dispatch('check', { harness: 'pi', model: 'x/y' }), /脚本 collect 还在跑/);
  assert.equal(e.guard.members(id).woken.check!.live, true);
  assert.ok(!on.calls.includes('stop s1'));
  await e.guard.apply(id, { kind: 'run.settings', settings: { broken: true } } as never);
  await assert.rejects(e.life.wake({ wi: id, step: 'write', from: 'check' }), /no access/);
  assert.deepEqual(failed, ['write: no access']);
  await e.life.stop({ wi: id });
  await e.die();
});

test('a step that waited is not started once the run was stopped or moved on', async t => {
  const on = place(t, done()), jobs = new Slots({ job: 1, task: 1, heavy: 1 }), e = engine(on, { jobs });
  await e.guard.open(id, on.lane, {});
  for (const step of ['collect', 'write']) {
    await jobs.acquire('job', 'another');
    const waiting = e.dispatch(step);
    await e.life.stop({ wi: id });
    jobs.release('job', 'another');
    await assert.rejects(waiting, /已经不是这一轮了/);
    e.life.release(id);
  }
  await jobs.acquire('job', 'another');
  const waiting = e.dispatch('collect');
  await e.decide('rework', 'first the notes', { target: 'write' });
  jobs.release('job', 'another');
  await assert.rejects(waiting, /已经不是这一轮了/);

  const held = Promise.withResolvers<void>();
  const queue = e.life.withSteps(id, () => held.promise), queued = e.dispatch('write');
  await e.life.stop({ wi: id });
  held.resolve();
  await queue;
  await assert.rejects(queued, /已经不是这一轮了/);
  assert.equal(existsSync(join(on.dir, 'artifacts', 'ran')), false);
  assert.ok(!on.calls.some(call => call.startsWith('start ')));

  await e.dispatch('write');
  assert.equal((await e.dispatch('write', { context: 'Shorter.' }) as { session: string }).session, 's1');
  assert.equal(on.texts.get('s1'), '执行者附言：Shorter.');
  await e.die();
});

test('the end of an earlier round writes nothing into the next', async t => {
  const on = place(t, done()), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  const first = await rest(e);
  writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'), waits());
  await e.dispatch('collect');
  await e.guard.endTool(id, { ...first, tool: 'script' } as Run, () => assert.fail('an old round was settled'));
  assert.equal(e.guard.get(id).tool, 'script');
  assert.equal(rows(on, 'handoffs.jsonl').length, 1);
  await e.life.stop({ wi: id });
  await e.die();
});

for (const how of ['overtime', 'restart'] as const) {
  test(`what an earlier round of a script brought does not count after a later one ended by ${how}`, async t => {
    const on = place(t, done(), { budget: '1500ms' });
    let e = engine(on);
    await e.guard.open(id, on.lane, {});
    await e.dispatch('collect');
    await rest(e);
    await e.decide('rework', 'again', { target: 'collect' });
    writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'), waits());
    await e.dispatch('collect');
    if (how === 'restart') {
      await until(() => existsSync(join(on.dir, 'artifacts', 'pids')));
      await e.guard.close();
      await e.die();
      e = engine(on);
      await e.guard.recover();
      assert.equal(last(e).cause, 'station_restart');
      assert.equal(rows(on, 'handoffs.jsonl').length, 1);
    } else await rest(e);
    const checked = await e.call(butler, '/run/check', { wi: id, step: 'collect' }) as { status: string }[];
    assert.equal(checked[0]!.status, 'missing');
    await assert.rejects(e.decide('done', 'try'), /缺 2 项/);
    await e.die();
  });
}

const cut = (on: World, file: string, keep: (row: any) => boolean) =>
  writeFileSync(join(on.dir, file), rows(on, file).filter(keep).map(row => `${JSON.stringify(row)}\n`).join(''));
const losses: [string, (on: World) => void][] = [
  ['the ledger', () => {}],
  ['handoff.md', on => rmSync(join(on.dir, 'handoff.md'))],
  ['the handoff', on => { rmSync(join(on.dir, 'handoff.md')); cut(on, 'handoffs.jsonl', () => false); }],
  ['the evidence', on => { rmSync(join(on.dir, 'handoff.md')); cut(on, 'handoffs.jsonl', () => false); cut(on, 'evidence.jsonl', () => false); }],
];
const down = async (e: Engine, on: World) => {
  await e.guard.close();
  await e.die();
  cut(on, 'ledger.jsonl', ({ change }) => change.kind !== 'tool.done');
};

for (const [name, lose] of losses) {
  test(`a host that went down before ${name} was written adds what is missing and does not run the script again`, async t => {
    const on = place(t, done());
    let e = engine(on, { heads: async () => heads('aaa') });
    await e.guard.open(id, on.lane, {});
    await e.dispatch('collect');
    await rest(e);
    const [whole, before] = [readFileSync(join(on.dir, 'handoff.md'), 'utf8'), last(e)];
    await down(e, on);
    lose(on);
    e = engine(on, { heads: async () => heads('bbb') });
    await e.guard.recover();
    assert.deepEqual(last(e), before);
    for (const file of ['handoffs.jsonl', 'evidence.jsonl']) assert.deepEqual(rows(on, file).map(row => row.heads), [heads('aaa')]);
    const stampless = (text: string) => text.replace(/· [^·\n]*Z/, '');
    assert.equal(stampless(readFileSync(join(on.dir, 'handoff.md'), 'utf8')), stampless(whole));
    assert.equal(ran(on), 'x');
    await e.die();
  });
}

test('a host that went down with the result half written counts the script as interrupted', async t => {
  const on = place(t, done());
  let e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  await down(e, on);
  const result = join(on.dir, 'artifacts', 'scripts', 'collect@1.result.json');
  renameSync(result, `${result}.tmp`);
  for (const file of ['handoffs.jsonl', 'evidence.jsonl', 'handoff.md']) rmSync(join(on.dir, file));
  e = engine(on);
  await e.guard.recover();
  assert.deepEqual(last(e), { kind: 'tool.done', tool: 'script', cause: 'station_restart' });
  assert.deepEqual([rows(on, 'handoffs.jsonl'), rows(on, 'evidence.jsonl')], [[], []]);
  await e.die();
});
