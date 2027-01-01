// carries: packages/session/src/turn-record.ts packages/session/src/host*.ts packages/session/src/service/turns.ts apps/station/src/services.ts
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { agentWorld } from './agent-world.ts';
import { liaisonWorld } from './liaison-world.ts';
import { world as openRunWorld } from './run-world.ts';

const T = { timeout: 60_000 };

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

const lane = `---
lane: note
format: 1
summary: fixture
acceptance: none
max_rework: 2
done: [{file: artifacts/note.md}]
steps:
  - {id: write, run: session, brief: steps/write.md}
  - {id: check, run: session, brief: steps/check.md, back: [write]}
---
写好一页。
`;
const laneFiles = { 'LANE.md': lane, 'steps/write.md': 'write 的说明。\n', 'steps/check.md': 'check 的说明。\n' };

test('user, letter, workflow, and native turns record openedBy, step, butler, and verifiable liaison letters', T, async t => {
  const w = await openRunWorld(t, 'note', laneFiles);
  const wi = w.ticket();
  const call = async (path: string, body: object) => {
    const res = await w.engine.router.dispatch(
      { method: 'POST', path, body: Buffer.from(JSON.stringify(body)) },
      { kind: 'user', profile: 'default' },
    );
    assert.equal(res.status, 200, `${path}: ${Buffer.from(res.body).toString()}`);
  };

  const userSession = await w.session();
  const userTurn = w.services.sessions.deliver(owner, { id: userSession, text: 'hello from user', source: 'user' });
  await eventually(() => assert.equal(w.latest(userSession)?.prompts.length, 1));
  await userTurn;
  w.latest(userSession)!.settle();
  await eventually(() => assert.equal(w.services.sessions.busy(userSession), false));

  await w.ok(userSession, 'submit', wi, '--allow-no-acceptance');
  await w.turn(wi, 'run.opened', () => call('/agent/start', { role: 'step', wi, step: 'write' }));
  const writeStep = await w.step(wi, 'write');
  const checkAddr = /check[^\n]*?(agent:\S+)/.exec(writeStep.prompts[0]!)![1]!;
  await w.ok(writeStep, 'msg', 'send', '--to', checkAddr, '--text', '先看一下');
  const wokenCheck = await w.step(wi, 'check');
  wokenCheck.settle();
  await eventually(() => assert.equal(w.services.sessions.busy(wokenCheck.id), false));
  writeStep.settle();

  const runState = w.services.sessions.state;
  const runRows = await readTurns(runState);
  const runStarts = runRows.filter(row => 'openedBy' in row);

  const userStarts = runStarts.filter(row => row.session === userSession);
  assert.deepEqual(userStarts.map(row => row.openedBy), ['user']);

  const butlerId = w.services.hub('default').projects.rowFor('note', wi)!.view().sessionId!;
  const butlerStart = runStarts.find(row => row.session === butlerId);
  assert.ok(butlerStart);
  assert.equal(butlerStart!.openedBy, 'workflow');
  assert.equal(butlerStart!.butler, `default/${wi}`);

  const writeStart = runStarts.find(row => row.session === writeStep.id);
  assert.ok(writeStart);
  assert.equal(writeStart!.openedBy, 'workflow');
  assert.equal(writeStart!.step, `default/${wi}/write`);

  const checkStarts = runStarts.filter(row => row.session === wokenCheck.id);
  assert.equal(checkStarts.length, 1);
  assert.equal(checkStarts[0]!.step, `default/${wi}/check`);
  assert.equal(checkStarts[0]!.openedBy, 'workflow');

  const lw = await liaisonWorld(t);
  await lw.turn();
  const msgId = await lw.write('请帮我转达');
  await lw.turn();
  const liaisonId = lw.liaison()!;
  await lw.reads(liaisonId, msgId);
  lw.latest(liaisonId).settle();
  await eventually(() => assert.equal(lw.services.sessions.busy(liaisonId), false));

  lw.latest(liaisonId).turn();
  lw.latest(liaisonId).settle();
  await eventually(() => assert.equal(lw.services.sessions.busy(liaisonId), false));

  const liaisonState = lw.services.sessions.state;
  const liaisonRows = await readTurns(liaisonState);
  const liaisonStarts = liaisonRows.filter(row => 'openedBy' in row && row.session === liaisonId);
  assert.ok(liaisonStarts.some(row => row.openedBy === 'own'));
  const liaisonLetter = liaisonStarts.find(
    row => row.openedBy === 'letter' && typeof row.letter === 'string' && row.letter.includes(msgId),
  );
  assert.ok(liaisonLetter);
  assert.equal(liaisonLetter!.agent, 'liaison');
  const inbox = await lw.services.mailbox.local({ kind: 'agent', address: `session:${liaisonId}` }).inbox();
  const stored = inbox.find(item => item.id === liaisonLetter!.letter);
  assert.ok(stored);
  assert.equal(stored!.from, `agent:${lw.mate}@aihub`);
});

test('scheduled agent timers record openedBy timer and their timer id for both new and on-duty sessions', T, async t => {
  const w = await agentWorld(t);
  const { sessions } = w.services;

  const plain = await w.makeAgent({ name: '定时巡检', prompt: '定时干活。', models: [{ harness: 'claude' }] });
  await sessions.agents.change(owner, { action: 'timers', id: plain, on: true, timers: [
    { id: 't-check', at: '09:00', zone: 'Asia/Shanghai', workspace: w.root, text: '每天查一次' },
  ] });
  const duePlain = sessions.agents.read().timers![plain]!.timers[0]!.next!;
  await sessions.checkTimers(duePlain + 1_000);
  const timedId = sessions.agents.read().timers![plain]!.timers[0]!.last!.session!;
  await eventually(() => assert.equal(w.latest(timedId)?.prompts.length, 1));
  w.latest(timedId).settle();
  await eventually(() => assert.equal(sessions.busy(timedId), false));

  const duty = await w.makeAgent({ name: '值守双定时', prompt: '长期值守。', models: [{ harness: 'claude' }] });
  await sessions.agents.change(owner, { action: 'change', id: duty, change: { onDuty: true } });
  await sessions.agents.change(owner, { action: 'timers', id: duty, on: true, timers: [
    { id: 't-morning', at: '08:00', zone: 'Asia/Shanghai', workspace: w.root, text: '早间汇总' },
    { id: 't-evening', at: '20:00', zone: 'Asia/Shanghai', workspace: w.root, text: '晚间汇总' },
  ] });
  const dutyTimers = sessions.agents.read().timers![duty]!.timers;
  const dueMorning = dutyTimers.find(item => item.id === 't-morning')!.next!;
  await sessions.checkTimers(dueMorning + 1_000);
  const dutyId = sessions.rows(owner).sessions.find(item => item.onDuty)!.id;
  await eventually(() => assert.equal(w.latest(dutyId)?.prompts.at(-1), '早间汇总'));
  w.latest(dutyId).settle();
  await eventually(() => assert.equal(sessions.busy(dutyId), false));

  const dueEvening = sessions.agents.read().timers![duty]!.timers.find(item => item.id === 't-evening')!.next!;
  await sessions.checkTimers(dueEvening + 1_000);
  await eventually(() => assert.equal(w.latest(dutyId)?.prompts.at(-1), '晚间汇总'));
  w.latest(dutyId).settle();
  await eventually(() => assert.equal(sessions.busy(dutyId), false));

  await sessions.deliver(owner, { id: dutyId, text: '手动问一句', source: 'user' });
  await eventually(() => assert.equal(w.latest(dutyId)?.prompts.at(-1), '手动问一句'));
  w.latest(dutyId).settle();
  await eventually(() => assert.equal(sessions.busy(dutyId), false));

  const rows = await readTurns(sessions.state);
  const starts = rows.filter(row => 'openedBy' in row);
  assert.deepEqual(
    starts.filter(row => row.session === timedId).map(row => ({ openedBy: row.openedBy, timer: row.timer })),
    [{ openedBy: 'timer', timer: 't-check' }],
  );
  assert.deepEqual(
    starts.filter(row => row.session === dutyId).map(row => ({ openedBy: row.openedBy, timer: row.timer })),
    [
      { openedBy: 'timer', timer: 't-morning' },
      { openedBy: 'timer', timer: 't-evening' },
      { openedBy: 'user', timer: undefined },
    ],
  );
});
