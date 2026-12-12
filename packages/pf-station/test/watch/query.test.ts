// query.test.ts — the holder half of the cross-machine query face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/query_test.go — the snapshot is answered from the current state (no sleep-polling), the
// holder-side "not held here" refusal fires for an aihub record alone, the artifact path rules refuse escapes, and the
// read bound is enforced. Go calls the daemon's functions directly; so do these cases (a WatchCtx over a fakeCell).
// Where Go checks only that an error came back, the case asserts the code and detail Go's source writes.

import assert from 'node:assert/strict';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { WatchHubContext, WatchCtx } from '../../src/watch/index.ts';
import { artifactMaxBytes, progressSnapshot, readArtifact, safeArtifactPath } from '../../src/watch/query.ts';
import { T, fakeCell, fakeHub, fakeRT, jobInfo, tempDir, testFns, workItem } from './fixtures.ts';

/** The request context of a direct call (Go td.Daemon.<fn>); the Cell is Go's testDaemon machine m-test. */
function ctxOf(over: Partial<WatchHubContext> = {}): WatchCtx {
  return { cell: fakeCell({ machineID: 'm-test', ...over }), fns: testFns(), now: () => new Date() };
}

const pathRule = (detail: string) => ({ code: 'CORE-400', detail });

test('TestSafeArtifactPathMatrix', T, async (t) => {
  const dir = await tempDir(t);
  const art = join(dir, 'artifacts');
  await mkdir(join(art, 'sub'), { recursive: true });
  await writeFile(join(art, 'ok.txt'), 'x');
  const okReal = await realpath(join(art, 'ok.txt'));
  assert.equal(await safeArtifactPath(dir, 'ok.txt'), okReal, 'a clean artifact path must be accepted');
  assert.equal(await safeArtifactPath(dir, 'sub/../ok.txt'), okReal, 'a cleaned in-tree path must be accepted');
  const noDotDot = pathRule('artifact path must stay under artifacts/ (no .. components)');
  for (const [bad, want] of [
    ['', pathRule('artifact path is required')],
    ['..', noDotDot],
    ['../ok.txt', noDotDot],
    ['sub/../../ok.txt', noDotDot],
    ['/etc/passwd', pathRule('artifact path must be capsule-relative')],
    ['../'.repeat(6) + 'ok.txt', noDotDot],
  ] as const) {
    await assert.rejects(safeArtifactPath(dir, bad), want, `artifact path ${JSON.stringify(bad)} must be refused`);
  }
  // A symlink that points outside artifacts/ is refused.
  const outside = join(dir, 'outside.txt');
  await writeFile(outside, 'x');
  await symlink(outside, join(art, 'escape'));
  await assert.rejects(safeArtifactPath(dir, 'escape'), pathRule('artifact path follows a symlink outside artifacts/'), 'a symlink escaping artifacts/ must be refused');
  // No artifacts/ directory at all is a not-found, never a fallback.
  await assert.rejects(
    safeArtifactPath(await tempDir(t), 'ok.txt'),
    { code: 'CORE-404', detail: 'capsule has no artifacts/ directory' },
    'a capsule without artifacts/ must refuse',
  );
});

test('TestReadArtifactSizeBound', T, async (t) => {
  // Go submitClaim: a live local job of wi_art with its own capsule (Go's fake hub answers a running record of it)
  const capsuleDir = join(await tempDir(t), 'wi_art');
  const ctx = ctxOf({ rt: fakeRT([jobInfo({ workItem: 'wi_art', capsuleDir })]), hub: fakeHub([workItem({ id: 'wi_art' })]) });
  const art = join(capsuleDir, 'artifacts');
  await mkdir(art, { recursive: true });
  await writeFile(join(art, 'big.bin'), Buffer.alloc(artifactMaxBytes + 1));
  await assert.rejects(
    readArtifact(ctx, 'wi_art', 'big.bin'),
    { code: 'CORE-413', detail: `artifact "big.bin" is ${artifactMaxBytes + 1} bytes; the read bound is ${artifactMaxBytes}` },
    'an artifact over the 4 MiB read bound must be refused',
  );
  await writeFile(join(art, 'ok.txt'), 'hello');
  const ans = await readArtifact(ctx, 'wi_art', 'ok.txt');
  assert.equal(Buffer.from(ans.content as Uint8Array).toString('utf8'), 'hello', `clean artifact read: ${JSON.stringify(ans)}`);
});

// A held queue entry is queryable but not running; the answer is the current snapshot, never a 4 s wait for some
// later state (the removed sleep-polling loop).
test('TestProgressSnapshotAnswersImmediately', T, async () => {
  const ctx = ctxOf({ hub: fakeHub([workItem({ id: 'wi_queued' })]) });
  ctx.cell.queue.isPending = (wi) => wi === 'wi_queued'; // Go td.q.Enqueue(qEntry{WorkItemID: "wi_queued"}), never dispatched
  const started = performance.now();
  const snap = await progressSnapshot(ctx, 'wi_queued');
  const elapsed = performance.now() - started;
  assert.ok(elapsed <= 1000, `a queued snapshot waited ${elapsed} ms (the sleep hold loop is back)`);
  assert.ok(snap.queued === true, `queued state not projected: ${JSON.stringify(snap)}`);
});

// An aihub record alone is not a local hold; the holder-side "not held here" refusal must fire.
test('TestProgressSnapshotRefusesNotHeld', T, async () => {
  const ctx = ctxOf({ hub: fakeHub([workItem({ id: 'wi_elsewhere', status: 'running' })]) });
  await assert.rejects(
    progressSnapshot(ctx, 'wi_elsewhere'),
    { code: 'CORE-404', detail: 'work item wi_elsewhere is not held by machine m-test' },
    'a WI this daemon does not hold must be refused',
  );
});
