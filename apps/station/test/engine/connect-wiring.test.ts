import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { topics } from '@polyforge/events';
import { TokenRegistry } from '@polyforge/identity';
import { connect, memberMailboxPort } from '@polyforge/execution';
import { createClaudeAdapter, createPiAdapter, TaskSlots, type Adapter } from '@polyforge/session/service';
import { claudeAccounts } from '../../../../test/fixtures/claude-accounts.mts';
import { later } from '../../../../test/fixtures/teardown.ts';
import { owner, stationServices } from '../../src/services.ts';

const tick = (ms = 10) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function prepare(root: string) {
  for (const dir of ['data', 'config', 'lanes/lane']) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'config', 'config.toml'), `[hub.default]\nserver = "http://127.0.0.1:9"\n[workspace."${root}"]\nname = "ws"\nproject.demo.hub = "default"\n`, { mode: 0o600 });
}

/** An engine of one Cell whose AIHub has nothing to say. */
function engine(root: string, claudeBin = 'claude', models: string[] = []) {
  const dataDir = join(root, 'data'), configDir = join(root, 'config'), factory = join(root, 'lanes');
  const client = {
    getProjectSettings: async () => ({ settings: {}, settings_rev: 1 }),
    getWorkItem: async () => ({ id: 'wi', project: 'demo', status: 'ready' }),
    getWorkItemRaw: async () => Buffer.from('{}'),
  };
  const live = { getStepTimeout: () => 60_000_000_000n, getStallWindow: () => 0n, getDefaultModels: () => models,
    getClaudeBin: () => claudeBin, getAgentLanguage: () => 'zh', getStallWindowMs: () => 0 };
  const plan = {
    projects: () => ['demo'], workspaces: () => [root], workspaceFor: () => root, projectsOf: () => ['demo'],
    matchWorkspace: () => root,
  };
  const cfg = {
    dataDir, machineID: 'm', configPath: join(configDir, 'config.toml'), hostDataDir: join(root, 'host'),
    workflowsDir: factory, hubMaxConcurrentJobs: 2, gitRemoteBase: join(root, 'remote'), harnessRoot: '',
    operatorAgentDir: '', operatorAgentDirExplicit: false, socketPath: join(root, 's'),
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
  };
  return {
    profile: 'default', cfg, hub: client, live, plan: () => plan, core: { effectiveKey: 'fixture-key', pendingServer: '', ports: { hostPauseRefusal: () => null } },
    executionDisabled: () => false, execDisabledRefusal: () => null,
    sessionVerify: async () => ({ matches: false, status: 'ready' }),
  } as never;
}

test('connect wires member failures, directory members, ended-ticket cleanup, fixed-address project lookup, ledger step mapping and rechecks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'connect-wiring-'));
  await prepare(root);
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      return {
        async prompt(text) {
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'agent_settled' });
        },
        async deliver(text) { input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } }); },
        async abort() {}, close() {},
      };
    },
  };
  const station = stationServices({ state: join(root, 'state'), workspace: root, adapters: { pi: adapter, claude: adapter } });
  const c = engine(root);
  const rechecked = t.mock.fn();
  station.recheckTicket = (profile: string, wi: string) => { rechecked(profile, wi); };
  const expired: { hub: string; project: string; wi: string }[] = [];
  t.mock.method(station.mailbox, 'expireTicket', async (scope: { hub?: string; project?: string }, wi: string) => {
    expired.push({ hub: scope.hub ?? '', project: scope.project ?? '', wi });
  });
  const taskSlots = { setMax: () => {}, max: () => 1, snapshot: () => ({}) } as never;
  const connection = connect(c, station as never, new TokenRegistry(), taskSlots,
    { env: { HOME: root, PATH: process.env.PATH }, now: () => new Date() },
    (async () => undefined) as never);
  station.hubs.set('default', connection as never);
  t.after(async () => {
    await connection.stop().catch(() => {});
    for (const id of [...station.sessions.hosts.keys()]) await station.sessions.stop(owner, { id }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const lane = { project: 'demo', repos: [], header: { lane: 'lane', steps: [
    { id: 'work', run: 'session', brief: 'work.md' }, { id: 'beta', run: 'session', brief: 'beta.md' },
  ] } } as never;
  await connection.guard.open('wi1', lane, {});
  await connection.guard.apply('wi1', { kind: 'step.started', step: 'work', session: 's-work' });
  await connection.guard.apply('wi1', { kind: 'step.ended', session: 's-work' });

  assert.deepEqual(rechecked.mock.calls.at(-1)?.arguments, ['default', 'wi1']);
  const members = connection.guard.members('wi1');
  const directory = connection.directory();
  const execution = directory.executions?.find(row => row.wi === 'wi1');
  assert.deepEqual(execution?.members?.agents, members.agents);
  assert.equal(execution?.members?.butler, members.butler);
  assert.equal(connection.projectOf(members.agents.work!), 'demo');
  assert.equal(connection.memberMailbox.fixedStep!('s-work'), `session:${members.agents.work}`);
  assert.equal(connection.guard.ledger('wi1').some(entry => entry.change.kind === 'step.started'), true);

  const events: { kind: string; data: unknown }[] = [];
  station.bus.subscribe([topics.run('default', 'wi1')], null, event => { if (!('reset' in event)) events.push(event); });
  const session = await station.sessions.start(owner, { cwd: root, harness: 'pi' });
  assert.equal(connection.projectOf(session.id), 'demo', 'a chat belongs to the project of its workspace');
  const foreign = await station.sessions.start(owner, { cwd: root, harness: 'pi', profile: { kind: 'step', env: {} } });
  assert.equal(connection.projectOf(foreign.id), undefined, 'a step of another connection that shares the workspace');
  await connection.guard.setWoken('wi1', 'beta', { session: session.id, live: true });
  await connection.tools.ended(session.id, 'exit_other');
  await tick();
  const failed = events.find(event => event.kind === 'member.failed');
  assert.ok(failed, 'connect publishes member.failed');
  assert.equal((failed.data as { step?: string }).step, 'beta');
  assert.equal((failed.data as { reason?: string }).reason, 'exit_other');

  await connection.guard.apply('wi1', { kind: 'decision', action: 'fail', why: 'done' }, connection.guard.get('wi1'));
  await tick();
  assert.deepEqual(expired, [{ hub: 'default', project: 'demo', wi: 'wi1' }]);
});

test('a task the engine runs takes the Claude Code account in use on its host', { timeout: 60_000 }, async t => {
  const h = claudeAccounts(t);
  await prepare(h.root);
  const b = await h.add('B');
  await h.use(b);
  const adapter = createClaudeAdapter(() => h.binary, h.state);
  const station = stationServices({ state: h.state, workspace: h.root, adapters: { pi: createPiAdapter(), claude: adapter } });
  const connection = connect(engine(h.root, h.binary, ['claude:fixture']), station as never, new TokenRegistry(), new TaskSlots(station.slots),
    { env: { HOME: h.home, PATH: process.env.PATH } }, (async () => undefined) as never);
  later(t, () => connection.stop());
  const { id } = await connection.tasks.spawn({ project: 'demo', prompt: 'look around' });
  const over = async () => { const task = await connection.tasks.show(id); return task.state === 'running' ? undefined : task; };
  let task = await over();
  for (const end = Date.now() + 20_000; !task && Date.now() < end; task = await over()) await tick();
  assert.equal(task?.error ?? '', '');
  assert.deepEqual(h.prompts().map(([, signIn]) => signIn), ['login of B']);
  assert.equal(h.starts()[0]!.configDir, h.dir(b));
});

test('connect member mailbox maps woken and current step sessions to fixed addresses', () => {
  const members = { agents: { alpha: '0faf1898-ea66-41bb-8a09-6fa48381bdee' }, butler: '3faf1898-ea66-41bb-8a09-6fa48381bdee', woken: {} };
  const port = memberMailboxPort({
    runs: () => [{ wi: 'w', lane: { project: 'demo' }, step: 'alpha', session: 'ses-a', status: 'active', awaiting: 'session', round: 1 } as never],
    members: () => members,
    startedStep: (wi, session) => session === 'ses-old' ? 'alpha' : undefined,
    butlerSession: () => 'butler-session',
    logicalButler: project => `butler:default/${project}`,
  });
  assert.equal(port.fixedStep!('ses-a'), `session:${members.agents.alpha}`);
  assert.equal(port.fixedStep!('ses-old'), `session:${members.agents.alpha}`);
  assert.deepEqual(port.resolve!(`session:${members.agents.alpha}`), { kind: 'step', wi: 'w', session: 'session:ses-a' });
});
