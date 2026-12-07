// The built-in l3-rehearsal over a fake AIHub and real repositories: it looks only where this host has every
// capability the declaration requires; the first look on a host is forced (a new environment) and carries the
// fingerprint it computed; an unfinished rehearsal holds the next; after a done one, a landing on a release path fires
// at once, other landings wait for the day's slot, a changed probe output forces one with nothing new, and a landed
// fix for a rehearsal known red fires one; a look repeated files nothing twice; a refused declaration is logged. The
// Bundle's l3-rehearsal is off until switched on, and then runs its handler only while it holds the schedule's lease.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import { enableBuiltin } from '@polyforge/pf-core/workflow';
import { rehearsalTrigger, Scheduler, StateActive, StateDisabled, type BuiltinRun, type RehearsalHub } from '../../src/schedules/index.ts';

const T = { timeout: 120_000 };
const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'workflows');
const run: BuiltinRun = { name: 'l3-rehearsal', project: 'p', fire: new Date(0), params: { lane: 'rehearse', attr: 'rehearsal_start' } };
const decl = {
  contract: 1, run: { command: ['sh', 'r.sh'] }, rerun: { command: ['sh', 'r.sh', '--rerun'] },
  release_paths: ['tools/**'], requires: ['release-env'], environment: { probe: ['cat', 'probe.txt'] }, daily_after: '18:00',
};

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
}

function commit(dir: string, files: Record<string, string>, msg: string): string {
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

class Hub implements RehearsalHub {
  items: api.WorkItem[] = [];
  creates: { req: CreateWorkItemRequest; source: string }[] = [];
  byKey = new Map<string, api.WorkItem>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
  async getProject() {
    return Buffer.from(JSON.stringify({ name: 'p', repos: [{ name: 'app', url: this.url }] }));
  }
  async listWorkItems(f: { bundle?: string; attrs?: string[] | null }) {
    if (f.attrs && f.attrs.length > 0) return this.items.filter((it) => (it.attrs as Record<string, unknown> | null)?.known_red !== undefined);
    return this.items.filter((it) => it.bundle_name === f.bundle);
  }
  async createWorkItemIdempotent(req: CreateWorkItemRequest, source = '') {
    this.creates.push({ req, source });
    const had = this.byKey.get(req.idempotency_key!);
    if (had !== undefined) return { workItem: had, created: false };
    const seq = 100 + this.items.length;
    const it = { id: `wi_${seq}`, slug: `p#${seq}`, seq, status: req.status!, bundle_name: req.bundle_name!, attrs: req.attrs ?? null,
      created_at: '2026-12-07T10:00:00Z' } as api.WorkItem;
    this.items.push(it);
    this.byKey.set(req.idempotency_key!, it);
    return { workItem: it, created: true };
  }
}

function world(opts: { have?: string[] | null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pf-l3trig-st-'));
  const origin = join(root, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  commit(origin, { '.polyforge/rehearsal.json': JSON.stringify(decl), 'probe.txt': 'engine 1\n' }, 'declare');
  const ws = join(root, 'ws');
  mkdirSync(join(ws, '.repo'), { recursive: true });
  execFileSync('git', ['clone', '-q', origin, join(ws, '.repo', 'app')]);
  const hub = new Hub('file://' + origin);
  const logs: string[] = [];
  let now = new Date('2026-12-07T10:00:00Z');
  const have = opts.have === undefined ? ['release-env'] : opts.have;
  const fire = rehearsalTrigger({
    dataDir: join(root, 'data'), workflowsDir, hub, workspaceFor: () => ws,
    capabilities: async () => ({ declared: new Set(['release-env']), have: have === null ? null : new Set(have) }),
    env: { PATH: process.env.PATH }, log: (l) => logs.push(l), now: () => now,
  });
  const start = (i: number) => (hub.creates[i]!.req.attrs as { rehearsal_start: { trigger: string; env_fingerprint: string; repo: string; head: string } }).rehearsal_start;
  // finish: the newest rehearsal done with the record its lane writes, filed at `at`
  const finish = (at: string) => {
    const it = hub.items.filter((x) => x.bundle_name === 'rehearse').at(-1)!;
    const s = it.attrs as { rehearsal_start: { env_fingerprint: string; head: string } };
    it.status = 'done';
    it.created_at = at;
    it.attrs = { ...it.attrs, rehearsal: { result: 'green', repos: { app: { commit: s.rehearsal_start.head, env_fingerprint: s.rehearsal_start.env_fingerprint } } } };
  };
  return { root, origin, ws, hub, logs, fire: () => fire(run), setNow: (d: string) => { now = new Date(d); }, start, finish };
}

test('l3-rehearsal: only a host with the required capabilities looks', T, async () => {
  for (const have of [[], null]) {
    const w = world({ have });
    try {
      await w.fire();
      assert.equal(w.hub.creates.length, 0, `capabilities ${JSON.stringify(have)}: no look`);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  }
});

test('l3-rehearsal: the first look is forced and carries its fingerprint; the unfinished one holds; a release path fires at once; others wait for the slot', T, async () => {
  const w = world();
  try {
    const head0 = git(w.origin, 'rev-parse', 'HEAD');
    await w.fire();
    assert.equal(w.hub.creates.length, 1, w.logs.join('\n'));
    const c = w.hub.creates[0]!;
    assert.equal(c.source, 'schedule:l3-rehearsal');
    assert.deepEqual([c.req.status, c.req.bundle_name], ['ready', 'rehearse']);
    assert.deepEqual((c.req.attrs as { required_capabilities: string[] }).required_capabilities, ['release-env']);
    const s = w.start(0);
    assert.deepEqual([s.trigger, s.repo, s.head], ['environment', 'app', head0]);
    assert.match(s.env_fingerprint, /^[0-9a-f]{64}$/);
    assert.equal(c.req.idempotency_key, `l3-rehearsal:app:${head0}:${s.env_fingerprint.slice(0, 16)}`);

    commit(w.origin, { 'tools/x.sh': 'x\n' }, 'release tooling');
    await w.fire();
    assert.equal(w.hub.creates.length, 1, 'an unfinished rehearsal holds the next');

    w.finish('2026-12-07T10:05:00Z');
    await w.fire();
    assert.equal(w.hub.creates.length, 2, w.logs.join('\n'));
    assert.equal(w.start(1).trigger, 'release_paths');

    w.finish('2026-12-07T10:10:00Z');
    commit(w.origin, { 'app.txt': 'a\n' }, 'product change');
    await w.fire();
    assert.equal(w.hub.creates.length, 2, 'a landing off the release paths waits for the day\'s slot');
    w.setNow('2026-12-07T18:30:00Z');
    await w.fire();
    assert.equal(w.hub.creates.length, 3);
    assert.equal(w.start(2).trigger, 'daily');
    const again = w.hub.creates.length;
    w.hub.items.at(-1)!.status = 'ready';
    await w.fire();
    assert.equal(w.hub.creates.length, again, 'nothing filed twice');
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test('l3-rehearsal: a changed probe output forces one with nothing new; a landed fix for a rehearsal known red fires one', T, async () => {
  const w = world();
  try {
    await w.fire();
    w.finish('2026-12-07T10:05:00Z');
    await w.fire();
    assert.equal(w.hub.creates.length, 1, 'same commit, same environment: none');
    writeFileSync(join(w.ws, '.repo', 'app', 'probe.txt'), 'engine 2\n');
    await w.fire();
    assert.equal(w.hub.creates.length, 2);
    assert.equal(w.start(1).trigger, 'environment');
    assert.notEqual(w.start(1).env_fingerprint, w.start(0).env_fingerprint);

    w.finish('2026-12-07T10:10:00Z');
    commit(w.origin, { 'fix.txt': 'f\n' }, 'the fix');
    w.hub.items.push({ id: 'wi_k', slug: 'p#9', seq: 9, status: 'done', bundle_name: 'develop', updated_at: '2026-12-07T10:20:00Z',
      attrs: { known_red: { source: 'l3', state: 'open', branch: 'main' } } } as unknown as api.WorkItem);
    await w.fire();
    assert.equal(w.hub.creates.length, 3, w.logs.join('\n'));
    assert.equal(w.start(2).trigger, 'fix_landed');
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test('l3-rehearsal: a refused declaration is logged and files nothing', T, async () => {
  const w = world();
  try {
    commit(w.origin, { '.polyforge/rehearsal.json': JSON.stringify({ ...decl, contract: 2 }) }, 'break it');
    await w.fire();
    assert.equal(w.hub.creates.length, 0);
    assert.match(w.logs.join('\n'), /rehearsal\.json is refused: RHS-101/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test('l3-rehearsal: the Bundle\'s schedule is off until switched on, then runs only under its lease', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-l3trig-lock-'));
  try {
    const leases: string[] = [];
    let heldBy = '';
    const hub = {
      async acquireLease(_kind: string, req: { key?: string; project?: string; request_id: string }) {
        if (heldBy !== '') throw Object.assign(new Error('held'), { code: 'CORE-409', extra: { text: JSON.stringify({ reason: 'LEASE_HELD', machine_id: heldBy }) } });
        leases.push(`acquire ${req.project}/${req.key}`);
        return { kind: 'schedule', key: `${req.project}/${req.key}`, request_id: req.request_id, status: 'granted', token: 'tok' };
      },
      async renewLease() {
        return { kind: 'schedule', key: '', request_id: '', status: 'granted' };
      },
      async releaseLease(_kind: string, req: { key: string; project?: string }) {
        leases.push(`release ${req.project}/${req.key}`);
        return { kind: 'schedule', key: '', request_id: '', status: 'released' };
      },
      async createWorkItemIdempotent() {
        throw new Error('not here');
      },
      async addComment() {
        return null;
      },
      async sendMessage() {
        return null;
      },
      async listWorkItemsFilteredRaw() {
        return Buffer.from('{"items":[]}');
      },
      async projectSchedules() {
        return { kind: 'schedule', installs: [] };
      },
      async workflowArchive() {
        return Buffer.alloc(0);
      },
    };
    const runs: string[] = [];
    const data = join(root, 'data');
    const sch = new Scheduler({
      dataDir: data, workflowsDir, projects: () => ['p'], workspaceFor: () => root, workspaces: () => [],
      hub: hub as never, builtins: { rehearsal: async (r) => void runs.push(`${r.project}:${r.params.lane}:${r.params.attr}`) },
      submit: async () => {}, env: {}, log: () => {}, now: () => Date.now(), admit: () => true,
    });
    await sch.refresh();
    let e = sch.entries().find((x) => x.name === 'l3-rehearsal' && x.project === 'p')!;
    assert.equal(e.state, StateDisabled, 'off on a fresh host');
    await enableBuiltin(data, 'l3-rehearsal');
    await sch.refresh();
    e = sch.entries().find((x) => x.name === 'l3-rehearsal' && x.project === 'p')!;
    assert.equal(e.state, StateActive);
    assert.equal(e.schedule?.lock, true);
    heldBy = 'm-other';
    await sch.fire(e, new Date());
    assert.deepEqual(runs, [], 'the lease held by another host skips the look');
    heldBy = '';
    await sch.fire(e, new Date());
    assert.deepEqual(runs, ['p:rehearse:rehearsal_start']);
    assert.deepEqual(leases, ['acquire p/l3-rehearsal', 'release p/l3-rehearsal']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
