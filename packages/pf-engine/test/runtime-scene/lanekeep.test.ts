// lanekeep (polyforge#286 dev.31 REG-HOST, review R1): the Host's one lane cache spares every serving Cell's pins —
// a running job's, and an unfinished capsule's out of the runtime's table (a blocked work item's) — while a capsule
// whose workflow ended pins nothing; one Cell's failing share keeps the others'.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeWorkflowArchive, workflowArchiveHash, type WorkflowArchiveFile } from '@polyforge/pf-core/aihub';
import { LaneCache } from '@polyforge/pf-core/workflow';
import { capsulePins, cellPins, hostPins } from '@polyforge/pf-engine/runtime/scene';

const T = { timeout: 30_000 };
const builtin = fileURLToPath(new URL('../../../../workflows', import.meta.url));

function laneFiles(name: string): WorkflowArchiveFile[] {
  const src = join(builtin, 'micro');
  const out: WorkflowArchiveFile[] = [];
  for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(src.length + 1);
    let bytes: Uint8Array = fs.readFileSync(join(src, rel));
    if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^name: micro$/m, `name: ${name}`));
    out.push({ path: rel, bytes });
  }
  return out;
}

/** A capsule under root holding name's lane snapshot (marker source public) with the given workflow status. */
function capsule(root: string, id: string, name: string, status: string): void {
  const cap = join(root, id);
  for (const f of laneFiles(name)) {
    fs.mkdirSync(join(cap, 'workflows', name, f.path, '..'), { recursive: true });
    fs.writeFileSync(join(cap, 'workflows', name, f.path), f.bytes);
  }
  fs.mkdirSync(join(cap, 'sync'), { recursive: true });
  fs.writeFileSync(join(cap, 'sync', 'materialized.json'), JSON.stringify({ bundle_name: name, source: 'public', content_hash: 'x', targets: ['x'] }));
  fs.mkdirSync(join(cap, 'runtime-state'), { recursive: true });
  fs.writeFileSync(join(cap, 'runtime-state', 'execution.json'), JSON.stringify({ workflow_status: status }));
}

test('two Cells share one cache: each Cell\'s pinned versions survive an eviction the other\'s download makes; an ended capsule pins nothing', T, async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'reghost-keep-'));
  try {
    const [a, b, c, d] = ['ka', 'kb', 'kc', 'kd'].map((n) => encodeWorkflowArchive(laneFiles(n)));
    const h = [a, b, c, d].map((x) => workflowArchiveHash(x!));
    const cache = new LaneCache(join(dir, 'lanes'), a!.length * 3 + 64); // room for about three versions
    const byHash = new Map(h.map((x, i) => [x, [a, b, c, d][i]!]));
    const fetch = async (x: string) => byHash.get(x)!;
    for (const [i, n] of ['ka', 'kb', 'kc'].entries()) await cache.ensure(h[i]!, n, fetch);
    const past = new Date(Date.now() - 3_600_000);
    for (const x of h.slice(0, 3)) fs.utimesSync(join(cache.root, x.slice(7)), past, past);

    const rootA = join(dir, 'wsA', 'capsules');
    const rootB = join(dir, 'wsB', 'capsules');
    capsule(rootA, 'proj-1', 'ka', 'running'); // Cell A: a running capsule
    capsule(rootB, 'proj-2', 'kb', 'blocked'); // Cell B: a blocked one, out of its runtime's table
    capsule(rootB, 'proj-3', 'kc', 'completed'); // ended: pins nothing
    assert.deepEqual((await capsulePins([rootB])).sort(), [h[1]]);

    // Cell A downloads kd; the keep set is the Host's: A's share and B's
    const keep = () => hostPins([() => cellPins([], [rootA]), () => cellPins([], [rootB]), async () => { throw new Error('a Cell going away'); }]);
    await cache.ensure(h[3]!, 'kd', fetch, keep);
    assert.equal(await cache.has(h[0]!, 'ka'), true, "Cell A's running capsule pins ka");
    assert.equal(await cache.has(h[1]!, 'kb'), true, "Cell B's blocked capsule pins kb");
    assert.equal(await cache.has(h[2]!, 'kc'), false, 'an ended capsule pins nothing: the oldest unpinned goes');
    assert.equal(await cache.has(h[3]!, 'kd'), true);

    // a job of the runtime's table pins by its claim answer
    const pins = await cellPins([{ item: { lane_pin: { source: 'public', name: 'kx', version: 1, hash: 'sha256:' + 'ab'.repeat(32) } } as never, capsuleDir: '', bundleName: 'kx' }], []);
    assert.deepEqual(pins, ['sha256:' + 'ab'.repeat(32)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
