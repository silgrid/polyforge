// carries: packages/workflow/src/engine/script.ts, packages/workflow/src/engine/start.ts, packages/workflow/src/engine/guard.ts, packages/workflow/src/engine/done.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { freezeHeader, Slots, type LaneSnapshot, type Run, type VersionMark } from '@polyforge/workflow/host';
import { engine, id, owner, project, stage, type World } from './engine-world.ts';
import { until } from './stand-ins.ts';

const butler = { kind: 'butler' } as const;
const mark = (head: string): VersionMark => ({ version: `web=${head}`, extra: { heads: { web: { head, clean: true } } } });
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

function place(t: TestContext, body: string, { budget = '1m', ...more }: { budget?: string; interrupt?: 'never'; fields?: Record<string, { in?: string[]; pass?: string[] }> } = {}) {
  const on = stage(t), scripts = join(on.dir, 'lane', 'scripts');
  mkdirSync(join(scripts, 'lib'), { recursive: true });
  writeFileSync(join(on.root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(join(scripts, 'lib', 'words.ts'), 'export const loud = (word: string): string => word.toUpperCase();');
  writeFileSync(join(scripts, 'collect.ts'), body);
  const header = freezeHeader({ lane: 'note', params: { since: 'monday', by: 'me' }, done: [{ evidence: 'collect' }, { handoff: 'count' }],
    steps: [{ id: 'write', run: 'session', brief: 'write.md' },
      { id: 'collect', run: 'scripts/collect.ts', budget, ...more, owes: [{ handoff: 'count' }, { evidence: 'collect' }] },
      { id: 'check', run: 'session', brief: 'check.md' }, { id: 'sync', run: 'tool:sync' }] } as unknown as Parameters<typeof freezeHeader>[0]);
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
const late = (after = '') => waits(`${after}
    await new Promise(resolve => process.once('SIGTERM', resolve));
    return { status: 'done', text: 'Tidied up.', fields: { count: 1 } };`);
const done = (body = "status: 'done', text: 'Collected.', fields: { count: 3 }") => `${once}\nexport default ({ dir }) => { ran(dir); return { ${body} }; };`;

test('a script gets its inputs, and its result is handed off, kept as evidence and told to the butler once', async t => {
  const on = place(t, `import { loud } from './lib/words.ts';
    export default async ({ params, dir, workspace, last, context, run, log }) => {
      log('seen', loud('it'));
      const out = await run(process.execPath, ['-p', '6 * 7']);
      return { status: 'done', text: [params.since, params.by, process.cwd() === dir, workspace, last.step, last.text, context, out.trim()].join('|'), fields: { count: 3 } };
    };`), e = engine(on, { stamp: async () => mark('aaa') });
  await e.guard.open(id, on.lane, { step: { collect: { params: { by: 'you' } } } });
  await e.butler.start();
  await e.turn('run.opened', () => e.dispatch('write'));
  await e.handoff('write', 'done', 'Notes are in.');
  await e.turn('step.handed_off', async () => {
    assert.deepEqual(await e.dispatch('collect', { context: 'briefly' }), { step: 'collect', round: 2 });
    await assert.rejects(e.dispatch('collect', { harness: 'pi', model: 'x/y' }), /脚本 collect 还在运行/);
    await rest(e);
  });
  const told = await e.turn('tool.done', async () => {});
  assert.match(told.text, /"tool":"script","result":"done","reason":"monday\|you\|true\|/);
  const text = `monday|you|true|${on.root}|write|Notes are in.|briefly|42`;
  const row = rows(on, 'handoffs.jsonl').at(-1);
  assert.deepEqual([row.step, row.round, row.status, row.session, row.header, row.body, row.version, row.heads],
    ['collect', 2, 'done', undefined, { count: '3' }, text, 'web=aaa', { web: { head: 'aaa', clean: true } }]);
  assert.match(readFileSync(join(on.dir, 'handoff.md'), 'utf8'), /## write@1 done · s1 · [\s\S]*## collect@2 done · 脚本 · [^\n]*\n\n---\ncount: 3\n---\nmonday/);
  const [proof] = rows(on, 'evidence.jsonl');
  assert.deepEqual([proof.label, proof.step, proof.round, proof.exit, proof.session], ['collect', 'collect', 2, 0, undefined]);
  assert.match(readFileSync(join(on.dir, proof.log), 'utf8'), /seen IT/);
  assert.deepEqual(last(e), { kind: 'tool.done', tool: 'script', result: { status: 'done', exit: 0, text, fields: { count: '3' }, log: proof.log, output: 'seen IT' } });
  assert.deepEqual(await e.call(butler, '/run/check', { wi: id, step: 'collect' }), [{ owe: 'handoff:count', status: 'ok' }, { owe: 'evidence:collect', status: 'ok' }]);
  await e.decide('done', 'all there');
  await e.die();
});

for (const [name, body, status, reason, cause] of [
  ['throws', "export default () => { console.log('half way'); throw new Error('no network'); };", 'fail', /^未完成：脚本报错了（no network）\n\n日志 artifacts\/runs\/1\.log 的最后几行：\n\nhalf way/, 'script_error'],
  ['returns another status', "export default () => ({ status: 'ok', text: 'x' });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns nothing', 'export default () => {};', 'fail', /^返回的结果不能当交接/, undefined],
  ['returns no text', "export default () => ({ status: 'done', text: ' ', fields: { count: 3 } });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns a field of two lines', "export default () => ({ status: 'done', text: 'x', fields: { count: '1\\nother: 2' } });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns an object as a field', "export default () => ({ status: 'done', text: 'x', fields: { count: {} } });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns a field of another name', "export default () => ({ status: 'done', text: 'x', fields: { 'count:unit': 3 } });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns an empty field', "export default () => ({ status: 'done', text: 'x', fields: { count: null } });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns a list for its fields', "export default () => ({ status: 'done', text: 'x', fields: ['3'] });", 'fail', /^返回的结果不能当交接/, undefined],
  ['returns a word for its fields', "export default () => ({ status: 'done', text: 'x', fields: 'count' });", 'fail', /^返回的结果不能当交接/, undefined],
  ['exits by itself', 'export default () => process.exit(4);', 'fail', /^未完成：没交结果就退出了（退出码 4）/, 'no_result'],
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

test('what a script says is not read for fields, and the next script gets it as it was', async t => {
  const said = '---\ncount: 3\n---\nmerge it';
  const on = place(t, `export default ({ last }) => ({ status: 'done', text: last?.text ?? ${JSON.stringify(said)}, fields: last ? { count: 1 } : { other: 'x' } });`), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual(rows(on, 'handoffs.jsonl')[0].header, { other: 'x' });
  assert.equal(rows(on, 'handoffs.jsonl')[0].status, 'fail');
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /没写 count/);
  await assert.rejects(e.decide('done', 'try'), /最后一次交接是 fail/);
  writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'),
    `export default () => ({ status: 'done', text: ${JSON.stringify(said)}, fields: { count: 1, other: 'x' } });`);
  await e.dispatch('collect');
  await rest(e);
  writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'),
    `export default ({ last }) => ({ status: 'done', text: last.text, fields: { count: 2 } });`);
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual([last(e).result.text, rows(on, 'handoffs.jsonl').at(-1).body], [said, said]);
  assert.match(readFileSync(join(on.dir, 'handoff.md'), 'utf8'), /---\ncount: 1\nother: x\n---\n---\ncount: 3\n---\nmerge it/);
  await e.die();
});

test('a field value outside the declared choices fails a script handoff', async t => {
  const on = place(t, done("status: 'done', text: 'Read it.', fields: { verdict: 'reject', count: 1 }"), { fields: { verdict: { in: ['merge', 'redo'], pass: ['merge'] } } }), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /Invalid verdict/);
  await assert.rejects(e.decide('done', 'try'), /缺/);
  await e.die();
});

for (const [how, cause] of [['is stopped', 'stopped'], ['runs past its budget', 'step.overtime']] as const) {
  test(`a script that ${how} has failed, whatever it returns while it tidies up`, async t => {
    const on = place(t, late(), { budget: cause === 'stopped' ? '1m' : '1s' }), e = engine(on);
    await e.guard.open(id, on.lane, {});
    await e.dispatch('collect');
    await pids(on);
    if (cause === 'stopped') await e.life.stop({ wi: id });
    await rest(e);
    assert.deepEqual([last(e).cause, last(e).result.status, rows(on, 'handoffs.jsonl')[0].status, rows(on, 'evidence.jsonl')[0].exit], [cause, 'fail', 'fail', 1]);
    await assert.rejects(e.decide('done', 'try'), /缺/);
    await e.die();
  });
}

test('a script the host interrupts on its way down has no result, whatever it returns while it tidies up', async t => {
  const on = place(t, late());
  let e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await pids(on);
  await e.guard.close();
  await e.die();
  e = engine(on);
  await e.guard.recover();
  assert.deepEqual(last(e), { kind: 'tool.done', tool: 'script', cause: 'station_restart' });
  assert.deepEqual(rows(on, 'handoffs.jsonl'), []);
  await e.die();
});

for (const cleaned of ['artifacts', 'artifacts/runs']) test(`a script that clears ${cleaned} still ends its step, also after a restart`, async t => {
  const on = place(t, `import { mkdirSync, rmSync } from 'node:fs';
    import { join } from 'node:path';
    export default ({ dir }) => {
      rmSync(join(dir, '${cleaned}'), { recursive: true });
      mkdirSync(join(dir, '${cleaned}'));
      return { status: 'done', text: 'Collected.', fields: { count: 3 } };
    };`);
  let e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual([last(e).kind, last(e).result.status], ['tool.done', 'done']);
  await e.die();
  e = engine(on);
  await e.guard.recover();
  assert.equal(e.guard.get(id).tool, undefined);
  await e.die();
});

test('a script that cannot be prepared is refused and the run stays free', async t => {
  const on = place(t, done()), e = engine(on);
  await e.guard.open(id, on.lane, {});
  writeFileSync(join(on.dir, 'scripts'), 'in the way');
  await assert.rejects(e.dispatch('collect'), /EEXIST|ENOTDIR/);
  assert.deepEqual([e.guard.get(id).tool, last(e).kind], [undefined, 'run.opened']);
  rmSync(join(on.dir, 'scripts'));
  await e.dispatch('collect');
  assert.equal((await rest(e) as Run).round, 1);
  await e.die();
});

test('a script that cannot be started once it is on record ends as failed with the reason', async t => {
  const on = place(t, done()), e = engine(on, { program: async () => ({ workspace: on.root, env: { BAD: 'a\0b' } }) });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual([last(e).cause, rows(on, 'handoffs.jsonl')[0].status], ['no_result', 'fail']);
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /^未完成：没交结果就退出了（[^）]*null bytes/);
  await e.die();
});

test('a script is not started once the host was paused or its request was taken back', async t => {
  const on = place(t, done(), { interrupt: 'never' }), jobs = new Slots({ job: 1, task: 1, heavy: 1 });
  const at = { reached: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() };
  const e = engine(on, { jobs, program: async () => { at.reached.resolve(); await at.go.promise; return { workspace: on.root, env: {} }; } });
  await e.guard.open(id, on.lane, {});
  let starting = e.dispatch('collect');
  await at.reached.promise;
  jobs.pause();
  at.go.resolve();
  await assert.rejects(starting, /Host is paused/);
  jobs.resume();
  Object.assign(at, { reached: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() });
  const gone = new AbortController();
  starting = e.call(butler, '/agent/start', { wi: id, role: 'step', step: 'collect' }, gone.signal);
  await at.reached.promise;
  gone.abort(new Error('went away'));
  at.go.resolve();
  await assert.rejects(starting, /went away/);
  assert.deepEqual([e.guard.get(id).tool, existsSync(join(on.dir, 'artifacts', 'ran'))], [undefined, false]);
  await e.die();
});

for (const how of ['paused', 'taken back'] as const) {
  test(`a script is not started once it was ${how} while the dispatch before it was cleared`, async t => {
    const on = place(t, done(), { interrupt: 'never' }), gone = new AbortController();
    let e = engine(on);
    await e.guard.open(id, on.lane, {});
    await e.dispatch('write');
    await e.guard.close();
    await e.die();
    const jobs = new Slots({ job: 1, task: 1, heavy: 1 });
    let back = false;
    e = engine(on, { jobs, async expire() { if (back) how === 'paused' ? jobs.pause() : gone.abort(new Error('went away')); } });
    await e.guard.recover();
    back = true;
    await assert.rejects(e.call(butler, '/agent/start', { wi: id, role: 'step', step: 'collect' }, gone.signal), how === 'paused' ? /Host is paused/ : /went away/);
    assert.deepEqual([e.guard.get(id).tool, last(e).kind, existsSync(join(on.dir, 'artifacts', 'ran'))], [undefined, 'step.ended', false]);
    await e.die();
  });
}

test('the budget counts from the record of the start, not from when the program began', async t => {
  const on = place(t, done(), { budget: '250ms' });
  const e = engine(on, { follow: { async committed({ run: { tool } }) {
    if (tool) await new Promise(resolve => setTimeout(resolve, 400));
  } } });
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual([last(e).cause, existsSync(join(on.dir, 'artifacts', 'ran'))], ['step.overtime', false]);
  await e.die();
});

test('of a long log only the end is kept, and the evidence is of all of it', async t => {
  const on = place(t, "export default ({ log }) => { log('x'.repeat(1 << 20)); log('the end'); throw new Error('no'); };"), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  const { output, log } = last(e).result, whole = readFileSync(join(on.dir, log));
  assert.ok(output.length <= 8192 && output.length > 1000, String(output.length));
  assert.ok(whole.length > 1 << 20);
  assert.equal(rows(on, 'evidence.jsonl')[0].sha256, createHash('sha256').update(whole).digest('hex'));
  await e.die();
});

test('a script past its budget is stopped with what it started, and a step that is awake stays', async t => {
  const on = place(t, waits(), { budget: '1s' }), e = engine(on);
  await e.guard.open(id, on.lane, {});
  await e.life.wake({ wi: id, step: 'check', from: 'write' });
  await e.dispatch('collect');
  const all = await pids(on);
  await rest(e);
  await gone(all);
  assert.equal(last(e).cause, 'step.overtime');
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /^未完成：超过了时长上限/);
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
  assert.match(rows(on, 'handoffs.jsonl')[0].body, /^未完成：已停止/);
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
  await assert.rejects(e.dispatch('check', { harness: 'pi', model: 'x/y' }), /脚本 collect 还在运行/);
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
    const woken = e.life.wake({ wi: id, step: 'check', from: 'write' });
    await e.life.stop({ wi: id });
    await assert.rejects(waiting, /已经不是这一轮了/);
    assert.deepEqual(await woken, { state: 'queued', step: 'check' });
    assert.deepEqual(jobs.waitingJobs('here'), []);
    jobs.release('job', 'another');
    assert.equal(jobs.snapshot().job, 0);
  }
  await jobs.acquire('job', 'another');
  const waiting = e.dispatch('collect');
  const awake = e.life.wake({ wi: id, step: 'check', from: 'write' });
  await e.decide('rework', 'first the notes', { target: 'write' });
  await assert.rejects(waiting, /已经不是这一轮了/);
  assert.deepEqual(jobs.waitingJobs('here'), [id]);
  jobs.release('job', 'another');
  assert.equal((await awake).state, 'started');

  await e.life.stop({ wi: id });
  e.life.release(id);
  await jobs.acquire('job', 'another');
  const [script, session] = [e.dispatch('collect'), e.dispatch('write')];
  await e.guard.apply(id, { kind: 'tool.started', tool: 'sync', step: 'sync' });
  await assert.rejects(script, /已经不是这一轮了/);
  await e.guard.apply(id, { kind: 'tool.done', tool: 'sync' });
  jobs.release('job', 'another');
  assert.equal((await session as { round: number }).round, 3);
  await e.life.stop({ wi: id });

  const held = Promise.withResolvers<void>();
  const queue = e.life.withSteps(id, () => held.promise), queued = e.dispatch('write');
  await e.life.stop({ wi: id });
  held.resolve();
  await queue;
  await assert.rejects(queued, /已经不是这一轮了/);
  assert.equal(existsSync(join(on.dir, 'artifacts', 'ran')), false);
  assert.equal(on.calls.filter(call => call.startsWith('start ')).length, 2);

  await e.dispatch('write');
  assert.equal((await e.dispatch('write', { context: 'Shorter.' }) as { session: string }).session, 's3');
  assert.equal(on.texts.get('s3'), '启动智能体附言：Shorter.');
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

test('what a script brought counts the same once the run is over or another step had its turn', async t => {
  const on = place(t, done());
  let e = engine(on);
  const owed = async () => (await e.call(butler, '/run/check', { wi: id, step: 'collect' }) as { status: string }[]).map(({ status }) => status);
  await e.guard.open(id, on.lane, {});
  await e.dispatch('collect');
  await rest(e);
  assert.deepEqual(await owed(), ['ok', 'ok']);
  await e.decide('rework', 'again', { target: 'collect' });
  writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'), waits());
  await e.dispatch('collect');
  await until(() => existsSync(join(on.dir, 'artifacts', 'pids')));
  await e.guard.close();
  await e.die();
  e = engine(on);
  await e.guard.recover();
  await e.dispatch('write');
  assert.deepEqual(await owed(), ['missing', 'missing']);
  await e.handoff('write', 'done', 'Notes are in.');
  writeFileSync(join(on.dir, 'lane', 'scripts', 'collect.ts'), done());
  await e.dispatch('collect');
  await rest(e);
  await e.decide('done', 'all there');
  assert.deepEqual(await owed(), ['ok', 'ok']);
  await e.die();
});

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
    let e = engine(on, { stamp: async () => mark('aaa') });
    await e.guard.open(id, on.lane, {});
    await e.dispatch('collect');
    await rest(e);
    const [whole, before] = [readFileSync(join(on.dir, 'handoff.md'), 'utf8'), last(e)];
    await down(e, on);
    lose(on);
    e = engine(on, { stamp: async () => mark('bbb') });
    await e.guard.recover();
    assert.deepEqual(last(e), before);
    for (const file of ['handoffs.jsonl', 'evidence.jsonl']) {
      assert.deepEqual(rows(on, file).map(row => [row.version, row.heads]), [['web=aaa', { web: { head: 'aaa', clean: true } }]]);
    }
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
  const result = join(on.dir, 'scripts', 'collect@1.result.json');
  renameSync(result, `${result}.tmp`);
  for (const file of ['handoffs.jsonl', 'evidence.jsonl', 'handoff.md']) rmSync(join(on.dir, file));
  e = engine(on);
  await e.guard.recover();
  assert.deepEqual(last(e), { kind: 'tool.done', tool: 'script', cause: 'station_restart' });
  assert.deepEqual([rows(on, 'handoffs.jsonl'), rows(on, 'evidence.jsonl')], [[], []]);
  await e.die();
});
