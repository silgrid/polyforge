import { execFileSync } from 'node:child_process';
import type { TestContext } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBus } from '@polyforge/events';
import { TokenRegistry } from '@polyforge/identity';
import { formatLane } from '@polyforge/workflow';
import { contentHash } from '@polyforge/workflow/host';
import { Slots, connect } from '../../src/index.ts';

/** A connection beside a fake AIHub client; own replaces parts of its station. */
export async function connected(t: TestContext, client: object, own: (root: string) => object = () => ({})) {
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
    store: { history: () => ({ messages: [] }), sessions: new Map() }, butlerPublic: () => false,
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
    available: async () => true, ...own(root),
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
  const c = { profile: 'default', cfg, hub: client, live, plan: () => plan, core: { effectiveKey: 'fixture-key', pendingServer: '', ports: { hostPauseRefusal: () => null } }, executionDisabled: () => false,
    execDisabledRefusal: () => null, sessionVerify: async () => ({ matches: false, status: 'ready' }) } as never;
  const taskSlots = { setMax: () => {}, max: () => 1, snapshot: () => ({}) } as never;
  const connection = connect(c, station as never, new TokenRegistry(), taskSlots,
    { env: { HOME: root, PATH: process.env.PATH }, now: () => new Date() });
  t.after(async () => {
    await connection.stop().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  async function ticket(wi: string, step?: string) {
    const capsule = join(dataDir, 'capsules', wi);
    const files = step && { 'LANE.md': formatLane({ format: 1, lane: 'lane', summary: 'fixture', steps: [{ id: step, run: 'session', brief: `${step}.md` }] }, 'body'), [`${step}.md`]: 'step' };
    if (files) await mkdir(join(capsule, 'lane'), { recursive: true });
    for (const [name, text] of Object.entries(files || {})) await writeFile(join(capsule, 'lane', name), text);
    await mkdir(join(capsule, 'artifacts'), { recursive: true });
    await mkdir(join(dataDir, 'capsules', '.claims'), { recursive: true });
    await writeFile(join(dataDir, 'capsules', '.claims', wi), JSON.stringify({ session: 'sess-1', project: 'demo',
      ...(files && { pin: { source: 'factory', name: 'lane', version: 1, hash: contentHash(files) } }) }));
    for (const dir of [join(root, 'remote', `${wi}.git`), join(dataDir, 'git', `${wi}.git`)]) execFileSync('git', ['init', '-q', '--bare', '-b', 'main', dir]);
    for (const [key, value] of [['user.name', 'fixture'], ['user.email', 'fixture@example.invalid']]) execFileSync('git', ['config', '--file', join(dataDir, 'git', `${wi}.git`, 'config'), key!, value!]);
    return capsule;
  }
  return { root, connection, sent, logs, ticket };
}
