// carries: apps/station/src/faces/{accounts,execution,items}.ts, apps/station/src/engine/{runs,routes}.ts, apps/station/src/services.ts, packages/contract/src/workflow-run.ts, packages/execution/src/ticket-only.ts, packages/workflow/src/engine/runs.ts
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { CardRow, WorkflowRun } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import type { LedgerEntry } from '@polyforge/workflow';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { decide, dispatch, world as open, type Answer } from '../engine/run-world.ts';

const T = { timeout: 120_000 };
const lane = `---
lane: note
format: 1
summary: 写成一页说明
acceptance: none
params: {topic: ""}
steps:
  - {id: write, run: session, brief: steps/write.md}
---
写好一页。
`;
const runsPath = '/api/polyforge/workflow-runs', cardsPath = '/api/polyforge/cards';

async function world(t: TestContext, { aihub = false, answer }: { aihub?: boolean; answer?: Answer } = {}) {
  const w = await open(t, 'note', { 'LANE.md': lane, 'steps/write.md': 'write 的说明。\n' }, {}, { pages: true, origin: 'https://host.test', aihub, answer });
  const mine = w.client(await w.client().signIn()), phone = w.client(await mine.phone());
  const ok = async (method: string, path: string, body?: unknown) => {
    const { status, body: found } = await phone.ask(method, path, body);
    assert.equal(status, 200, `${method} ${path}: ${JSON.stringify(found)}`);
    return found;
  };
  return { ...w, w, mine, phone, ok,
    begin: async (body: object = {}) => await ok('POST', runsPath, { name: 'note', cwd: w.ws, ...body }) as WorkflowRun,
    detail: (wi = 'run_1') => ok('GET', `/api/polyforge/runs/${wi}?hub=@runs&project=runs`),
    async card(wi = 'run_1') { return (await ok('GET', cardsPath)).cards?.find((row: CardRow) => row.wi === wi) as CardRow | undefined; } };
}

test('a run opened from a phone is on the cards of a host without an AIHub, from its slow start to its result', T, async t => {
  const h = await world(t), { w } = h;
  let changes = 0;
  w.services.bus.subscribe([topics.wi('@runs', 'runs')], null, () => { changes++; });
  assert.deepEqual(await h.ok('GET', cardsPath), { cards: null, unconfigured: true, failures: [] });
  let up!: () => void;
  w.held.opening = new Promise<void>(resolve => { up = resolve; });
  const begun = await h.begin({ text: '写给新人看\n要短', params: { topic: '发版' } });
  assert.deepEqual([begun.id, begun.state, begun.title, begun.opener], ['run_1', 'running', '写给新人看', undefined]);
  const { cards, unconfigured } = await h.ok('GET', cardsPath);
  assert.equal(unconfigured, true);
  assert.match(cards[0].workflowVersion, /^sha256:[0-9a-f]{12}$/);
  assert.deepEqual(cards.map(({ createdAt, workflowVersion, ...row }: CardRow) => row), [{ key: '@runs/run_1', wi: 'run_1', profile: '@runs', project: 'runs', workspace: w.ws,
    slug: 'note · run_1', goal: '写给新人看', workflow: 'note', stepCount: 1, status: 'running', group: 'running' }]);
  up();
  const opened = await w.turn('run_1', 'run.opened', dispatch(w, 'run_1', 'write'));
  assert.match(opened, /topic：发版/);
  const step = await w.step('run_1', 'write');
  const runningCard = (await h.card())!;
  assert.deepEqual([runningCard.step, runningCard.stepIndex, runningCard.stepCount, (await h.detail()).members.waits], ['write', 1, 1, 0]);

  await w.handoff(step, 'ask', '写给谁看？');
  await w.turn('run_1', 'step.handed_off', it => w.ok(it, 'run', 'decide', 'run_1', '--park', '--why', '定不了', '--question', '读者是谁',
    '--option', '新人', '--option', '老人', '--expect', 'write@1'));
  const asking = (await h.card())!;
  assert.ok(changes > 0);
  assert.deepEqual([asking.status, asking.group, asking.reason, asking.session], ['awaiting_answer', 'waiting', '读者是谁', w.runs.rows.get('run_1')!.view().sessionId]);
  const asked = ((await h.detail()).ledger as LedgerEntry[]).at(-1)!;
  assert.ok(asked.at && asked.change.kind === 'decision');
  assert.deepEqual([asked.change.question, asked.change.options?.map(({ id, label }) => [id, label])], ['读者是谁', [['1', '新人'], ['2', '老人']]]);
  assert.equal((await w.show('run_1')).question, '读者是谁\n\n1. 新人\n2. 老人\n\n步骤 write 的原话：\n写给谁看？');
  assert.equal((await h.ok('POST', `${runsPath}/run_1/stop`, {})).state, 'waiting');
  assert.deepEqual([(await h.card())!.status, (await h.card())!.group], ['awaiting_answer', 'waiting']);
  assert.match((await h.phone.ask('POST', `${runsPath}/run_1/continue`, {})).body.error, /在等答复/);

  assert.equal((await h.ok('POST', `${runsPath}/run_1/continue`, { text: '新人' })).state, 'running');
  await w.turn('run_1', 'run.resumed', dispatch(w, 'run_1', 'write'));
  assert.equal((await h.ok('POST', `${runsPath}/run_1/stop`, {})).state, 'stopped');
  assert.deepEqual([(await h.card())!.status, (await h.card())!.group], ['paused', 'running']);
  await h.ok('POST', `${runsPath}/run_1/continue`, {});
  await w.turn('run_1', 'run.resumed', dispatch(w, 'run_1', 'write'));
  await w.handoff(await w.step('run_1', 'write'), 'done', '写好了。');
  await w.turn('run_1', 'step.handed_off', decide(w, 'run_1', '--done', '--why', '齐了'));
  assert.equal(await h.card(), undefined);
  const { runs } = await h.ok('GET', `${runsPath}?workflow=note`) as { runs: WorkflowRun[] };
  assert.deepEqual(runs.map(run => [run.id, run.state, run.result?.trim(), Boolean(run.endedAt)]), [['run_1', 'done', '写好了。', true]]);
  assert.deepEqual((await h.ok('GET', `${runsPath}?workflow=other`)).runs, []);
});

test('a run whose session does not start says why, and a failed one keeps its last words', T, async t => {
  const h = await world(t), { w } = h, opener = await w.session('早会');
  w.held.broken = 'all';
  await w.ok(opener, 'workflow', 'start', 'note');
  await eventually(async () => {
    const row = (await h.card())!;
    assert.deepEqual([row.status, row.group, row.opener, row.openerName], ['butler_down', 'waiting', opener, '早会']);
    assert.match(row.reason!, /Could not start the session runtime/);
  });
  w.held.broken = undefined;
  await h.ok('POST', `${runsPath}/run_1/stop`, {});
  await h.ok('POST', `${runsPath}/run_1/continue`, {});
  await w.turn('run_1', 'run.resumed', dispatch(w, 'run_1', 'write'));
  await w.handoff(await w.step('run_1', 'write'), 'done', '写不出来。');
  await w.turn('run_1', 'step.handed_off', decide(w, 'run_1', '--fail', '--why', '没有材料'));
  const [run] = (await h.ok('GET', runsPath)).runs as WorkflowRun[];
  assert.deepEqual([run!.state, run!.openerName, run!.result?.trim(), run!.title], ['failed', '早会', '写不出来。', '写成一页说明']);
});

test('a paused host and a switched-off workspace refuse the page and the command alike', T, async t => {
  const h = await world(t), { w } = h, opener = await w.session();
  await h.begin();
  await h.ok('POST', `${runsPath}/run_1/stop`, {});
  const refused = async (words: string, tries: [string, object, string[]][]) => {
    for (const [path, body, args] of tries) {
      const page = await h.phone.ask('POST', path, body), said = await w.pf(opener, ...args);
      assert.equal(page.status, 409);
      assert.ok(page.body.error.includes(words) && said.stderr.includes(words), `${page.body.error} / ${said.stderr}`);
    }
  };
  const start: [string, object, string[]] = [runsPath, { name: 'note', cwd: w.ws }, ['workflow', 'start', 'note']];
  w.services.slots.pause();
  const goOn: typeof start = [`${runsPath}/run_1/continue`, {}, ['workflow', 'continue', 'run_1']];
  await refused('Host is paused', [start, goOn]);
  w.services.slots.resume();
  await writeFile(w.config, (await readFile(w.config, 'utf8')).replace('name = "ws"\n', 'name = "ws"\ndisabled = true\n'), { mode: 0o600 });
  await refused('工作流要在启用的工作空间里开。', [start]);
  await refused('工作空间已停用', [goOn]);
  assert.equal((await h.ok('GET', runsPath)).runs.length, 1);
});

test('a run opened from the page takes the project it is given, none of two by itself, and no other', T, async t => {
  const h = await world(t, { aihub: true }), { w } = h, one = 'project.note.hub = "default"\n';
  assert.equal((await h.begin()).project, 'default/note');
  await writeFile(w.config, (await readFile(w.config, 'utf8')).replace(one, `${one}project.other.hub = "default"\n`), { mode: 0o600 });
  assert.deepEqual([(await h.begin({ project: 'default/other' })).project, (await h.begin()).project], ['default/other', undefined]);
  assert.deepEqual((await h.phone.ask('POST', runsPath, { name: 'note', cwd: w.ws, project: 'default/third' })).status, 404);
});

test('the count of sub-agents a step waits for follows each result, and speaking to one adds none', T, async t => {
  const h = await world(t), { w } = h;
  await saveAgent(input => w.services.sessions.agents.change(owner, input), { name: '主编', prompt: '话要短。', callable: true, access: 'allow-all' });
  await h.begin();
  await w.turn('run_1', 'run.opened', dispatch(w, 'run_1', 'write'));
  const step = await w.step('run_1', 'write'), counts: number[] = [];
  const heard: string[] = [];
  w.services.bus.subscribe([topics.run('@runs', 'run_1')], null, event => { if (!('reset' in event)) heard.push(event.kind); });
  const count = async () => counts.push((await h.detail()).members.waits);
  const ids: string[] = [];
  for (const text of ['看开头', '看结尾']) {
    ids.push(/agent:([0-9a-f-]+)@localhost/.exec(await w.ok(step, 'agent', 'start', '--agent', '主编', '--text', text))![1]!);
    await eventually(() => assert.ok(w.latest(ids.at(-1)!)?.prompts.length));
    await count();
  }
  await w.services.sessions.deliver(owner, { id: ids[0]!, text: '顺便看看标题' });
  await count();
  for (const id of ids) {
    const before = heard.filter(kind => kind === 'member.changed').length, letters = step.prompts.length;
    w.latest(id)!.say('看过了。');
    w.latest(id)!.settle();
    await eventually(() => assert.ok(step.prompts.length > letters));
    assert.ok(heard.filter(kind => kind === 'member.changed').length > before);
    await count();
  }
  assert.deepEqual(counts, [1, 2, 2, 1, 0]);
});

test('the workflow list says which ones only a ticket can run', T, async t => {
  const h = await world(t);
  const { lanes } = await h.ok('GET', '/api/lanes') as { lanes: { name: string; ticketOnly?: true }[] };
  const only = (name: string) => lanes.find(row => row.name === name)?.ticketOnly;
  assert.deepEqual([only('develop'), only('note')], [true, undefined]);
});

test('with an AIHub the cards of its tickets stay as they were, next to the runs', T, async t => {
  const item = { id: 'wi_local', project: 'note', slug: 'note#1', bundle_name: 'note', seq: 1, status: 'ready', goal: 'test', attrs: {} };
  const h = await world(t, { aihub: true, answer: uri => uri.includes('/work-items/wi_') ? item : { view: 'items', items: [item], total: 1, next_cursor: '', machines: [], notes: [], followups: [] } });
  const before = await h.ok('GET', cardsPath);
  await h.begin();
  const after = await h.ok('GET', cardsPath);
  assert.equal(before.cards.length, 1);
  assert.deepEqual({ ...after, cards: after.cards.filter((row: CardRow) => row.profile !== '@runs') }, before);
  assert.equal(after.cards.length, before.cards.length + 1);
});

test('without a login no run is read, opened or stopped', T, async t => {
  const h = await world(t), stranger = h.w.client();
  for (const [method, path] of [['GET', runsPath], ['POST', runsPath], ['POST', `${runsPath}/run_1/stop`], ['POST', `${runsPath}/run_1/continue`]] as const) {
    assert.equal((await stranger.ask(method, path, method === 'POST' ? {} : undefined)).status, 401);
  }
});

test('a standalone run waiting on quota projects quota onto its card and members, and clears it on recovery', T, async t => {
  const h = await world(t), { w } = h;
  await h.begin({ text: '写周报' });
  await w.turn('run_1', 'run.opened', dispatch(w, 'run_1', 'write'));
  const step = await w.step('run_1', 'write');
  const butlerId = w.runs.rows.get('run_1')!.view().sessionId!;
  const untilMs = Date.parse('2027-01-01T16:05:00.000Z');
  const untilIso = new Date(untilMs).toISOString();
  const held = new Map<string, number>();
  t.mock.method(w.services.sessions, 'quotaUntil', (id: string) => held.get(id));

  held.set(step.id, untilMs);
  assert.deepEqual((await h.card())?.quota, { step: 'write', until: untilIso });
  assert.deepEqual((await h.detail()).members.quota?.write?.until, untilIso);

  held.delete(step.id);
  held.set(butlerId, untilMs);
  assert.deepEqual((await h.card())?.quota, { step: 'butler', until: untilIso });
  assert.deepEqual((await h.detail()).members.quota?.butler?.until, untilIso);

  held.clear();
  assert.equal((await h.card())?.quota, undefined);
  assert.equal((await h.detail()).members.quota?.butler, undefined);
});

test('a standalone run waiting on quota blocks workspace deregister until stopped', T, async t => {
  const h = await world(t), { w } = h;
  const expected = '工作流 note（run_1）正在等额度，请先停止。';
  const deregister = () => h.mine.ask('POST', '/api/workspaces/deregister', { path: w.ws });
  const registered = async () => (await h.ok('GET', '/api/workspaces')).workspaces.some((row: { path: string }) => row.path === w.ws);

  await h.begin({ text: '写周报' });
  let butler!: ReturnType<typeof w.latest>;
  await eventually(() => {
    butler = w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1');
    assert.ok(butler && butler.prompts.length > butler.seen);
  });
  butler!.seen++;
  butler!.fail('rate limit', Date.now() + 3_600_000);
  await eventually(() => {
    assert.notEqual(w.services.sessions.quotaUntil(butler!.id), undefined);
    assert.deepEqual(w.services.sessions.busyHolds(w.ws), []);
  });
  const butlerBlocked = await deregister();
  assert.equal(butlerBlocked.status, 409);
  assert.deepEqual(butlerBlocked.body.blockers, [expected]);
  assert.ok(butlerBlocked.body.error.includes(expected));
  assert.equal(await registered(), true);

  assert.equal((await h.ok('POST', `${runsPath}/run_1/stop`, {})).state, 'stopped');
  assert.equal((await h.ok('POST', `${runsPath}/run_1/continue`, {})).state, 'running');
  await w.turn('run_1', 'run.resumed', dispatch(w, 'run_1', 'write'));
  const step = await w.step('run_1', 'write');
  step.fail('rate limit', Date.now() + 3_600_000);
  await eventually(() => {
    assert.notEqual(w.services.sessions.quotaUntil(step.id), undefined);
    assert.deepEqual(w.services.sessions.busyHolds(w.ws), []);
  });
  const stepBlocked = await deregister();
  assert.equal(stepBlocked.status, 409);
  assert.deepEqual(stepBlocked.body.blockers, [expected]);
  assert.ok(stepBlocked.body.error.includes(expected));
  assert.equal(await registered(), true);

  assert.equal((await h.ok('POST', `${runsPath}/run_1/stop`, {})).state, 'stopped');
  await eventually(() => assert.deepEqual(w.services.sessions.busyHolds(w.ws), []));
  const done = await deregister();
  assert.equal(done.status, 200);
  assert.equal(done.body.deregistered, true);
  assert.equal(await registered(), false);
});

test('a parked standalone run whose starter is waiting on quota still blocks workspace deregister until stopped', T, async t => {
  const h = await world(t), { w } = h;
  const expected = '工作流 note（run_1）正在等额度，请先停止。';
  const deregister = () => h.mine.ask('POST', '/api/workspaces/deregister', { path: w.ws });
  const registered = async () => (await h.ok('GET', '/api/workspaces')).workspaces.some((row: { path: string }) => row.path === w.ws);

  await h.begin({ text: '写周报' });
  let butler!: ReturnType<typeof w.latest>;
  await eventually(() => {
    butler = w.live.findLast(({ env }) => env.PF_BUTLER_WI === 'run_1');
    assert.ok(butler && butler.prompts.length > butler.seen);
  });
  butler!.seen++;
  await decide(w, 'run_1', '--park', '--why', '缺背景', '--question', '写给谁看')(butler!);
  butler!.fail('rate limit', Date.now() + 3_600_000);
  await eventually(() => {
    assert.notEqual(w.services.sessions.quotaUntil(butler!.id), undefined);
    assert.deepEqual(w.services.sessions.busyHolds(w.ws), []);
  });
  const [listed] = (await h.ok('GET', runsPath)).runs as WorkflowRun[];
  assert.equal(listed!.state, 'waiting');
  assert.equal(listed!.quota, undefined);
  assert.equal((await h.card())?.quota, undefined);
  assert.ok((await h.detail()).members.quota?.butler?.until);

  const blocked = await deregister();
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.body.blockers, [expected]);
  assert.ok(blocked.body.error.includes(expected));
  assert.equal(await registered(), true);

  await h.ok('POST', `${runsPath}/run_1/stop`, {});
  await eventually(() => {
    assert.equal(w.services.sessions.quotaUntil(butler!.id), undefined);
    assert.deepEqual(w.services.sessions.busyHolds(w.ws), []);
  });
  const done = await deregister();
  assert.equal(done.status, 200);
  assert.equal(done.body.deregistered, true);
  assert.equal(await registered(), false);
});
