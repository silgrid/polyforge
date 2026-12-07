// The built-in stall-local's model wait over a fake AIHub and a real capsule dir: a work item this host parked because
// no candidate model was usable waits its rung of the ladder, then — unless a job on the same model is still
// rate-limited, which moves it one rung on — goes back to ready through resume-parked with a note counting the
// automatic resumes and into this host's queue; the count survives a restart; a work item parked for another reason,
// sealed by another host, or whose capsule is not here is left alone.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { api } from '@polyforge/pf-core/contract';
import { stallLocal, type ModelWaitHub } from '../../src/schedules/index.ts';

const T = { timeout: 30_000 };
const NoModel = 'no usable model: step fix: a model-class death (model_error) on "pi:gw/m-b" and the step\'s candidate list is spent';

interface Parked {
  id: string;
  slug: string;
  seal?: string;
}

class FakeHub implements ModelWaitHub {
  parked: Parked[] = [];
  throttled: { harness: string; model: string }[] = [];
  resumed: { id: string; note: string }[] = [];
  async listWorkItemSummariesRaw(f: { status?: string }): Promise<Buffer | null> {
    assert.equal(f.status, 'parked');
    return Buffer.from(JSON.stringify({ items: this.parked.map((p) => ({ id: p.id, slug: p.slug, status: 'parked' })) }));
  }
  async getWorkItem(id: string): Promise<api.WorkItem> {
    const p = this.parked.find((x) => x.id === id)!;
    return { id, slug: p.slug, status: 'parked', attrs: p.seal ? { parked_seal: { head: 'abc', machine: p.seal } } : {} } as unknown as api.WorkItem;
  }
  async fleetLive(): Promise<api.FleetLive> {
    return {
      machines: [{ machine_id: 'm-x', age_seconds: 5, stale: false, jobs: this.throttled.map((j) => ({ wi: 'wi_x', state: 'running', throttled: true, ...j })) }],
    } as unknown as api.FleetLive;
  }
  async resumeParkedWorkItem(id: string, req: api.ResumeParkedRequest): Promise<Buffer | null> {
    assert.equal(req.to, 'ready');
    this.resumed.push({ id, note: req.note ?? '' });
    this.parked = this.parked.filter((p) => p.id !== id);
    return Buffer.from('{}');
  }
}

function capsule(ws: string, slug: string, status: string, reason: string, candidate = 'pi:gw/m-b'): void {
  const dir = join(ws, 'capsules', slug.replace('#', '-'), 'runtime-state');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'execution.json'), JSON.stringify({ current_step: 'fix', workflow_status: status, blocked_reason: reason, steps: { fix: { status: 'in_progress', candidate } } }));
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'pf-modelwait-'));
  const ws = join(root, 'ws');
  const data = join(root, 'data');
  mkdirSync(data, { recursive: true });
  const hub = new FakeHub();
  const queued: string[] = [];
  let now = Date.parse('2026-12-07T12:00:00Z');
  const deps = {
    hub, dataDir: data, machineID: () => 'm-self', projects: () => ['p'], workspaceFor: () => ws,
    enqueue: async (wi: string) => void queued.push(wi), log: () => {}, now: () => now,
  };
  return { root, ws, data, hub, queued, deps, advance: (ms: number) => (now += ms) };
}

const run = (params: Record<string, string> = { backoff: '5m,10m,20m,40m,60m' }) => ({ name: 'stall-local', project: '', params, fire: new Date() });

test('a parked no-usable-model work item waits its rung, then resumes with a counting note and is queued here', T, async () => {
  const s = setup();
  try {
    s.hub.parked = [{ id: 'wi_1', slug: 'p#1', seal: 'm-self' }];
    capsule(s.ws, 'p#1', 'blocked', NoModel);
    const look = stallLocal(s.deps);
    await look(run());
    assert.deepEqual(s.hub.resumed, [], 'first seen: the 5-minute wait starts');
    s.advance(4 * 60_000);
    await look(run());
    assert.deepEqual(s.hub.resumed, []);
    s.advance(60_000);
    await look(run());
    assert.deepEqual(s.hub.resumed, [{ id: 'wi_1', note: '自动续跑：模型不可用，第 1 次' }]);
    assert.deepEqual(s.queued, ['wi_1']);

    // it parks again: the next wait is the next rung (10 minutes), and a restart keeps the count
    s.hub.parked = [{ id: 'wi_1', slug: 'p#1', seal: 'm-self' }];
    const again = stallLocal(s.deps);
    await again(run());
    s.advance(9 * 60_000);
    await again(run());
    assert.equal(s.hub.resumed.length, 1);
    s.advance(60_000);
    await again(run());
    assert.deepEqual(s.hub.resumed[1], { id: 'wi_1', note: '自动续跑：模型不可用，第 2 次' });
    assert.ok(JSON.parse(readFileSync(join(s.data, 'schedules', 'model-wait.json'), 'utf8')).items.wi_1);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('a job on the same model still rate-limited moves the wait one rung on', T, async () => {
  const s = setup();
  try {
    s.hub.parked = [{ id: 'wi_1', slug: 'p#1', seal: 'm-self' }];
    capsule(s.ws, 'p#1', 'blocked', NoModel);
    s.hub.throttled = [{ harness: 'pi', model: 'gw/m-b' }];
    const look = stallLocal(s.deps);
    await look(run());
    s.advance(5 * 60_000);
    await look(run());
    assert.deepEqual(s.hub.resumed, [], 'the model is still limited');
    s.hub.throttled = [{ harness: 'pi', model: 'gw/other' }];
    s.advance(9 * 60_000);
    await look(run());
    assert.deepEqual(s.hub.resumed, [], 'moved to the 10-minute rung');
    s.advance(60_000);
    await look(run());
    assert.equal(s.hub.resumed.length, 1, 'another model being limited does not hold it');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('another park reason, another host\'s seal, or no capsule here: left alone', T, async () => {
  const s = setup();
  try {
    s.hub.parked = [
      { id: 'wi_1', slug: 'p#1', seal: 'm-self' },
      { id: 'wi_2', slug: 'p#2', seal: 'm-other' },
      { id: 'wi_3', slug: 'p#3', seal: 'm-self' },
    ];
    capsule(s.ws, 'p#1', 'blocked', 'step review ended without `pf step handoff` 3 times in a row');
    capsule(s.ws, 'p#2', 'blocked', NoModel);
    const look = stallLocal(s.deps);
    await look(run());
    s.advance(3600_000);
    await look(run());
    assert.deepEqual(s.hub.resumed, []);
    assert.deepEqual(s.queued, []);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test('the ladder caps at its last rung, however many resumes', T, async () => {
  const s = setup();
  try {
    capsule(s.ws, 'p#1', 'blocked', NoModel);
    const look = stallLocal(s.deps);
    for (let i = 1; i <= 7; i++) {
      s.hub.parked = [{ id: 'wi_1', slug: 'p#1', seal: 'm-self' }];
      await look(run({ backoff: '1m,2m' }));
      s.advance((i === 1 ? 1 : 2) * 60_000);
      await look(run({ backoff: '1m,2m' }));
      assert.equal(s.hub.resumed.length, i, `resume ${i}`);
    }
    assert.equal(s.hub.resumed[6]!.note, '自动续跑：模型不可用，第 7 次');
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});
