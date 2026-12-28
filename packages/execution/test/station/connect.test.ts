import { execFileSync } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timersPromises, { setTimeout as sleep } from 'node:timers/promises';
import { createBus } from '@polyforge/events';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { TokenRegistry } from '@polyforge/identity';
import { Slots, connect, type Change, type RunSummary } from '../../src/index.ts';
import { localRunFacts } from '../../src/station/card-facts.ts';
import { inboxLoop } from '../../src/station/watch.ts';

const T = { timeout: 30_000 };
test('one long poll brings queries and letters: the queries are answered first, what it asks for is asked again each round', T, async () => {
  const stop = new AbortController();
  const said: string[] = [], logs: string[] = [];
  let faces = 'queries', round = 0, starting = true;
  const loop = inboxLoop({
    async inbox(asked, waitMs) {
      said.push(`${asked} ${waitMs}`);
      if (++round === 4) stop.abort();
      return { queries: round === 2 ? [{ id: 'q_1', kind: 'artifact', work_item: 'wi_1', artifact_path: '/x' }] : [], messages: round > 1 ? [{ id: 'msg_1' } as never] : [] };
    },
    async answerQuery(id) { said.push(`answered ${id}`); },
  }, 'm-1', '/nonexistent', { get() { throw new Error('no run'); } } as never, stop.signal, line => logs.push(line), {
    faces: () => faces,
    starting: () => starting,
    async receive({ messages }) {
      said.push(`letters ${messages!.length}`);
      faces = 'queries,messages';
      starting = false;
      if (round === 2) throw new Error('disk full');
    },
    async sync() { said.push('sync'); },
  });
  const began = Date.now();
  await loop;
  // Until the letters' half is up a round is short, so the first letters do not wait a whole one out.
  assert.deepEqual(said, ['queries 1000', 'letters 0', 'sync', 'queries,messages 25000', 'answered q_1', 'letters 1',
    'queries,messages 25000', 'letters 1', 'sync', 'queries,messages 25000']);
  assert.deepEqual(logs, ['disk full']);
  assert.ok(Date.now() - began >= 900, 'a letter that could not be kept is asked for again a second later');
});

test('连不上 AIHub 只写一次日志: one line when the connection is lost, one when it is back, retried every second', T, async t => {
  const stop = new AbortController();
  const logs: string[] = [], waits: unknown[] = [];
  let round = 0;
  const timers = t.mock.method(timersPromises, 'setTimeout', async (ms: number) => { waits.push(ms); });
  syncBuiltinESMExports();
  t.after(() => { timers.mock.restore(); syncBuiltinESMExports(); });
  await inboxLoop({
    async inbox() {
      if (++round === 12) stop.abort();
      if (round !== 11) throw new Error(round > 5 ? 'AUTH-401: key revoked' : 'fetch failed: ECONNREFUSED');
      return { queries: [], messages: [] };
    },
    async answerQuery() {},
  }, 'm-1', '/nonexistent', {} as never, stop.signal, line => logs.push(line));
  assert.deepEqual(logs, ['fetch failed: ECONNREFUSED', 'AUTH-401: key revoked', 'AIHub 连上了', 'AUTH-401: key revoked']);
  assert.deepEqual(waits, Array(11).fill(1000));
});

/** One Cell's engine connection over a fake hub client and a temporary data directory. */
async function connected(t: TestContext, client: object) {
  const root = await mkdtemp(join(tmpdir(), 'connect-wrap-'));
  const dataDir = join(root, 'data');
  const configDir = join(root, 'config');
  const factory = join(root, 'lanes');
  await mkdir(dataDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(join(factory, 'lane'), { recursive: true });
  await writeFile(join(configDir, 'config.toml'), `[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
  const bus = createBus();
  const sessions = {
    store: { history: () => ({ messages: [] }), sessions: new Map() },
    deadlineCause: () => undefined, quotaUntil: () => undefined, heldMs: () => 0,
    progress: () => undefined,
    start: async () => { throw Error('no sessions in this fixture'); },
    resume: async () => { throw Error('no sessions in this fixture'); },
    deliver: async () => {},
    stop: async () => {},
  };
  const sent: string[] = [], logs: string[] = [];
  const station = {
    bus, sessions, slots: new Slots({ job: 1, task: 1, heavy: 1 }, bus), log: (line: string) => { logs.push(line); },
    mailbox: {
      async expireTicket() {}, async handOver() {}, async recover() {}, async poll() {}, async questions() { return []; },
      ownerMessage: () => undefined, async answer() { return { id: 'a' }; },
      for: () => ({ async send(_from: string, to: string, { text }: { text: string }) { sent.push(`${to} ${text}`); return { id: 'm' }; } }),
    },
    sources: { submitted() {}, progress() {} },
    recheckTicket() {}, disabled: () => false, threshold: () => 0,
    available: async () => true, piExecutable: () => undefined,
  };
  const live = { getStepTimeout: () => 60_000_000_000n, getStallWindow: () => 0n, getDefaultModels: () => [],
    getClaudeBin: () => 'claude', getAgentLanguage: () => 'zh', getStallWindowMs: () => 0 };
  const plan = { projects: () => ['demo'], workspaces: () => [root], workspaceFor: () => root, projectsOf: () => ['demo'], matchWorkspace: () => root };
  const cfg = {
    dataDir, machineID: 'm', configPath: join(configDir, 'config.toml'), hostDataDir: join(root, 'host'),
    workflowsDir: factory, hubMaxConcurrentJobs: 2, gitRemoteBase: join(root, 'remote'), harnessRoot: '',
    operatorAgentDir: '', operatorAgentDirExplicit: false, socketPath: join(root, 's'),
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
  };
  const c = { profile: 'default', cfg, hub: client, live, plan: () => plan, core: {}, executionDisabled: () => false,
    execDisabledRefusal: () => null, sessionVerify: async () => ({ matches: false, status: 'ready' }) } as never;
  const taskSlots = { setMax: () => {}, max: () => 1, snapshot: () => ({}) } as never;
  const connection = connect(c, station as never, new TokenRegistry(), taskSlots,
    { env: { HOME: root, PATH: process.env.PATH }, now: () => new Date() }, (async () => undefined) as never);
  t.after(async () => {
    await connection.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  /** Its capsule's git is ready to publish. */
  async function ticket(wi: string) {
    const capsule = join(dataDir, 'capsules', wi);
    await mkdir(join(capsule, 'artifacts'), { recursive: true });
    await mkdir(join(dataDir, 'capsules', '.claims'), { recursive: true });
    await writeFile(join(dataDir, 'capsules', '.claims', wi), JSON.stringify({ session: 'sess-1', project: 'demo' }));
    for (const dir of [join(root, 'remote', `${wi}.git`), join(dataDir, 'git', `${wi}.git`)]) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir]);
    for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@example.invalid']]) execFileSync('git', ['config', '--file', join(dataDir, 'git', `${wi}.git`, 'config'), key!, value!]);
    return capsule;
  }
  return { root, connection, sent, logs, ticket };
}

test('connect marks a no-closing-session run wrapping before its follow-ups, and a later park still asks the owner', T, async t => {
  const calls: string[] = [];
  let wrapping = false;
  const client = {
    getWorkItem: async () => ({ id: 'wi', project: 'demo', status: 'running' }),
    getWorkItemRaw: async () => Buffer.from('{}'),
    async sessionEnd(wi: string, body: { status: string }) {
      calls.push(`sessionEnd ${wi} ${body.status}`);
      // The hub pauses a running work item only.
      if (body.status === 'paused' && wrapping) throw Error('ILLEGAL_TRANSITION');
      wrapping = body.status === 'wrapping';
    },
    async sessionVerify() { return { matches: true, status: wrapping ? 'wrapping' : 'running', clean_pause: false }; },
    async stepAddFollowup(wi: string, input: { title: string }) {
      calls.push(`followup ${wi} ${input.title}`);
      if (!wrapping) throw Error('not wrapping');
      return { followup: { id: 'f1', state: 'unclaimed', occurrences: 1, title: input.title } };
    },
    async followups() { return { followups: [] }; },
    async searchMemories() { return '{"items":[]}'; },
    async writeAttrs(_wi: string, input: { key: string }) { calls.push(`attrs ${input.key}`); },
    async listWorkItems() { return []; },
  };
  const { connection, sent, ticket } = await connected(t, client);
  const wi = 'wi1';
  const capsule = await ticket(wi);
  await mkdir(join(capsule, 'artifacts', 'wrap'));
  await writeFile(join(capsule, 'artifacts', 'wrap.md'), 'closed by the ticket butler\n');
  await writeFile(join(capsule, 'artifacts', 'wrap', 'wrap.json'), JSON.stringify({ followups: [{ title: 'remember' }] }));
  await connection.guard.open(wi, { project: 'demo', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
  const result = await connection.tools.call({ kind: 'butler' }, '/run/wrap', { wi });
  assert.equal(calls[0], `sessionEnd ${wi} wrapping`);
  assert.ok(calls.indexOf(`sessionEnd ${wi} wrapping`) < calls.indexOf(`followup ${wi} remember`));
  assert.deepEqual((result as { followups: string[] }).followups, ['f1']);
  const decide = (decision: object) => {
    const { step, round } = connection.guard.get(wi);
    return connection.tools.call({ kind: 'butler' }, '/run/decide', { wi, why: 'why', expect: { step, round }, ...decision } as never);
  };
  await decide({ action: 'rework', target: 'build' });
  await decide({ action: 'park', question: 'A or B?' });
  assert.equal(connection.guard.get(wi).status, 'needs_owner');
  assert.ok(sent.includes('owner A or B?'));
});

async function until(done: () => boolean, what: string) {
  for (const end = Date.now() + 20_000; !done(); await sleep(10)) assert.ok(Date.now() < end, what);
}

/** Opens tickets that each have one pushed repository clone, over a hub that can refuse to close them. */
async function closing(t: TestContext) {
  const closes: string[] = [];
  const summaries: RunSummary[] = [];
  const hub = { refuse: undefined as Error | undefined, refused: [] as string[], refuseSummary: false, ended: '', atDone: () => {} };
  const { root, connection, logs, ticket } = await connected(t, {
    getWorkItem: async (wi: string) => ({ id: wi, project: 'demo', status: 'running' }),
    getWorkItemRaw: async (wi: string) => Buffer.from(JSON.stringify({ id: wi, project: 'demo', slug: wi })),
    async sessionEnd(wi: string, { status }: { status: string }) {
      if (status === 'done') hub.atDone();
      if (hub.refuse && ['done', 'failed', 'parked'].includes(status)) {
        hub.refused.push(wi);
        throw hub.refuse;
      }
      closes.push(`${wi} ${status}`);
    },
    async sessionVerify() { return { matches: !hub.ended, status: hub.ended || 'running', clean_pause: false }; },
    async workItemNotes() { return { notes: [] }; },
    async writeRunSummary(wi: string, summary: RunSummary) {
      if (hub.refuseSummary) throw Error('no summaries today');
      if (['parked', 'failed', 'done'].some(end => closes.includes(`${wi} ${end}`))) throw Error('the session has ended');
      summaries.push(summary);
    },
    async searchMemories() { return '{"items":[]}'; },
    async writeAttrs() {},
    async listWorkItems() { return []; },
  });
  const written = () => logs.filter(line => line.includes('repos/'));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, stdio: 'pipe' });
  const source = join(root, 'source');
  git(root, 'init', '-q', '-b', 'main', source);
  git(source, 'commit', '-q', '--allow-empty', '-m', 'base');
  async function open(wi: string) {
    const capsule = await ticket(wi), repo = join(capsule, 'repos', 'app');
    git(root, 'clone', '-q', source, repo);
    git(join(root, 'remote', `${wi}.git`), 'config', 'receive.shallowUpdate', 'true');
    const gitDir = join(root, 'data', 'git', `${wi}.git`);
    git(gitDir, 'config', 'core.bare', 'false');
    await writeFile(join(capsule, '.git'), `gitdir: ${gitDir}\n`);
    await writeFile(join(capsule, '.gitignore'), '/repos/\n');
    await mkdir(join(capsule, 'lane'));
    await mkdir(join(capsule, 'session'));
    await writeFile(join(capsule, 'capsule.json'), JSON.stringify({ work_item_id: wi, project: 'demo' }));
    for (const name of ['handoffs.jsonl', 'evidence.jsonl', 'artifacts/plan.md', 'session/s.jsonl', 'lane/LANE.md', 'lane/build.md']) await writeFile(join(capsule, name), '');
    await connection.guard.open(wi, { project: 'demo', repos: [{ name: 'app', dir: repo, branch: 'main', target: 'main', base: '' }], lane_pin: { source: 'factory', name: 'lane', version: 0, hash: 'x' },
      header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
    return { wi, capsule, repo, repos: join(capsule, 'repos') };
  }
  const end = (wi: string, action: 'done' | 'fail', why = 'why') =>
    connection.guard.apply(wi, { kind: 'decision', action, why }, connection.guard.get(wi));
  return { connection, written, logs, closes, summaries, hub, git, open, end };
}

test("a done ticket's repositories go once AIHub has closed it", T, async t => {
  const { connection, written, closes, hub, open, end } = await closing(t);
  const { wi, capsule, repos, repo } = await open('wi1');
  hub.refuse = Error('AIHub is away');
  hub.atDone = () => assert.ok(existsSync(join(repo, '.git')), 'the clone is there until AIHub has the close');
  await assert.rejects(end(wi, 'done'), /away/);
  await sleep(300);
  assert.ok(existsSync(join(repo, '.git')));
  hub.refuse = undefined;
  const ledger = await readFile(join(capsule, 'ledger.jsonl'), 'utf8');
  await connection.recover();
  assert.equal(closes.at(-1), `${wi} done`);
  await until(() => !existsSync(repos), 'the clones never went');
  for (const name of ['handoffs.jsonl', 'evidence.jsonl', 'artifacts/plan.md', 'session/s.jsonl']) assert.ok(existsSync(join(capsule, name)), name);
  assert.equal(await readFile(join(capsule, 'ledger.jsonl'), 'utf8'), ledger);
  const show = await connection.tools.call({ kind: 'user' }, '/run/show', { wi });
  assert.deepEqual([show.status, show.heads], ['done', {}]);
  assert.deepEqual(written(), []);
});

test('a stop that AIHub did not take is sent again by itself until it answers', T, async t => {
  const { connection, closes, hub, open, end } = await closing(t);
  const claimed = () => ['wi1', 'wi2'].filter(wi => connection.claims.sessionID(wi));
  hub.refuse = new AihubTransportError('AIHub is away');
  for (const [wi, action, status] of [['wi1', 'done', 'done'], ['wi2', 'fail', 'fail']] as const) {
    await open(wi);
    assert.equal((await end(wi, action, 'env: the test key is missing')).status, status);
  }
  assert.deepEqual(claimed(), ['wi1', 'wi2']);
  // Back, but not well yet.
  hub.refuse = new AihubError('CORE-503', 'starting');
  await until(() => hub.refused.length === 4, 'AIHub was not told again');
  hub.refuse = undefined;
  await until(() => !claimed().length, 'the claims stayed');
  assert.deepEqual(closes.filter(row => !row.endsWith('wrapping')).sort(), ['wi1 done', 'wi2 failed']);
});

test('a stop that AIHub refuses says why and is not sent again', T, async t => {
  const { hub, open, end } = await closing(t);
  await open('wi1');
  await open('wi2');
  hub.refuse = new AihubError('CORE-403', 'the session is not yours');
  await assert.rejects(end('wi1', 'done'), /the session is not yours/);
  // One that is sent again after the same wait.
  hub.refuse = new AihubTransportError('AIHub is away');
  await end('wi2', 'done');
  await until(() => hub.refused.length > 2, 'AIHub was not told again');
  assert.deepEqual(hub.refused, ['wi1', 'wi2', 'wi2']);
});

test('a close whose answer was lost is no ticket taken by another host', T, async t => {
  const { connection, hub, open, end } = await closing(t);
  for (const [wi, action, ended] of [['wi1', 'done', 'done'], ['wi2', 'fail', 'failed']] as const) {
    const { capsule } = await open(wi);
    hub.refuse = new AihubTransportError('the answer was lost');
    await end(wi, action);
    hub.ended = ended;
    await connection.verify();
    assert.deepEqual([connection.claims.sessionID(wi), existsSync(capsule), connection.guard.get(wi).status], [undefined, true, action]);
    hub.ended = '';
  }
});

test('unpushed work keeps the repositories of a done ticket and a failed ticket keeps its own', T, async t => {
  const { written, closes, git, open, end } = await closing(t);
  const ahead = await open('wi1'), failed = await open('wi2'), pushed = await open('wi3');
  git(ahead.repo, 'commit', '-q', '--allow-empty', '-m', 'work');
  for (const [{ wi }, how] of [[ahead, 'done'], [failed, 'fail'], [pushed, 'done']] as const) await end(wi, how);
  assert.deepEqual(closes.filter(row => !row.endsWith('wrapping')), ['wi1 done', 'wi2 failed', 'wi3 done']);
  await until(() => !existsSync(pushed.repos) && written().length > 0, 'the pushed clones stayed, or nothing was written');
  assert.equal(written().length, 1);
  assert.match(written()[0]!, /wi1: repos\/ kept: app: commits on no remote-tracking ref/);
  for (const { repo } of [ahead, failed]) assert.ok(existsSync(join(repo, '.git')));
});

test('a failed removal neither fails the close nor the start', T, async t => {
  const { connection, written, closes, open, end } = await closing(t);
  const { wi, repos, repo } = await open('wi1');
  // The clone cannot take the name of a directory that is in use.
  await mkdir(join(repos, '.app.removed', 'busy'), { recursive: true });
  assert.equal((await end(wi, 'done')).status, 'done');
  assert.equal(closes.at(-1), `${wi} done`);
  assert.equal(connection.claims.sessionID(wi), undefined);
  await until(() => written().length === 1, 'the failure was not logged');
  await connection.recover();
  await until(() => written().length === 2, 'the start did not try again');
  for (const line of written()) assert.match(line, /wi1: repos\/ not removed: .*rename/);
  assert.ok(existsSync(repo));
  await rm(join(repos, '.app.removed'), { recursive: true });
  await connection.recover();
  await until(() => !existsSync(repos), 'the next start did not remove them');
});

test('a failed ticket leaves a run summary with its reason', T, async t => {
  const { closes, summaries, open, end } = await closing(t);
  await open('wi2');
  await end('wi2', 'fail', 'the plan does not hold');
  assert.deepEqual(closes, ['wi2 failed']);
  assert.deepEqual(summaries.map(s => [s.work_item.id, s.outcome]), [
    ['wi2', { status: 'failed', reason: 'the plan does not hold', reason_kind: 'other' }],
  ]);
});

test('a summary that cannot be written holds back no stop', T, async t => {
  const { connection, closes, logs, hub, open, end } = await closing(t);
  hub.refuseSummary = true;
  await open('wi2');
  await end('wi2', 'fail');
  assert.deepEqual(closes, ['wi2 failed']);
  assert.equal(connection.claims.sessionID('wi2'), undefined);
  assert.ok(logs.includes('Run summary of wi2: no summaries today'));
});

test("a run's live row counts the starts of its step, not the run's turns", T, async t => {
  const { connection: { guard, activityRows } } = await connected(t, {});
  const wi = 'wi1', started = { kind: 'step.started', step: 'build', session: 's1' } as const;
  await guard.open(wi, { project: 'demo', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
  await guard.apply(wi, started);
  await guard.apply(wi, { kind: 'step.handed_off', session: 's1' });
  await guard.apply(wi, { kind: 'decision', action: 'next', target: 'build', why: 'again' }, guard.get(wi));
  await guard.apply(wi, started);
  assert.deepEqual(activityRows().map(({ step, round }) => [step, round]), [['build', 2]]);
  assert.equal(guard.get(wi).round, 3);
});

/** Tickets whose hub status is what this host last told it, over an AIHub that can go away. */
async function held(t: TestContext) {
  const hub = { status: 'running', clean: false, away: false, calls: [] as string[], onVerify: () => {} };
  const { connection, sent, logs, ticket } = await connected(t, {
    getWorkItem: async (wi: string) => ({ id: wi, project: 'demo', status: hub.status }),
    getWorkItemRaw: async (wi: string) => Buffer.from(JSON.stringify({ id: wi, project: 'demo', slug: wi })),
    async sessionEnd(_wi: string, body: { status: string; clean_pause?: boolean }) {
      hub.calls.push(body.status);
      hub.status = body.status;
      hub.clean = body.clean_pause === true;
    },
    async sessionVerify() {
      if (hub.away) throw Error('AIHub is away');
      const { status, clean } = hub;
      hub.onVerify();
      return { matches: true, status, clean_pause: clean };
    },
    async sessionAttach() { hub.calls.push('attach'); hub.status = 'running'; },
    async patchWorkItem() {},
    async workItemNotes() { return { notes: [] }; }, async writeRunSummary() {},
    async writeAttrs() {}, async listWorkItems() { return []; },
  });
  const { guard, tools } = connection;
  async function open(wi: string, ...changes: Change[]) {
    await ticket(wi);
    await guard.open(wi, { project: 'demo', repos: [], lane_pin: { source: 'factory', name: 'lane', version: 0, hash: 'x' },
      header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
    for (const change of changes) await guard.apply(wi, change, guard.get(wi));
  }
  const park = (wi: string, why: string, question?: string) => tools.call({ kind: 'butler' }, '/run/decide',
    { wi, action: 'park', why, expect: guard.get(wi), ...(question !== undefined && { question }) });
  return { connection, guard, tools, hub, sent, logs, open, park };
}
const crashed: Change[] = [{ kind: 'step.started', step: 'build', session: 's' }, { kind: 'step.ended', session: 's', cause: 'exit_other' }];

test('a butler that asks after its step crashed keeps the claim', T, async t => {
  const { connection, guard, hub, sent, open, park } = await held(t);
  const claim = (wi: string) => connection.claims.sessionID(wi);
  await open('wi1', ...crashed);
  await park('wi1', '跑了两次都退出', '要不要再跑一次？');
  assert.deepEqual([sent, hub.calls, claim('wi1')], [['owner 要不要再跑一次？'], ['paused'], 'sess-1']);
  await connection.answer(guard.get('wi1'), '再跑一次', undefined);
  assert.deepEqual([guard.get('wi1').status, hub.calls], ['active', ['paused', 'attach']]);
  hub.calls = [];
  await open('wi2', ...crashed);
  await guard.apply('wi2', { kind: 'decision', action: 'park', why: 'stuck: 叫醒过一次，仍没有进展' }, guard.get('wi2'));
  assert.deepEqual([hub.calls, claim('wi2')], [['paused'], 'sess-1']);
});

test('a paused ticket goes on only once AIHub has released its session', T, async t => {
  const { connection, guard, hub, open } = await held(t);
  await open('wi1', ...crashed);
  await guard.apply('wi1', { kind: 'decision', action: 'park', why: 'owner 暂停' }, guard.get('wi1'));
  assert.equal(hub.clean, true);
  await assert.rejects(connection.resumePaused('wi1'), { code: 'DAEMON-409', detail: 'The paused session has not been released for resume' });
  assert.deepEqual([guard.get('wi1').status, hub.calls], ['needs_owner', ['paused']]);
  hub.clean = false;
  assert.deepEqual(await connection.resumePaused('wi1'), { resumed: true, work_item_id: 'wi1', outcome: 'attached' });
  assert.deepEqual([guard.get('wi1').status, hub.calls], ['active', ['paused', 'attach']]);
});

test('a ticket whose project has no workspace here is stopped, and AIHub is told parked and why', T, async t => {
  const ends: unknown[] = [];
  const { connection: { guard, recover }, ticket } = await connected(t, {
    async sessionEnd(wi: string, body: object) { ends.push([wi, body]); },
    async sessionVerify() { return { matches: true, status: 'running' }; },
    getWorkItem: async (id: string) => ({ id, status: 'running' }),
    async workItemNotes() { return { notes: [] }; }, async writeAttrs() {}, async listWorkItems() { return []; },
  });
  const lane = join(await ticket('wi1'), 'lane');
  await mkdir(lane);
  for (const name of ['LANE.md', 'build.md']) await writeFile(join(lane, name), '');
  await guard.open('wi1', { project: 'gone', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
  await recover();
  assert.equal(guard.get('wi1').status, 'needs_owner');
  assert.deepEqual(ends[0], ['wi1', { session_id: 'sess-1', status: 'parked', note: 'Project gone is not mapped on this machine' }]);
});

test('a run resumed while AIHub is away takes its session back by itself', T, async t => {
  const { connection, guard, tools, hub, logs, open } = await held(t);
  const stop = (why: string): Change => ({ kind: 'decision', action: 'park', why });
  const attached = () => hub.calls.filter(call => call === 'attach').length;
  await open('wi1', stop('等一下'));
  assert.deepEqual(hub.calls, ['paused']);
  hub.away = true;
  assert.equal((await tools.resume('wi1')).status, 'active');
  assert.ok(logs.includes('Session of wi1: AIHub is away'));
  assert.equal(attached(), 0);
  hub.away = false;
  for (let i = 0; i < 2; i++) await connection.verify();
  assert.deepEqual([hub.status, attached()], ['running', 1]);
  // Stopped again, it is left alone, also when the owner's pause comes while the check asks AIHub.
  await guard.apply('wi1', stop('owner 暂停'), guard.get('wi1'));
  await connection.verify();
  assert.deepEqual([hub.status, attached()], ['paused', 1]);
  hub.away = true;
  await tools.resume('wi1');
  hub.away = false;
  hub.clean = false;
  let pausing: Promise<unknown> | undefined;
  hub.onVerify = () => { pausing ??= guard.apply('wi1', stop('owner 暂停'), guard.get('wi1')); };
  await connection.verify();
  await pausing;
  assert.deepEqual([guard.get('wi1').status, hub.status, attached()], ['needs_owner', 'paused', 1]);
});
