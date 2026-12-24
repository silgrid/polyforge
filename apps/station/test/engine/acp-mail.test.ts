import { memberMailboxPort } from '@polyforge/execution';
// Real Station mailbox and session service over the test-injected ACP fixture.
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { createAcpAdapter } from '@polyforge/session/service';
import { Guard, ownerAnswers, runTools } from '@polyforge/execution';
import { owner, stationServices } from '../../src/services.ts';

type Frame = Record<string, any>;
const opts = { timeout: 30_000 };
const fixture = new URL('../../../../packages/session/src/adapters/fixtures/acp.mjs', import.meta.url);

async function eventually(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail(`missing ${what}`);
    await pause(10);
  }
}

async function setup(t: TestContext, delayMs = 200) {
  const root = await mkdtemp(join(tmpdir(), 'station-acp-'));
  const state = join(root, 'state');
  const executable = join(root, 'acp.mjs');
  const log = join(root, 'fixture.jsonl');
  await mkdir(state);
  await copyFile(fixture, executable);
  await chmod(executable, 0o700);
  const adapter = createAcpAdapter(() => process.execPath, {
    args: [executable, `--delay-ms=${delayMs}`], env: { S4_ACP_FIXTURE_LOG: log },
  });
  const station = stationServicesW({ state, workspace: state, adapters: { pi: adapter, claude: adapter } });
  let ended = 0;
  let run: Frame | undefined;
  station.hubs.set('local', {
    root: state,
    guard: { list: () => run ? [run] : [],
      view: (id: string) => run && run.session === id ? { wi: run.wi, step: run.step, round: run.round, session: id } : undefined,
      members: () => ({ agents: { build: a.id }, butler: '', woken: {} }), ledger: () => [] },
    tools: { takeBrief() {}, async ended() { ended++; } },
    turnLimits: () => ({ stepTimeoutMs: 5000 }), projectOf: () => 'demo',
  } as never);
  const a = await station.sessions.start(owner, { cwd: state, harness: 'pi', profile: { kind: 'step', env: { PF_STEP: 'build' } } });
  const b = await station.sessions.start(owner, { cwd: state, harness: 'claude' });
  t.after(async () => {
    await station.sessions.stop(owner, { id: a.id }).catch(() => {});
    await station.sessions.stop(owner, { id: b.id }).catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const entries = async (): Promise<Frame[]> => {
    const text = await readFile(log, 'utf8').catch(() => '');
    return text.trim() ? text.trim().split('\n').map(line => JSON.parse(line) as Frame) : [];
  };
  const activeRun = () => {
    run = { wi: 'wi1', status: 'active', awaiting: 'session', session: a.id, step: 'build', round: 1, lane: { project: 'demo' } };
    return run;
  };
  const dispatch = () => `local/wi1/build/1/${a.id}`;
  const sender = station.mailbox.local({ kind: 'agent', address: `session:${b.id}` });
  return { root, state, station, a, b, sender, entries, activeRun, dispatch, ended: () => ended };
}

async function promptsFor(entries: Frame[], pid: number): Promise<string[]> {
  return entries.filter(entry => entry.pid === pid && entry.kind === 'recv' && entry.message?.method === 'session/prompt')
    .map(entry => entry.message.params.prompt[0].text as string);
}

test('ordinary mail to an ACP Step stays pending, is picked at the boundary and becomes delivered on echo', opts, async t => {
  const h = await setup(t);
  h.activeRun();
  await h.station.sessions.deliver(owner, { id: h.a.id, text: 'brief', dispatch: h.dispatch() });
  const sent = await h.sender.send({ to: `session:${h.a.id}`, text: 'follow-on' });
  assert.equal(sent.state, 'pending');
  await eventually(async () => (await h.sender.status(sent.id)).state === 'delivered', 'delivered mail');
  await eventually(() => h.ended() === 1, 'one step end');
  const entries = await h.entries();
  const pid = entries.filter(entry => entry.kind === 'launch')[0]!.pid;
  const prompts = await promptsFor(entries, pid);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], 'brief');
  assert.ok(prompts[1]!.includes(`id=${sent.id}`));
  assert.ok(prompts[1]!.includes(`from=session:${h.b.id}`));
  assert.ok(prompts[1]!.includes('source=agent'));
  assert.ok(prompts[1]!.includes(`pf msg reply ${sent.id}`));
  assert.ok(prompts[1]!.includes('follow-on'));
  const users = h.station.sessions.history(owner, { id: h.a.id, tail: 30 }).rows
    .filter(row => row.kind === 'message' && row.message.role === 'user');
  assert.equal(users.filter(row => row.kind === 'message' && row.message.requestId === sent.id).length, 1);
  assert.equal((await h.sender.status(sent.id)).read, false);
});

test('a formal owner answer to an ACP Step keeps its exact text at the boundary', opts, async t => {
  const h = await setup(t, 150);
  const run = h.activeRun();
  await h.station.sessions.deliver(owner, { id: h.a.id, text: 'brief', dispatch: h.dispatch() });
  const scope = { hub: 'local', project: 'demo' };
  const answer = await h.station.mailbox.answer(scope, run as never, 'OWNER_ANSWER_VERBATIM', 'usr_root');
  await eventually(async () => (await h.station.mailbox.message(scope, answer.id))?.status === 'delivered', 'delivered formal answer');
  await eventually(() => h.ended() === 1, 'one step end');
  const entries = await h.entries();
  const pid = entries.filter(entry => entry.kind === 'launch')[0]!.pid;
  const prompts = await promptsFor(entries, pid);
  assert.deepEqual(prompts, ['brief', 'OWNER_ANSWER_VERBATIM']);
  assert.ok(!prompts.some(prompt => prompt.includes('local message id=')));
  const users = h.station.sessions.history(owner, { id: h.a.id, tail: 30 }).rows
    .filter(row => row.kind === 'message' && row.message.role === 'user');
  assert.equal(users.filter(row => row.kind === 'message' && row.message.requestId === answer.id).length, 1);
});

test('an immediate ACP reply continues with the resumed brief before ordinary mail', opts, async t => {
  const h = await setup(t, 0);
  const { station, state: root, a } = h;
  const scope = { hub: 'local', project: 'demo' };
  const lane = join(root, 'wi1', 'lane');
  await mkdir(lane, { recursive: true });
  await writeFile(join(lane, 'LANE.md'), 'LANE');
  const guard: Guard = new Guard({ root, hub: 'local', slots: station.slots, bus: station.bus, stepTimeoutMs: 5000,
    stop: (_, id, cause) => tools.close(id, cause), pendingwrites: { async enqueue() {} },
    sessionMessages: id => id === a.id ? [1] : [] });
  const tools = runTools({ root, hub: 'local', guard, sessions: station.sessions, mailbox: station.mailbox,
    dispatch: () => ({ env: {}, revoke() {} }) });
  station.hubs.set('local', { root, guard, tools, projectOf: () => 'demo', turnLimits: () => ({}) } as never);
  await guard.open('wi1', { project: 'demo', header: { lane: 'demo', steps: [{ id: 'build', run: 'session', brief: 'LANE.md' }] } }, {});
  const run = await guard.apply('wi1', { kind: 'step.started', step: 'build', session: a.id });
  await guard.recover();
  const answer = await station.mailbox.answer(scope, run, 'FORMAL_FIRST');
  await station.mailbox.recover();
  guard.onProgress(async active => {
    if (active.session) await h.sender.send({ to: `session:${a.id}`, text: 'ORDINARY_LAST' });
  });
  await tools.call(owner, '/agent/start', { role: 'step', wi: 'wi1', step: 'build', resume: true });
  await eventually(() => !guard.get('wi1').session, 'one step end');
  const entries = await h.entries();
  const prompts = await promptsFor(entries, entries.findLast(e => e.kind === 'launch')!.pid);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[0], 'FORMAL_FIRST');
  assert.match(prompts[1]!, /wi1 · build@2/);
  assert.match(prompts[2]!, /ORDINARY_LAST/);
  assert.equal((await station.mailbox.message(scope, answer.id))?.status, 'delivered');
  assert.deepEqual(ownerAnswers(root, 'wi1'), []);
  await guard.close();
});

test('a handoff before the ACP Step boundary sends no continuation and expires pending mail', opts, async t => {
  const h = await setup(t);
  const run = h.activeRun();
  await h.station.sessions.deliver(owner, { id: h.a.id, text: 'brief', dispatch: h.dispatch() });
  const sent = await h.sender.send({ to: `session:${h.a.id}`, text: 'late-mail' });
  assert.equal(sent.state, 'pending');
  run.awaiting = 'owner';
  await eventually(() => h.ended() === 1, 'one step end');
  const status = await h.sender.status(sent.id);
  assert.equal(status.state, 'pending');
  const entries = await h.entries();
  const pid = entries.filter(entry => entry.kind === 'launch')[0]!.pid;
  assert.deepEqual(await promptsFor(entries, pid), ['brief']);

  run.status = 'done';
  const late = await h.sender.send({ to: `session:${h.a.id}`, text: 'after-end' });
  await eventually(async () => (await h.sender.status(late.id)).state === 'failed', 'late mail failed');
  assert.equal((await h.sender.status(late.id)).reason, 'ticket-ended');
});

test('an ended ACP Step leaves ordinary mail pending in the cleanup window and records a formal answer for execution', opts, async t => {
  const h = await setup(t);
  const run = h.activeRun();
  const cellRoot = join(h.root, 'cells', 'local', 'capsules');
  h.station.bindExecutionCell('local', { root: cellRoot, guard: { list: () => [run as { wi: string }] } });
  await h.station.sessions.deliver(owner, { id: h.a.id, text: 'brief', dispatch: h.dispatch() });
  await h.station.sessions.stop(owner, { id: h.a.id });
  const ordinary = await h.sender.send({ to: `session:${h.a.id}`, text: 'cleanup-window' });
  assert.equal(ordinary.state, 'pending');
  const scope = { hub: 'local', project: 'demo' };
  const answer = await h.station.mailbox.answer(scope, run as never, 'OWNER_CLEANUP_WINDOW', 'usr_root');
  assert.equal(answer.disposition, 'failed');
  assert.equal((await h.station.mailbox.message(scope, answer.id))?.status, 'failed');
  const recorded = ownerAnswers(cellRoot, 'wi1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.text, 'OWNER_CLEANUP_WINDOW');
  assert.equal(recorded[0]?.reason, 'dispatch-ended');
});

function wire(station: any) {
  const set = station.hubs.set.bind(station.hubs);
  station.hubs.set = (profile: string, c: any) => {
    c.projects ??= { rowFor: () => undefined };
    c.memberMailbox ??= memberMailboxPort({ runs: () => c.guard.list(), members: (wi: string) => c.guard.members(wi),
      startedStep: (wi: string, id: string) => c.guard.ledger(wi).findLast((e: any) => e.change.kind === 'step.started' && e.change.session === id)?.change.step,
      butlerSession: (wi: string, project: string) => c.projects.rowFor(project, wi)?.view().sessionId, logicalButler: (project: string) => `butler:${profile}/${project}` as never });
    c.tools = { undelivered: () => false, ...c.tools };
    c.guard.onChange?.((e: any) => station.recheckTicket(profile, e.wi));
    return set(profile, c);
  };
  return station;
}
function stationServicesW(...args: Parameters<typeof stationServices>): ReturnType<typeof stationServices> { return wire(stationServices(...args)); }
