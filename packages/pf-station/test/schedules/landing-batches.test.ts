// The built-in integrate-trigger over a fake AIHub and real repositories, counted by the lane's own counter: a line
// nothing covered yet starts one batch; an unfinished batch on the line holds the next; after a done batch, two
// landings wait and the third files the next batch (ready, on the lane, the schedule's stamp, keyed by line and
// previous batch); a frozen default branch fires on one landing; an open epic's children branch is its own line. The
// Bundle's integrate-trigger is off on a fresh or upgraded host — its handler never runs — until switched on there.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import { disableSchedule, enableBuiltin } from '@polyforge/pf-core/workflow';
import { landingBatches, Scheduler, StateActive, StateDisabled, type BuiltinRun, type LandingBatchesHub } from '../../src/schedules/index.ts';

const T = { timeout: 120_000 };
const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'workflows');
const run: BuiltinRun = {
  name: 'integrate-trigger', project: 'p', fire: new Date(0),
  params: { lane: 'integrate', attr: 'integrate', counter: '_shared/scripts/integrate.py', title: '集成', landings: '3' },
};

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
}

let n = 0;
function land(dir: string, msg = ''): string {
  n++;
  writeFileSync(join(dir, `f${n}.txt`), `${n}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', msg || `change ${n}`);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A fake AIHub: the project's repos, the work items by lane, and creates keyed once. */
class Hub implements LandingBatchesHub {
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
  async listWorkItems(f: { bundle?: string }) {
    return this.items.filter((it) => it.bundle_name === f.bundle);
  }
  async createWorkItemIdempotent(req: CreateWorkItemRequest, source = '') {
    this.creates.push({ req, source });
    const had = this.byKey.get(req.idempotency_key!);
    if (had !== undefined) return { workItem: had, created: false };
    const seq = 100 + this.items.length;
    const it = { id: `wi_${seq}`, slug: `p#${seq}`, seq, status: req.status!, bundle_name: req.bundle_name!, attrs: req.attrs ?? null } as api.WorkItem;
    this.items.push(it);
    this.byKey.set(req.idempotency_key!, it);
    return { workItem: it, created: true };
  }
  add(it: Partial<api.WorkItem>): void {
    this.items.push({ attrs: null, ...it } as api.WorkItem);
  }
}

function world() {
  const root = mkdtempSync(join(tmpdir(), 'pf-itrig-st-'));
  const origin = join(root, 'app');
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  land(origin, 'init');
  const hub = new Hub('file://' + origin);
  const logs: string[] = [];
  const epics: { name: string; childrenBranch: string }[] = [];
  const fire = landingBatches({ dataDir: join(root, 'data'), workflowsDir, hub, epicLanes: () => epics, log: (l) => logs.push(l) });
  return { root, origin, hub, logs, epics, fire: () => fire(run) };
}

test('integrate-trigger: a first batch, the unfinished batch holding the line, then three landings file the next', T, async () => {
  const w = world();
  try {
    await w.fire();
    assert.equal(w.hub.creates.length, 1, `nothing covered the branch yet: one batch sets its start\n${w.logs.join('\n')}`);
    const first = w.hub.creates[0]!;
    assert.equal(first.source, 'schedule:integrate-trigger');
    assert.deepEqual([first.req.status, first.req.bundle_name, first.req.idempotency_key], ['ready', 'integrate', 'integrate-trigger:main:after:none']);
    const start = (first.req.attrs as { integrate: { branch?: string; trigger: { landings: number; frozen: boolean } } }).integrate;
    assert.deepEqual([start.branch, start.trigger.landings, start.trigger.frozen], [undefined, 1, false], 'the default line names no branch');

    land(w.origin);
    await w.fire();
    assert.equal(w.hub.creates.length, 1, 'an unfinished batch on the line holds the next');

    const b1 = w.hub.items[0]!;
    b1.status = 'done';
    b1.attrs = { ...b1.attrs, integration_batch: { result: 'green', branch: 'main', main: { app: git(w.origin, 'rev-parse', 'HEAD') } } };
    land(w.origin);
    land(w.origin);
    await w.fire();
    assert.equal(w.hub.creates.length, 1, 'two landings after the batch: not yet');
    land(w.origin);
    await w.fire();
    assert.equal(w.hub.creates.length, 2, w.logs.join('\n'));
    const next = w.hub.creates[1]!.req;
    assert.equal(next.idempotency_key, `integrate-trigger:main:after:${b1.id}`);
    assert.equal((next.attrs as { integrate: { trigger: { landings: number } } }).integrate.trigger.landings, 3);
    assert.match(next.goal ?? '', /集成 main：3 次落地/);
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test('integrate-trigger: a frozen default branch fires on one landing; an open epic branch is a line of its own', T, async () => {
  const w = world();
  try {
    const head = git(w.origin, 'rev-parse', 'HEAD');
    w.hub.add({ id: 'wi_1', slug: 'p#1', seq: 1, status: 'done', bundle_name: 'integrate', attrs: { integration_batch: { result: 'green', main: { app: head } } } });
    w.hub.add({ id: 'wi_r', slug: 'p#2', seq: 2, status: 'running', bundle_name: 'release', attrs: { release: { milestone: 'v1', frozen_at: '2026-12-07T00:00:00Z' } } });
    w.hub.add({ id: 'wi_e', slug: 'p#7', seq: 7, status: 'running', bundle_name: 'epic' });
    w.hub.add({ id: 'wi_x', slug: 'p#8', seq: 8, status: 'done', bundle_name: 'epic' });
    w.epics.push({ name: 'epic', childrenBranch: 'epic/{seq}' });
    git(w.origin, 'branch', 'epic/7');
    land(w.origin);
    await w.fire();
    const keys = w.hub.creates.map((c) => c.req.idempotency_key).sort();
    assert.deepEqual(keys, ['integrate-trigger:epic/7:after:none', 'integrate-trigger:main:after:wi_1'], `frozen: one landing fires; the open epic's branch starts its own line\n${w.logs.join('\n')}`);
    const by = (k: string) => w.hub.creates.find((c) => c.req.idempotency_key === k)!.req.attrs as { integrate: { branch?: string; trigger: { frozen: boolean } } };
    assert.deepEqual([by('integrate-trigger:main:after:wi_1').integrate.trigger.frozen, by('integrate-trigger:main:after:wi_1').integrate.branch], [true, undefined]);
    assert.deepEqual([by('integrate-trigger:epic/7:after:none').integrate.trigger.frozen, by('integrate-trigger:epic/7:after:none').integrate.branch], [false, 'epic/7'], 'only the default branch freezes');
  } finally {
    rmSync(w.root, { recursive: true, force: true });
  }
});

test('integrate-trigger: off on a fresh or upgraded host — no run, no batch — until its operator switches it on', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-itrig-off-'));
  try {
    const data = join(root, 'data');
    mkdirSync(data);
    let runs = 0;
    let now = Date.parse('2026-12-07T12:00:00Z');
    const sch = new Scheduler({
      dataDir: data, workflowsDir, projects: () => ['p'], workspaceFor: () => '', workspaces: () => [],
      hub: { projectSchedules: async () => ({ kind: 'schedule', installs: [] }), workflowArchive: async () => Buffer.alloc(0) } as never,
      builtins: { 'pull-ready': async () => {}, 'alerts-scan': async () => {}, 'landing-batches': async () => void runs++ },
      submit: async () => {}, env: {}, log: () => {}, now: () => now, admit: () => true,
    });
    const state = async () => {
      await sch.refresh();
      return sch.entries().find((e) => e.name === 'integrate-trigger')!.state;
    };
    assert.equal(await state(), StateDisabled, 'a fresh host (no record) leaves it off');
    // an upgraded host's record from before: other built-ins switched, nothing about this one
    writeFileSync(join(data, 'schedule-confirmations.json'), '{"version":1,"confirmed":[],"disabled":["alerts-scan"]}\n');
    assert.equal(await state(), StateDisabled, 'an upgraded host leaves it off');
    for (let i = 0; i < 3; i++) {
      now += 120_000;
      sch.tick();
    }
    await sch.stop();
    assert.equal(runs, 0, 'its handler never ran');
    await enableBuiltin(data, 'integrate-trigger');
    assert.equal(await state(), StateActive);
    await disableSchedule(data, 'integrate-trigger', true);
    assert.equal(await state(), StateDisabled);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
