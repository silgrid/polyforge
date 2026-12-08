// The built-in stall-local's stuck jobs over fake capsules and a fake AIHub: the limit (the accepted runs' longest,
// the fallback under five, both clamped), a job idle past it ended in order (kill, WIP, force-end) and once, the
// four kinds that are not stuck, a tree that outlives its teardown (no WIP), and a failed force-end retried alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PfError } from '@polyforge/pf-core/errors';
import type { api } from '@polyforge/pf-core/contract';
import { limitFor, stuckJobs, type LocalJob, type StuckDeps } from '../../src/schedules/index.ts';

const T = { timeout: 30_000 };
const MIN = 60_000;
const NOW = Date.parse('2026-12-08T12:00:00Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** capsule: a capsule dir of lane `lane` whose current step started at startedAt; its files dated at fileAt. */
function capsule(root: string, name: string, step: string, startedAt: number, fileAt: number, attempts: unknown[] = []): string {
  const dir = join(root, 'capsules', name);
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  writeFileSync(join(dir, 'capsule.json'), JSON.stringify({ work_item_id: name, capsule_id: name, project: 'p', bundle_name: 'lane', repos: null, created_at: '' }));
  const ex = { capsule_id: name, work_item_id: name, current_step: step, workflow_status: 'running', steps: { [step]: { status: 'in_progress', step_started_at: iso(startedAt), attempts } }, version: 1 };
  writeFileSync(join(dir, 'runtime-state', 'execution.json'), JSON.stringify(ex));
  for (const f of [join(dir, 'runtime-state', 'execution.json'), join(dir, 'capsule.json'), join(dir, 'runtime-state'), dir]) utimesSync(f, fileAt / 1000, fileAt / 1000);
  return dir;
}

/** done: a finished capsule recording one accepted run of step lasting ms, archived at `at`. */
function done(root: string, name: string, step: string, ms: number, at: number): void {
  const dir = capsule(root, name, 'other', at, at, []);
  const ex = { capsule_id: name, work_item_id: name, current_step: '', workflow_status: 'completed', steps: { [step]: { status: 'done', attempts: [{ cause: 'accepted', attempt_seq: 1, started_at: iso(at - ms), archived_at: iso(at) }] } }, version: 1 };
  writeFileSync(join(dir, 'runtime-state', 'execution.json'), JSON.stringify(ex));
}

function job(dir: string, wi = 'wi_1', over: Partial<LocalJob> = {}): LocalJob {
  return { workItem: wi, slug: 'p#1', project: 'p', capsuleDir: dir, sessionFingerprint: 'fp1', transcript: '', live: true, ...over };
}

function fixture(jobs: LocalJob[], ws: string) {
  const calls: string[] = [];
  const attrs = new Map<string, Record<string, unknown>>();
  const s = {
    calls,
    attrs,
    killOK: true,
    endErr: null as Error | null,
    waiting: new Map<string, string>(),
    lastWork: new Map<string, Date>(),
    wall: 0,
    lines: [] as string[],
  };
  const deps: StuckDeps = {
    hub: {
      async getWorkItem(id: string) {
        return { id, attrs: attrs.get(id) ?? {} } as unknown as api.WorkItem;
      },
      async forceEndSession(wi: string, reason: string) {
        calls.push(`end ${wi} ${reason}`);
        if (s.endErr !== null) throw s.endErr;
      },
    },
    jobs: () => jobs,
    waiting: async (j) => s.waiting.get(j.workItem) ?? '',
    lastWork: async (wi) => s.lastWork.get(wi),
    workspaceFor: () => ws,
    wallMinutes: async () => s.wall,
    kill: async (wi) => {
      calls.push(`kill ${wi}`);
      return s.killOK;
    },
    saveWIP: async (_sig, wi) => void calls.push(`wip ${wi}`),
    log: (l) => s.lines.push(l),
    now: () => NOW,
  };
  return { s, deps };
}

const run = (params: Record<string, string> = {}) => ({ name: 'stall-local', project: '', params, fire: new Date(NOW) });

test('limitFor: the longest of the 30 newest accepted runs, else max(3 x wall_minutes, 120 min), clamped to [floor, ceiling]', T, () => {
  const floor = 30 * MIN;
  const ceil = 360 * MIN;
  assert.equal(limitFor([], 0, floor, ceil), 120 * MIN);
  assert.equal(limitFor([], 60, floor, ceil), 180 * MIN);
  assert.equal(limitFor([], 600, floor, ceil), ceil);
  const four = [1, 2, 3, 4].map((i) => ({ at: i, ms: 5 * MIN }));
  assert.equal(limitFor(four, 0, floor, ceil), 120 * MIN, 'four runs are too few');
  const five = [...four, { at: 5, ms: 50 * MIN }];
  assert.equal(limitFor(five, 0, floor, ceil), 50 * MIN);
  assert.equal(limitFor(five.map((x) => ({ ...x, ms: MIN })), 0, floor, ceil), floor, 'never below the floor');
  const old = [{ at: 0, ms: 300 * MIN }, ...Array.from({ length: 30 }, (_, i) => ({ at: 100 + i, ms: 40 * MIN }))];
  assert.equal(limitFor(old, 0, floor, ceil), 40 * MIN, 'only the 30 newest count');
  assert.equal(limitFor([], 0, 2_000, 5_000), 5_000, 'a test may clamp the fallback to seconds');
});

test('a job idle past its limit: kill, WIP push, then its own session ended — once', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-stuck-'));
  try {
    const dir = capsule(root, 'p-1', 'fix', NOW - 200 * MIN, NOW - 130 * MIN);
    const { s, deps } = fixture([job(dir)], root);
    const look = stuckJobs(deps);
    await look(run());
    assert.equal(s.calls.length, 3, s.calls.join('\n'));
    assert.deepEqual(s.calls.slice(0, 2), ['kill wi_1', 'wip wi_1']);
    assert.match(s.calls[2]!, /^end wi_1 stall-local: step fix showed no sign of work for 130 min \(limit 120 min\)$/);
    await look(run());
    assert.equal(s.calls.length, 3, 'a session ended once is not ended again');
    assert.ok(s.lines.some((l) => l.includes('p#1 back to ready')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('not stuck: within the limit, a recent sign of work, waiting by design, a session claim, no live agent', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-stuck-'));
  try {
    const fresh = capsule(root, 'p-1', 'fix', NOW - 200 * MIN, NOW - 100 * MIN);
    const worked = capsule(root, 'p-2', 'fix', NOW - 200 * MIN, NOW - 200 * MIN);
    const backoff = capsule(root, 'p-3', 'fix', NOW - 200 * MIN, NOW - 200 * MIN);
    const session = capsule(root, 'p-4', 'fix', NOW - 200 * MIN, NOW - 200 * MIN);
    const dead = capsule(root, 'p-5', 'fix', NOW - 200 * MIN, NOW - 200 * MIN);
    const since = capsule(root, 'p-6', 'fix', NOW - 200 * MIN, NOW - 200 * MIN);
    const { s, deps } = fixture([
      job(fresh, 'wi_1'), job(worked, 'wi_2'), job(backoff, 'wi_3'), job(session, 'wi_4'), job(dead, 'wi_5', { live: false }), job(since, 'wi_6'),
    ], root);
    s.lastWork.set('wi_2', new Date(NOW - 5 * MIN));
    s.waiting.set('wi_3', 'retry backoff (rate_limited)');
    s.attrs.set('wi_4', { current_step: { step: 'session', since: iso(NOW - 300 * MIN), machine: 'm' } });
    s.attrs.set('wi_6', { current_step: { step: 'fix', since: iso(NOW - 10 * MIN), machine: 'm' } });
    await stuckJobs(deps)(run());
    assert.deepEqual(s.calls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the limit comes from the workspace\'s accepted runs of the same lane and step, and the project\'s params clamp it', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-stuck-'));
  try {
    for (let i = 0; i < 5; i++) done(root, `p-${10 + i}`, 'fix', (i === 4 ? 40 : 10) * MIN, NOW - (i + 1) * 60 * MIN);
    const dir = capsule(root, 'p-1', 'fix', NOW - 200 * MIN, NOW - 45 * MIN);
    const { s, deps } = fixture([job(dir)], root);
    await stuckJobs(deps)(run());
    assert.equal(s.calls.length, 3, 'idle 45 min past the 40 min limit');
    assert.match(s.calls[2]!, /limit 40 min/);
    const other = capsule(root, 'p-2', 'fix', NOW - 200 * MIN, NOW - 45 * MIN);
    const f2 = fixture([job(other, 'wi_2', { sessionFingerprint: 'fp2' })], root);
    await stuckJobs(f2.deps)({ ...run(), paramsFor: async () => ({ stuck_floor: '50m', stuck_ceiling: '6h' }) });
    assert.deepEqual(f2.s.calls, [], 'the project raised the floor to 50 min');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a tree that outlives its teardown gets no WIP push; a failed force-end is retried alone at the next run', T, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-stuck-'));
  try {
    const dir = capsule(root, 'p-1', 'fix', NOW - 300 * MIN, NOW - 300 * MIN);
    const { s, deps } = fixture([job(dir)], root);
    s.killOK = false;
    s.endErr = new PfError('NET-503', 'unreachable');
    const look = stuckJobs(deps);
    await look(run());
    assert.deepEqual(s.calls.map((c) => c.split(' ').slice(0, 2).join(' ')), ['kill wi_1', 'end wi_1']);
    assert.ok(s.lines.some((l) => l.includes('no WIP push')));
    s.endErr = null;
    await look(run());
    assert.deepEqual(s.calls.map((c) => c.split(' ').slice(0, 2).join(' ')), ['kill wi_1', 'end wi_1', 'end wi_1'], 'only the force-end again');
    await look(run());
    assert.equal(s.calls.length, 3);
    s.endErr = new PfError('CORE-409', 'not held');
    const f2 = fixture([job(dir, 'wi_9', { sessionFingerprint: 'fp9' })], root);
    f2.s.endErr = new PfError('CORE-409', 'not held');
    const look2 = stuckJobs(f2.deps);
    await look2(run());
    await look2(run());
    assert.equal(f2.s.calls.filter((c) => c.startsWith('end')).length, 1, 'a session the AIHub no longer holds counts as ended');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
