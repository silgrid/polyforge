// carries: packages/workflow/src/engine/*, packages/workflow/src/model/run.ts
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Slots, workflow, workflowRuns, type RunInput, type RunLetter, type WorkflowRunsOptions } from '@polyforge/workflow/host';
import { frozenWorkflowFacts } from '../src/model/run.ts';
import { fakeHost, kept, until } from './stand-ins.ts';

const user = { kind: 'user' } as const, butler = (wi: string) => ({ kind: 'butler', wi }) as const;
const note = `---
lane: note
format: 1
summary: 边写边审，写成一页说明
max_rework: 1
params: {topic: ""}
done: [{file: artifacts/note.md}, {handoff: verdict}, {evidence: words}]
steps:
  - {id: write, run: session, brief: steps/write.md, budget: 30m, owes: [{file: artifacts/note.md}, {evidence: words}]}
  - {id: check, run: session, brief: steps/check.md, back: [write], budget: 20m, owes: [{handoff: verdict}]}
---
写好一页，审过才算完。
`;
type Hang = 'result' | 'deliver' | 'start';

function stage(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'runs-'));
  t.after(() => { for (const die of on.alive) die(); rmSync(root, { recursive: true, force: true }); });
  const custom = join(root, 'custom'), factory = join(root, 'factory');
  const on = { root: join(root, 'runs'), work: join(root, 'work'), custom, factory, letters: new Map<string, RunLetter>(), sent: [] as string[],
    told: [] as string[], alive: [] as (() => void)[], hang: undefined as Hang | undefined, hung: undefined as Hang | undefined, jobs: 4, ...kept(),
    lane(name: string, text: string, files: Record<string, string> = { 'steps/write.md': '写。\n', 'steps/check.md': '审。\n' }) {
      for (const [file, body] of Object.entries({ 'LANE.md': text, ...files })) {
        mkdirSync(join(custom, name, file, '..'), { recursive: true });
        writeFileSync(join(custom, name, file), body);
      }
    } };
  mkdirSync(on.work, { recursive: true });
  mkdirSync(factory);
  on.lane('note', note);
  return on;
}

function engine(on: ReturnType<typeof stage>) {
  const host = fakeHost(on), { bus, turns } = host;
  const hangs = <T>(at: Hang, run: () => T) => {
    if (on.hang !== at) return run();
    on.hung = at;
    return new Promise<never>(() => {});
  };
  const { start: startStep, deliver, ...steps } = host.steps, { start: startButler, resume: resumeButler, stop: stopButler, ...butlers } = host.butlers;
  const sessions = { ...steps, ...butlers,
    start: (p: never, input: { profile: { kind: string } }) => input.profile.kind === 'step' ? hangs('start', () => startStep(p, input as never)) : startButler(p, input as never),
    resume: (p: never, input: { profile: { kind: string } }) => input.profile.kind === 'step' ? steps.resume(p, input as never) : resumeButler(p, input as never),
    stop(p: never, input: { id: string }) { return input.id.startsWith('b') ? stopButler(p, input) : steps.stop(p, input); },
    deliver: (p: never, input: never) => hangs('deliver', () => deliver(p, input)),
  } as unknown as WorkflowRunsOptions['sessions'];
  const { lanes } = workflow(on);
  const it = workflowRuns({ root: on.root, bus, slots: new Slots({ job: on.jobs, task: 1, heavy: 1 }), stepTimeoutMs: () => 3_600_000, sessionMessages: session => [session],
    sessions, lanes, home: workspace => join(workspace, 'capsules'), dispatch: () => ({ env: {}, revoke() {} }),
    mailbox: { async resume() {}, async migrate() {}, async migrateSession() {} },
    tell(letter) {
      if (on.hang === 'result') return void hangs('result', () => {});
      if (host.dead) return;
      on.letters.set(letter.id, letter);
      on.sent.push(letter.id);
    },
    steps: { candidate: () => ({ harness: 'pi' }), prepare: () => ({}), opening: () => '', background: async () => [], cleanup() {}, program: async () => ({ workspace: on.work, env: {} }) },
    executor: { select: async () => ({ harness: 'pi', requested: undefined }), handbook: async () => '执行者手册。', addressBook: () => '通讯录。', threshold: () => Infinity,
      pass: () => ({ env: {}, bind() {}, revoke() {} }) },
    projects: { freeze: () => ({}), agent: () => undefined },
    elsewhere: { evidence: ['plan-light'], refusal: (name, unmet) => `${name} ${JSON.stringify(unmet)}` },
    admission() {}, async reap(wi) { on.told.push(`reap ${wi}`); }, log(line) { if (!host.dead) on.told.push(line); },
  });
  const worker = (wi: string, step: string) => {
    const now = it.guard.get(wi);
    return { kind: 'step', wi, session: now.step === step && now.session ? now.session : it.guard.members(wi).woken[step]?.session } as const;
  };
  const by = {
    dispatch: (wi: string, step: string, more: object = {}) => it.call(butler(wi), '/agent/start', { wi, role: 'step', step, ...more }),
    decide: (wi: string, action: 'next' | 'rework' | 'done' | 'park' | 'fail', why: string, more: object = {}) =>
      it.call(butler(wi), '/run/decide', { wi, action, why, expect: it.guard.get(wi), ...more }),
    handoff: (wi: string, step: string, status: 'done' | 'ask', body: string) => it.call(worker(wi, step), '/step/handoff', { status, body }),
    async words(wi: string, exit: number) {
      const { id } = await it.call(worker(wi, 'write'), '/step/run', { phase: 'begin', argv: ['wc'], label: 'words' }) as { id: string };
      await it.call(worker(wi, 'write'), '/step/run', { phase: 'end', id, exit });
    },
    async turn(kind: string, act: () => Promise<unknown>) {
      const turn = await until(() => turns.shift());
      assert.match(turn.text, new RegExp(`"kind":"${kind}"`));
      await act();
      turn.end();
      return turn;
    },
  };
  const die = () => { host.die(); for (const row of it.rows.values()) row.driver.stop(); };
  on.alive.push(die);
  return { it, ...by, turns, die, async quiet() { await new Promise(resolve => setTimeout(resolve, 1_300)); assert.equal(turns.length, 0); } };
}
type Engine = ReturnType<typeof engine>;
async function up(on: ReturnType<typeof stage>, last?: Engine): Promise<Engine> {
  last?.die();
  on.hang = on.hung = undefined;
  on.calls.length = 0;
  const next = engine(on);
  await next.it.recover();
  next.it.serve();
  return next;
}
const begin = (e: Engine, on: ReturnType<typeof stage>, more: Partial<RunInput> = {}) =>
  e.it.start({ name: 'note', workspace: on.work, opener: 'opener', ...more });
const verdict = (word: string) => `---\nverdict: ${word}\n---\n看过了。`;
const page = (on: ReturnType<typeof stage>, wi: string) => writeFileSync(join(on.work, 'capsules', wi, 'artifacts', 'note.md'), '一页。\n');

test('a run without a ticket ends only when all its workflow asks for is there, and tells who opened it once', async t => {
  const on = stage(t), e = await up(on);
  const { id, dir, state } = await begin(e, on, { text: '写给新人看', params: { topic: '发版' } });
  assert.deepEqual([id, dir, state], ['run_1', join(on.work, 'capsules', 'run_1'), 'running']);
  const first = await e.turn('run.opened', () => e.dispatch(id, 'write'));
  for (const said of ['执行者手册。', '写给新人看', '- topic：发版', '写好一页，审过才算完。', '通讯录。']) assert.ok(first.text.includes(said), said);
  assert.match(await until(() => on.texts.get(e.it.guard.get(id).session!)), /开它的人交代：\n写给新人看/);
  await assert.rejects(e.it.call(butler(id), '/run/stop', { wi: 'run_2' }), /not the run it decides/);
  await e.words(id, 1);
  await e.handoff(id, 'write', 'done', '写了。');
  await e.turn('step.handed_off', () => e.dispatch(id, 'check', { resume: true }));
  await e.handoff(id, 'check', 'done', verdict('merge'));
  await e.turn('step.handed_off', async () => {
    await assert.rejects(e.decide(id, 'done', '试试'), /缺 2 项[\s\S]*artifacts\/note\.md[\s\S]*wc 没通过/);
    await e.decide(id, 'rework', '补齐', { target: 'write' });
    await e.dispatch(id, 'write', { resume: true });
  });
  await e.words(id, 0);
  page(on, id);
  await e.handoff(id, 'write', 'done', '补了。');
  await e.turn('step.handed_off', () => e.decide(id, 'done', '齐了'));
  const letter = await until(() => on.letters.get(`result:${id}`));
  assert.equal(letter.to, 'opener');
  assert.match(letter.text, /^note（run_1）做完了：齐了\n\n目录：[\s\S]*补了。$/);
  assert.equal(e.it.find(id).state, 'done');
  await assert.rejects(e.it.goOn(id), /不能接着跑/);
  await assert.rejects(e.it.stop(id), /已经结束/);
  await until(() => !e.it.rows.size);
  const again = await up(on, e);
  await again.quiet();
  assert.deepEqual([...new Set(on.sent)], [`result:${id}`]);
  again.die();
});

test('what only another caller can give is told whole before anything is made', async t => {
  const on = stage(t), e = await up(on);
  on.lane('ship', `---
lane: ship
format: 1
summary: 要票
branch: "ship/{id}"
done: [{evidence: plan-light}, "evidence: plan-mine"]
steps:
  - {id: try, run: session, brief: steps/write.md, owes: ["evidence: plan-light"], hub: {verbs: [note]}}
  - {id: look, run: session, brief: steps/check.md, owes: [{evidence: plan-mine}], hub: {verbs: []}}
  - {id: sync, run: 'tool:sync'}
  - {id: merge, run: 'tool:merge'}
---
`);
  await assert.rejects(begin(e, on, { name: 'ship' }), { detail: `ship ${JSON.stringify({ tools: ['sync', 'merge'], branch: 'ship/{id}',
    verbs: [{ step: 'try', names: ['note'] }], evidence: [{ step: 'try', names: ['plan-light'] }] })}` });
  await assert.rejects(begin(e, on, { params: { topik: 'x' } }), /没有参数 topik；可用的：topic/);
  await assert.rejects(begin(e, on, { name: 'none' }));
  assert.equal(existsSync(join(on.work, 'capsules')), false);
  on.lane('mine', `---
lane: mine
format: 1
summary: 普通标签
acceptance: required
fits: {conf_paths: a}
done: [{evidence: plan-mine}]
steps: [{id: look, run: session, brief: steps/check.md, owes: [{evidence: plan-mine}], hub: {verbs: []}}]
---
`);
  assert.equal((await begin(e, on, { name: 'mine' })).id, 'run_1');
  e.die();
});

test('an exclusive workflow runs once at a time in a workspace, and one refused leaves nothing', async t => {
  const on = stage(t), e = await up(on);
  on.lane('alone', note.replace('lane: note', 'lane: alone\nexclusive: true'));
  const { id } = await begin(e, on, { name: 'alone' });
  await assert.rejects(begin(e, on, { name: 'alone' }), /一次只能运行一个，run_1 还在运行/);
  assert.deepEqual(readdirSync(join(on.work, 'capsules')), [id]);
  const elsewhere = await begin(e, on, { name: 'alone', workspace: join(on.work, 'two') });
  assert.equal(elsewhere.id, 'run_2');
  await e.it.stop(id);
  await begin(e, on, { name: 'alone' });
  await assert.rejects(e.it.goOn(id), /一次只能运行一个/);
  e.die();
});

test('a stopped run is moved by no letter and no restart, only by going on', async t => {
  const on = stage(t);
  let e = await up(on);
  const { id } = await begin(e, on);
  await e.turn('run.opened', () => e.dispatch(id, 'write'));
  assert.equal((await e.it.stop(id)).state, 'stopped');
  assert.deepEqual(await e.it.life.wake({ wi: id, step: 'check', from: 'opener' }), { state: 'queued', step: 'check' });
  await assert.rejects(e.dispatch(id, 'write'), /busy/);
  await e.quiet();
  e = await up(on, e);
  await e.quiet();
  assert.equal((await e.it.goOn(id, { note: '写短一点' })).state, 'running');
  const on1 = await e.turn('run.resumed', () => e.dispatch(id, 'write', { resume: true }));
  assert.match(on1.text, /写短一点/);
  await assert.rejects(e.it.goOn(id), /没有停着/);

  await e.handoff(id, 'write', 'ask', '要不要写历史？');
  await e.turn('step.handed_off', () => e.decide(id, 'park', '定不了', { question: '写历史吗' }));
  await e.it.stop(id);
  assert.deepEqual([e.it.find(id).state, /写历史吗/.test(e.it.find(id).question!)], ['waiting', true]);
  await assert.rejects(e.it.goOn(id), /在等答复：\n写历史吗/);
  await e.it.goOn(id, { note: '不写' });
  const on2 = await e.turn('run.resumed', async () => {});
  assert.match(on2.text, /正式答复 run_1 — answer:run_1:\d+\n不写/);
  await e.it.stop(id);
  await e.it.call(user, '/run/decide', { wi: id, action: 'fail', why: '不写了', expect: e.it.guard.get(id) });
  assert.equal(e.it.find(id).state, 'failed');
  assert.match(on.letters.get(`result:${id}`)!.text, /没做成：不写了/);
  e.die();
});

test('a question holds the run until it goes on with the answer, which can let one more round through', async t => {
  const on = stage(t);
  let e = await up(on);
  const { id } = await begin(e, on);
  await e.turn('run.opened', () => e.dispatch(id, 'write'));
  await e.handoff(id, 'write', 'ask', '写给谁看？');
  await e.turn('step.handed_off', () => e.decide(id, 'park', '定不了', { question: '读者是谁', options: [{ id: '1', label: '新人' }] }));
  const asked = '读者是谁\n\n1. 新人\n\n步骤 write 的原话：\n写给谁看？';
  assert.deepEqual([e.it.find(id).state, e.it.find(id).question], ['waiting', asked]);
  const parked = e.it.guard.ledger(id).at(-1)!.change;
  assert.deepEqual(parked.kind === 'decision' && [parked.question, parked.options], ['读者是谁', [{ id: '1', label: '新人' }]]);
  await assert.rejects(e.it.goOn(id), /在等答复：\n读者是谁/);
  e = await up(on, e);
  await e.quiet();
  assert.equal(e.it.find(id).question, asked);
  assert.equal((await e.it.goOn(id, { note: '新人' })).question, undefined);
  const woken = await e.turn('run.resumed', () => e.dispatch(id, 'write', { resume: true }));
  assert.match(woken.text, /正式答复 run_1 — answer:run_1:\d+\n新人/);
  await e.dispatch(id, 'write', { resume: true, context: '写给新人' });
  assert.equal(on.texts.get(e.it.guard.get(id).session!), '启动智能体附言：写给新人');
  await e.handoff(id, 'write', 'done', '写了。');
  await e.turn('step.handed_off', () => e.decide(id, 'rework', '再改', { target: 'write' }));
  await e.dispatch(id, 'write', { resume: true });
  await e.handoff(id, 'write', 'done', '写了。');
  await e.turn('step.handed_off', () => e.decide(id, 'rework', '还要改', { target: 'write' }));
  assert.match(e.it.find(id).question!, /退回已经到上限（1 次），还想退回 write：还要改/);
  await e.it.goOn(id, { note: '再改一次' });
  const again = await e.turn('run.resumed', async () => {}), perOwner = /answer:run_1:\d+/.exec(again.text)![0];
  await assert.rejects(e.decide(id, 'done', '放行', { perOwner: 'answer:run_1:1' }), /不是用户对这次运行的正式答复/);
  await assert.rejects(e.decide(id, 'rework', '放行', { target: 'write', perOwner: 'answer:run_2:99' }), /不是用户对这次运行的正式答复/);
  await e.decide(id, 'rework', '放行过', { target: 'write', perOwner });
  assert.equal(e.it.find(id).state, 'running');
  assert.deepEqual(on.sent, []);
  e.die();
});

test('a stop at any point of sending or waking sends each letter once and wakes the one who decides once', async t => {
  const on = stage(t);
  let e = await up(on);
  const { id } = await begin(e, on);

  on.hang = 'deliver';
  await e.turn('run.opened', async () => { void e.dispatch(id, 'write'); await until(() => on.hung); });
  e = await up(on, e);
  await e.turn('run.recovered', () => e.dispatch(id, 'write', { resume: true }));
  assert.match(on.texts.get('s1')!, /写。/);
  await e.quiet();

  on.hang = 'start';
  void e.it.life.wake({ wi: id, step: 'check', from: 'write' });
  await until(() => on.hung);
  e = await up(on, e);
  await e.turn('run.recovered', () => e.dispatch(id, 'write', { resume: true }));
  assert.equal((await e.it.life.wake({ wi: id, step: 'check', from: 'write' })).state, 'started');
  assert.equal(on.calls.filter(call => call.startsWith('start check')).length, 1);
  await e.quiet();

  await e.handoff(id, 'write', 'ask', '还写吗？');
  on.hang = 'result';
  await e.turn('step.handed_off', () => e.decide(id, 'fail', '不写了'));
  await until(() => on.hung);
  e = await up(on, e);
  await until(() => on.sent.length);
  e = await up(on, e);
  await e.quiet();
  assert.deepEqual([...new Set(on.sent)], [`result:${id}`]);
  assert.match(on.letters.get(`result:${id}`)!.text, /没做成：不写了/);
  e.die();
});

test('a session that goes on with a run hears of it from then on; a run nobody opened tells nobody', async t => {
  const on = stage(t);
  let e = await up(on);
  const { id } = await begin(e, on);
  await e.turn('run.opened', () => e.dispatch(id, 'write'));
  const settings = e.it.guard.get(id).settings;
  assert.equal((await e.it.goOn(id, { opener: 'second' })).opener, 'second');
  const last = JSON.parse(readFileSync(join(on.root, id, 'ledger.jsonl'), 'utf8').trim().split('\n').at(-1)!);
  assert.deepEqual(last.change, { kind: 'run.settings', settings, opener: 'second' });
  const { session, round } = e.it.guard.get(id);
  assert.deepEqual(e.it.guard.restartDispatch(id, session!, round), { ended: false });
  await assert.rejects(e.it.goOn(id, { opener: 'second' }), /没有停着/);
  await assert.rejects(e.it.goOn(id, { opener: 'other', note: '写短一点' }), /没有停着/);
  await e.handoff(id, 'write', 'ask', '写给谁看？');
  await e.turn('step.handed_off', () => e.decide(id, 'park', '定不了', { question: '读者是谁' }));
  const waiting = await e.it.goOn(id, { opener: 'third' });
  assert.deepEqual([waiting.state, waiting.opener, waiting.why, on.sent], ['waiting', 'third', '定不了', []]);
  e = await up(on, e);
  await e.it.stop(id);
  const stopped = await until(() => on.sent[0]);
  assert.deepEqual([on.letters.get(stopped)!.to, on.letters.get(stopped)!.text], ['third', `note（run_1）已暂停：用户暂停\n\n目录：${waiting.dir}`]);
  assert.equal((await e.it.goOn(id, { opener: 'fourth', note: '接着写' })).state, 'running');
  await e.turn('run.resumed', () => e.decide(id, 'fail', '不写了'));
  await until(() => on.letters.has(`result:${id}`));
  assert.deepEqual([on.letters.get(`result:${id}`)!.to, on.sent.length], ['fourth', 2]);

  const alone = await begin(e, on, { opener: undefined });
  await e.turn('run.opened', () => e.decide(alone.id, 'fail', '没人要'));
  await until(() => !e.it.rows.size);
  assert.equal(on.sent.length, 2);
  e.die();
});

test('a run whose ledger does not read stays out of the way of the others', async t => {
  const on = stage(t);
  let e = await up(on);
  const [bad, good] = [await begin(e, on), await begin(e, on)];
  appendFileSync(join(bad.dir, 'ledger.jsonl'), '{"seq":2,"change":{"kind":"what"}}\n');
  e = await up(on, e);
  assert.deepEqual(e.it.list().map(({ id }) => id), [good.id]);
  assert.ok(on.told.some(line => line.startsWith(`workflow ${bad.id}: `)));
  const ended = await begin(e, on);
  await e.decide(ended.id, 'fail', '不写了');
  appendFileSync(join(ended.dir, 'handoffs.jsonl'), '{"step":\n');
  e = await up(on, e);
  assert.equal(e.it.find(ended.id).state, 'failed');
  await e.turn('run.opened', () => e.dispatch(good.id, 'write'));
  assert.equal((await begin(e, on)).id, 'run_4');
  assert.match(readFileSync(join(on.root, good.id, 'ledger.jsonl'), 'utf8'), /run\.opened/);
  await e.it.call(user, '/run/stop', { wi: good.id });
  e.die();
});

test('a run whose directory was deleted by hand is gone, and the others are read and opened as before', async t => {
  const on = stage(t), e = await up(on);
  const [deleted, other] = [await begin(e, on), await begin(e, on)];
  await e.decide(deleted.id, 'fail', '不写了');
  rmSync(deleted.dir, { recursive: true });
  assert.deepEqual(e.it.list().map(({ id }) => id), [other.id]);
  assert.throws(() => e.it.find(deleted.id), /没有这次运行：run_1/);
  assert.equal((await begin(e, on)).id, 'run_3');
  e.die();
});

test('a restart gives a place back only to the run that had one', async t => {
  const on = stage(t);
  on.jobs = 1;
  let e = await up(on);
  const [first, second] = [(await begin(e, on)).id, (await begin(e, on)).id];
  await e.dispatch(first, 'write');
  e.dispatch(second, 'write').catch(() => {});
  assert.deepEqual(e.it.guard.slots.waitingJobs('@runs'), [second]);
  e = await up(on, e);
  await e.dispatch(first, 'write', { resume: true });
  e.dispatch(second, 'write').catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual([e.it.guard.get(second).session, e.it.guard.slots.waitingJobs('@runs')], [undefined, [second]]);
  await e.it.stop(first);
  await until(() => e.it.guard.get(second).session);
  e.die();
});

test('guard.placeOf returns boundTo for standalone runs without listing all runs', async t => {
  const on = stage(t), e = await up(on);
  const bound = await begin(e, on, { boundTo: 'team/ops' });
  const unbound = await begin(e, on);
  assert.deepEqual(e.it.guard.placeOf(bound.id), { project: 'runs', open: true, boundTo: 'team/ops' });
  assert.deepEqual(e.it.guard.placeOf(unbound.id), { project: 'runs', open: true });
  assert.equal(e.it.guard.placeOf('run_missing'), undefined);
  e.die();
});

test('a run reports frozen workflow name, version and step rank across preparing, progress, rework and mid-run workflow edits', async t => {
  const on = stage(t);
  const lanes = workflow({ factory: on.factory, custom: on.custom }).lanes;
  const copy = await lanes.openCopy({ kind: 'new', name: 'daily', summary: '日报' });
  await lanes.writeCopy(copy.id, { path: 'LANE.md', content: `---\nlane: daily\nformat: 1\nsummary: 日报\nsteps:\n  - {id: collect, run: session, brief: steps/collect.md}\n  - {id: draft, run: session, brief: steps/draft.md}\n  - {id: check, run: session, brief: steps/check.md, back: [collect]}\n---\n写日报。\n` });
  for (const step of ['collect', 'draft', 'check']) await lanes.writeCopy(copy.id, { path: `steps/${step}.md`, content: `${step}\n` });
  const v1 = await lanes.saveCopy(copy.id);

  const e = await up(on);
  const started = await begin(e, on, { name: 'daily' });
  assert.deepEqual([started.workflow, started.workflowVersion, started.step, started.stepIndex, started.stepCount],
    ['daily', v1.versionLabel, undefined, undefined, 3]);

  const edit = await lanes.openCopy({ kind: 'edit', name: 'daily', source: 'daily' });
  await lanes.writeCopy(edit.id, { path: 'LANE.md', content: `---\nlane: daily-renamed\nformat: 1\nsummary: 改名后的日报\nsteps:\n  - {id: only, run: session, brief: steps/only.md}\n---\n只有一步。\n` });
  await lanes.writeCopy(edit.id, { path: 'steps/only.md', content: 'only\n' });
  const v2 = await lanes.saveCopy(edit.id);
  assert.notEqual(v2.versionLabel, v1.versionLabel);

  await e.turn('run.opened', () => e.dispatch(started.id, 'collect'));
  const atFirst = e.it.find(started.id);
  assert.deepEqual([atFirst.workflow, atFirst.workflowVersion, atFirst.step, atFirst.stepIndex, atFirst.stepCount],
    ['daily', v1.versionLabel, 'collect', 1, 3]);

  await e.handoff(started.id, 'collect', 'done', 'ok');
  await e.turn('step.handed_off', async () => {
    await e.decide(started.id, 'next', 'skip draft', { target: 'check' });
    await e.dispatch(started.id, 'check');
  });
  const atThird = e.it.find(started.id);
  assert.deepEqual([atThird.workflow, atThird.workflowVersion, atThird.step, atThird.stepIndex, atThird.stepCount],
    ['daily', v1.versionLabel, 'check', 3, 3]);

  await e.handoff(started.id, 'check', 'done', 'redo');
  await e.turn('step.handed_off', () => e.decide(started.id, 'rework', 'need more', { target: 'collect' }));
  const rewound = e.it.find(started.id);
  assert.deepEqual([rewound.workflow, rewound.workflowVersion, rewound.step, rewound.stepIndex, rewound.stepCount],
    ['daily', v1.versionLabel, 'collect', 1, 3]);
  e.die();
});

test('open skips ended runs and reads each open ledger once per refresh', async t => {
  const on = stage(t), e = await up(on);
  const [ended, live] = [await begin(e, on), await begin(e, on)];
  await e.turn('run.opened', () => e.decide(ended.id, 'fail', '不写了'));
  await until(() => !e.it.rows.has(ended.id));
  const reads: string[] = [];
  const raw = e.it.guard.ledger.bind(e.it.guard);
  e.it.guard.ledger = (id: string) => {
    reads.push(id);
    return raw(id);
  };
  const active = e.it.open();
  assert.deepEqual(active.map(row => row.id), [live.id]);
  assert.deepEqual(reads, [live.id]);
  reads.length = 0;
  assert.deepEqual(e.it.list().map(row => row.id).sort(), [ended.id, live.id].sort());
  assert.deepEqual(reads.sort(), [ended.id, live.id].sort());
  e.die();
});

test('a non-code script -> AI -> script workflow runs end to end with one rework and no ticket or repo wording', async t => {
  const on = stage(t);
  const realFactory = fileURLToPath(new URL('../../../workflows', import.meta.url));
  on.lane('digest', `---
lane: digest
format: 1
summary: 拉取数据、写摘要并收尾
max_rework: 2
done: [{file: artifacts/summary.md}, {evidence: deliver}]
steps:
  - {id: fetch, run: scripts/fetch.ts, budget: 5m, owes: [{file: artifacts/data.json}]}
  - {id: summarize, run: session, brief: steps/summarize.md, owes: [{file: artifacts/summary.md}]}
  - {id: deliver, run: scripts/deliver.ts, budget: 5m, back: [summarize], owes: [{evidence: deliver}]}
---
拉数据，写摘要，收尾检查。
`, {
    'steps/summarize.md': '根据 artifacts/data.json 写出 artifacts/summary.md。\n',
    'scripts/fetch.ts': [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      'export default async function ({ dir }: { dir: string }) {',
      "  mkdirSync(`${dir}/artifacts`, { recursive: true });",
      '  writeFileSync(`${dir}/artifacts/data.json`, JSON.stringify({ items: ["alpha", "beta"] }));',
      "  return { status: 'done', text: 'fetched 2 items' };",
      '}',
    ].join('\n'),
    'scripts/deliver.ts': [
      "import { readFileSync } from 'node:fs';",
      'export default async function ({ dir }: { dir: string }) {',
      "  const text = readFileSync(`${dir}/artifacts/summary.md`, 'utf8');",
      "  if (!text.includes('verified')) return { status: 'fail', text: 'missing verified mark' };",
      "  return { status: 'done', text: 'delivered' };",
      '}',
    ].join('\n'),
  });
  const { lanes, stepHeader } = workflow({ factory: realFactory, custom: on.custom });
  const host = fakeHost(on);
  const { bus, turns } = host;
  const sessions = {
    ...host.steps,
    ...host.butlers,
    start: (p: never, input: { profile: { kind: string } }) =>
      input.profile.kind === 'step' ? host.steps.start(p, input as never) : host.butlers.start(p, input as never),
    resume: (p: never, input: { profile: { kind: string } }) =>
      input.profile.kind === 'step' ? host.steps.resume(p, input as never) : host.butlers.resume(p, input as never),
    stop: (p: never, input: { id: string }) => input.id.startsWith('b') ? host.butlers.stop(p, input) : host.steps.stop(p, input),
  } as unknown as WorkflowRunsOptions['sessions'];
  const it = workflowRuns({
    root: on.root, bus, slots: new Slots({ job: 2, task: 1, heavy: 1 }), stepTimeoutMs: () => 3_600_000,
    sessionMessages: s => [s], sessions, lanes,
    home: workspace => join(workspace, 'capsules'),
    dispatch: () => ({ env: {}, revoke() {} }),
    mailbox: { async resume() {}, async migrate() {}, async migrateSession() {} },
    tell(letter) { on.letters.set(letter.id, letter); },
    steps: {
      candidate: () => ({ harness: 'pi' }),
      prepare: () => ({}),
      opening: () => '',
      background: async () => [await stepHeader('run-step.md')],
      cleanup() {},
      program: async () => ({ workspace: on.work, env: { PATH: process.env.PATH ?? '' } }),
    },
    executor: {
      select: async () => ({ harness: 'pi', requested: undefined }),
      handbook: async () => '启动智能体手册。',
      addressBook: () => '通讯录。',
      threshold: () => Infinity,
      pass: () => ({ env: {}, bind() {}, revoke() {} }),
    },
    projects: { freeze: () => ({}), agent: () => undefined },
    elsewhere: { evidence: [], refusal: (name, unmet) => `${name} ${JSON.stringify(unmet)}` },
    admission() {}, async reap() {}, log() {},
  });
  on.alive.push(() => { host.die(); for (const row of it.rows.values()) row.driver.stop(); });
  await it.recover();
  it.serve();

  const turn = async (kind: string, act: () => Promise<unknown>) => {
    const t0 = await until(() => turns.shift());
    assert.match(t0.text, new RegExp(`"kind":"${kind}"`));
    await act();
    t0.end();
    return t0;
  };
  const { id, dir } = await it.start({ name: 'digest', workspace: on.work, opener: 'opener', text: '整理今日摘要' });
  await turn('run.opened', () => it.call(butler(id), '/agent/start', { wi: id, role: 'step', step: 'fetch' }));
  await turn('tool.done', () => it.call(butler(id), '/agent/start', { wi: id, role: 'step', step: 'summarize' }));

  const firstSession = it.guard.get(id).session!;
  const opening = await until(() => on.texts.get(firstSession));
  assert.match(opening, /整理今日摘要/);
  assert.match(opening, /步骤会话速查/);
  assert.doesNotMatch(opening, /工单|仓库|返工/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'artifacts', 'data.json'), 'utf8')), { items: ['alpha', 'beta'] });

  writeFileSync(join(dir, 'artifacts', 'summary.md'), 'draft summary\n');
  await it.call({ kind: 'step', wi: id, session: firstSession }, '/step/handoff', { status: 'done', body: '初稿完成。' });
  await turn('step.handed_off', () => it.call(butler(id), '/agent/start', { wi: id, role: 'step', step: 'deliver' }));

  await turn('tool.done', async () => {
    await it.call(butler(id), '/run/decide', { wi: id, action: 'rework', target: 'summarize', why: '补齐复核标记', expect: it.guard.get(id) });
    await it.call(butler(id), '/agent/start', { wi: id, role: 'step', step: 'summarize', resume: true });
  });
  writeFileSync(join(dir, 'artifacts', 'summary.md'), 'verified summary\n');
  const secondSession = it.guard.get(id).session!;
  await it.call({ kind: 'step', wi: id, session: secondSession }, '/step/handoff', { status: 'done', body: '已补齐。' });
  await turn('step.handed_off', () => it.call(butler(id), '/agent/start', { wi: id, role: 'step', step: 'deliver' }));

  await turn('tool.done', () => it.call(butler(id), '/run/decide', { wi: id, action: 'done', why: '摘要已收尾', expect: it.guard.get(id) }));
  const letter = await until(() => on.letters.get(`result:${id}`));
  assert.equal(it.find(id).state, 'done');
  assert.equal(it.guard.get(id).rework, 1);
  assert.doesNotMatch(letter.text, /工单|仓库|返工/);
  assert.match(letter.text, /摘要已收尾/);
});

test('frozenWorkflowFacts counts only main-path steps and omits stepIndex on conditional branches', () => {
  const conditionalLane = {
    project: 'demo',
    header: {
      lane: 'develop',
      steps: [
        { id: 'build', run: 'session' },
        { id: 'review', run: 'session', next: [{ to: 'sync', when: '全部审过' }] },
        { id: 'sync', run: 'tool:sync' },
        { id: 'verify', run: 'scripts/verify.ts', next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }] },
        { id: 'diagnose', run: 'session', next: [{ to: 'publish', when: '补跑通过' }] },
        { id: 'publish', run: 'tool:publish' },
        { id: 'merge', run: 'tool:merge', next: [] },
      ],
    },
  };
  assert.deepEqual(frozenWorkflowFacts({ step: 'build', lane: conditionalLane }), {
    workflow: 'develop',
    stepIndex: 1,
    stepCount: 6,
  });
  assert.deepEqual(frozenWorkflowFacts({ step: 'publish', lane: conditionalLane }), {
    workflow: 'develop',
    stepIndex: 5,
    stepCount: 6,
  });
  assert.deepEqual(frozenWorkflowFacts({ step: 'diagnose', lane: conditionalLane }), {
    workflow: 'develop',
    stepCount: 6,
  });

  const legacyLane = {
    project: 'demo',
    header: {
      lane: 'legacy',
      steps: [
        { id: 'build', run: 'session' },
        { id: 'review', run: 'session' },
        { id: 'merge', run: 'tool:merge' },
      ],
    },
  };
  assert.deepEqual(frozenWorkflowFacts({ step: 'review', lane: legacyLane }), {
    workflow: 'legacy',
    stepIndex: 2,
    stepCount: 3,
  });
});
