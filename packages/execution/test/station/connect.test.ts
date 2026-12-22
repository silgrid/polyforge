import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { PfError } from '@polyforge/kernel';
import { TokenRegistry } from '@polyforge/identity';
import { Slots, connect, pollMail, type MailState } from '../../src/index.ts';

const T = { timeout: 10_000 };
const machine = (id: string) => ({ id, name: id } as never);
const auth403 = () => new PfError('AUTH-403', 'forbidden');
const boom = () => new Error('hub unreachable');

function harness(options: {
  list?: () => Promise<{ machines?: ReturnType<typeof machine>[] }>;
  projects?: string[];
}) {
  const state: MailState = { machines: [], nonAdmin: false };
  const logs: string[] = [];
  const polled: string[] = [];
  let listed = 0;
  const run = () => pollMail(state, {
    listMachines: async () => { listed++; return options.list ? options.list() : { machines: [] }; },
    projects: () => options.projects ?? ['alpha', 'beta'],
    poll: async project => { polled.push(project); },
    log: line => { logs.push(line); },
  });
  return { state, logs, polled, run, listed: () => listed };
}

test('AUTH-403 remembers a non-admin connection and keeps polling mailboxes', T, async () => {
  const h = harness({ list: async () => { throw auth403(); } });
  await h.run();
  await h.run();
  assert.equal(h.listed(), 1);
  assert.deepEqual(h.state.machines, []);
  assert.equal(h.state.nonAdmin, true);
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0], /此连接不是 AIHub 管理员，跨机器消息不可用/);
  assert.deepEqual(h.polled, ['alpha', 'beta', 'alpha', 'beta']);
});

test('other listMachines errors are logged every round and polling continues', T, async () => {
  const h = harness({ list: async () => { throw boom(); } });
  await h.run();
  await h.run();
  assert.equal(h.listed(), 2);
  assert.equal(h.logs.length, 2);
  assert.equal(h.logs[0], 'hub unreachable');
  assert.deepEqual(h.polled, ['alpha', 'beta', 'alpha', 'beta']);
});

test('a successful listMachines updates machines and polling continues', T, async () => {
  const h = harness({ list: async () => ({ machines: [machine('m1'), machine('m2')] }) });
  await h.run();
  assert.deepEqual(h.state.machines.map(m => m.id), ['m1', 'm2']);
  assert.deepEqual(h.logs, []);
  assert.deepEqual(h.polled, ['alpha', 'beta']);
});

test('connect marks a no-closing-session run wrapping before its follow-ups, and a later park still asks the owner', T, async t => {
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
    deadlineCause: () => undefined,
    progress: () => undefined,
    start: async () => { throw Error('no sessions in this fixture'); },
    resume: async () => { throw Error('no sessions in this fixture'); },
    deliver: async () => {},
    stop: async () => {},
  };
  const sent: string[] = [];
  const station = {
    bus, sessions, slots: new Slots({ job: 1, task: 1, heavy: 1 }, bus), log: () => {},
    mailbox: {
      async expireTicket() {}, async recover() {}, async poll() {}, async questions() { return []; },
      ownerMessage: () => undefined,
      for: () => ({ async send(_from: string, to: string, { text }: { text: string }) { sent.push(`${to} ${text}`); return { id: 'm' }; } }),
    },
    sources: { submitted() {}, progress() {} },
    recheckTicket() {}, disabled: () => false, threshold: () => 0,
    available: async () => true,
  };
  const calls: string[] = [];
  let wrapping = false;
  const client = {
    getProjectSettings: async () => ({ settings: {}, settings_rev: 1 }),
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
  const wi = 'wi1';
  const capsule = join(dataDir, 'capsules', wi);
  await mkdir(join(capsule, 'artifacts', 'wrap'), { recursive: true });
  await mkdir(join(dataDir, 'capsules', '.claims'), { recursive: true });
  await writeFile(join(dataDir, 'capsules', '.claims', wi), JSON.stringify({ session: 'sess-1', project: 'demo' }));
  await writeFile(join(capsule, 'artifacts', 'wrap.md'), 'closed by the ticket butler\n');
  await writeFile(join(capsule, 'artifacts', 'wrap', 'wrap.json'), JSON.stringify({ followups: [{ title: 'remember' }] }));
  for (const dir of [join(root, 'remote', `${wi}.git`), join(dataDir, 'git', `${wi}.git`)]) execFileSync('git', ['init', '-q', '--bare', dir]);
  await connection.guard.open(wi, { project: 'demo', repos: [], header: { lane: 'lane', steps: [{ id: 'build', run: 'session', brief: 'build.md' }] } } as never, {});
  const result = await connection.tools.call({ kind: 'butler' }, '/run/wrap', { wi });
  assert.equal(calls[0], `sessionEnd ${wi} wrapping`);
  assert.ok(calls.indexOf(`sessionEnd ${wi} wrapping`) < calls.indexOf(`followup ${wi} remember`));
  assert.deepEqual((result as { followups: string[] }).followups, ['f1']);
  const decide = (decision: object) => {
    const { step, round } = connection.guard.get(wi);
    return connection.tools.call({ kind: 'butler' }, '/run/decide', { wi, why: 'why', expect: { step, round }, ...decision } as never);
  };
  await decide({ action: 'accept' });
  await decide({ action: 'rework', target: 'build', note: 'missing' });
  await decide({ action: 'park', question: 'A or B?' });
  assert.equal(connection.guard.get(wi).status, 'needs_owner');
  assert.ok(sent.includes('owner A or B?'));
});
