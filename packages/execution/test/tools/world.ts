import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Guard, Slots, runTools, type ToolForge, type ToolOptions } from '@polyforge/execution';
import { type LaneHeader, type LanePin } from '@polyforge/contract';
import { contentHash, formatLane, workflow } from '@polyforge/workflow/host';

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
export function save(root: string, path: string, content: string) {
  const file = join(root, path);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
}
export function commit(dir: string, title = 'fixture') {
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', title);
  return git(dir, 'rev-parse', 'HEAD');
}
export function forge() {
  let published = '';
  let merged = '';
  let merges = 0;
  const titles: string[] = [];
  const service: ToolForge = {
    async inspect() { return { published, merged, head: published }; },
    async publish({ head, title }) { published = head; titles.push(title); return 'pr'; },
    async merge({ head }) { merges++; merged = head; return { commit: head }; },
    async record() {},
    async clean() {},
  };
  return { service, merges: () => merges, titles };
}
export function world(t: { after(cleanup: () => void): void }, header: LaneHeader, more: Partial<ToolOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-tools-'));
  t.after(() => rmSync(root, { recursive: true }));
  const remote = join(root, 'remote');
  mkdirSync(remote);
  git(remote, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name','Test'], ['user.email','test@example.invalid']]) {
    git(remote, 'config', k, v);
  }
  save(remote, 'one', 'first\n');
  const base = commit(remote);
  const wi = 'W1', hub = 'test';
  const events: string[] = [];
  let stopSession: (id: string, cause?: string) => void | Promise<void> = () => {};
  const guard = new Guard({ root: join(root, 'runs'), hub,
    bus: { publish(_topic, kind) { events.push(kind); } }, slots: new Slots({ job: 2, task: 1, heavy: 1 }),
    stepTimeoutMs: 5000, stop: async (_, id, cause) => { await stopSession(id, cause); }, pendingwrites: { async enqueue() {} }, sessionMessages: () => [1],
    landing: { branch: () => 'main', client: {
      async acquireLease() { return { status: 'granted', key: 'repo', token: 'fixture' }; },
      async renewLease() {}, async releaseLease() {}, async lookupLease() { return null; },
    } as never },
  });
  const files: Record<string, string> = { 'LANE.md': formatLane(header, 'lane text') };
  for (const { brief } of header.steps) if (brief) files[brief] = 'do work';
  for (const [path, body] of Object.entries(files)) save(root, `custom-workflows/${header.lane}/${path}`, body);
  const pin: LanePin = { source: 'workspace', name: header.lane, version: 0, hash: contentHash(files) };
  const { lanes } = workflow({ factory: join(root, 'factory'), custom: join(root, 'custom-workflows') });
  const calls: string[] = [];
  const ordinary: string[] = [];
  const settings = { step: { work: { params: { x: 'project' } } } };
  const options: ToolOptions = { hub, guard, mergeRules: '.polyforge/integrate.conf', root: join(root, 'runs'),
    async claim(id) { calls.push(`claim ${id}`); return { project: 'p', lane: header.lane, settings,
      repos: [{ name: 'r', source: remote, target: 'main', branch: 'task' }] }; },
    snapshot: lanes.snapshot,
    async pin(id, pin) { calls.push(`pin ${id} ${pin.hash}`); },
    sessions: {
      async start(_, input) { calls.push(`start ${input.profile?.env?.PF_PARAM_X}`); return { id: 's' }; },
      async resume() { calls.push('resume'); return { id: 's' }; },
      async deliver(_, input) { calls.push(input.text); }, stop() { calls.push('stop'); },
    }, mailbox: {
      async hold() {},
      async resume(id, kind) { if (kind === 'formal') calls.push(`mail ${id}:formal`); else ordinary.push(id); },
      async expireDispatch() {},
      for() {
        return {
          async send(_from, to, content) { calls.push(`ask ${to} ${content.text} ${JSON.stringify(content.ref)}${content.options ? ` ${JSON.stringify(content.options)}` : ''}`); return { id: 'q', to, state: 'delivered' }; },
          async inbox() { return []; },
          async ack() {},
        };
      },
    },
    dispatch: () => ({ env: { PF_STEP_TOKEN: 'fixture' }, revoke() { calls.push('revoke'); } }),
    ...more };
  const tools = runTools(options);
  stopSession = (id, cause) => tools.close(id, cause);
  const owner = { kind: 'user' } as const, worker = { kind: 'step', session: 's', wi } as const;
  const dir = join(options.root, wi), repo = join(dir, 'repos/r');
  async function start() {
    const run = await tools.call(owner, '/run/start', { wi });
    git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@example.invalid');
    return run;
  }
  return { root, remote, base, calls, ordinary, events, options, pin, lanes, settings, guard, tools, wi, owner, worker, dir, repo, start,
    stopWith(stop: typeof stopSession) { stopSession = stop; } };
}
