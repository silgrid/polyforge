import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { LaneStep } from '@polyforge/contract';
import { completeRun, laneStats, wrapsUp, type LedgerEntry, type Run, type RunSummary } from '../../src/index.ts';

test('only a declared close-out session needs the hub before the done decision', () => {
  const review: LaneStep = { id: 'review', run: 'session', back: ['fix'] };
  const wrap: LaneStep = { id: 'wrap', run: 'session' };
  const finish: LaneStep = { id: 'finish', run: 'session' };
  assert.equal(wrapsUp('review', [review]), false);
  assert.equal(wrapsUp('finish', [finish]), false);
  assert.equal(wrapsUp('wrap', [wrap, review]), false);
  assert.equal(wrapsUp('review', [review, wrap]), false);
  assert.equal(wrapsUp('wrap', [review, wrap]), false);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: ['file:artifacts/wrap.md'] }]), true);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: [{ file: 'artifacts/wrap.md' }] }]), true);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: [{ evidence: 'artifacts/wrap.md' }] }]), false);
  assert.equal(wrapsUp('finish', [{ ...finish, owes: ['file:artifacts/wrap.md'] }, review]), false);
});

test('run summaries bucket review, fixup and verification rounds by the declared metric', async t => {
  const root = mkdtempSync(join(tmpdir(), 'completion-'));
  t.after(() => rmSync(root, { recursive: true }));
  const wi = 'W1';
  mkdirSync(join(root, wi));
  writeFileSync(join(root, wi, 'capsule.json'), JSON.stringify({ capsule_id: 'c1', created_at: '2026-12-08T10:00:00Z' }));
  const header = {
    lane: 'demo',
    steps: [
      { id: 'judge', run: 'session', metric: 'review' },
      { id: 'patch', run: 'session', metric: 'fixup' },
      { id: 'check', run: 'session', metric: 'verification' },
      { id: 'review', run: 'session' },
    ],
  };
  const handoffs = [
    { round: 1, status: 'done', header: { verdict: 'redo' } },
    { round: 3, status: 'done', header: {} },
    { round: 5, status: 'fail', header: {} },
    { round: 7, status: 'done', header: {} },
  ];
  writeFileSync(join(root, wi, 'handoffs.jsonl'), handoffs.map(row => JSON.stringify(row) + '\n').join(''));
  const at = (i: number) => `2026-12-08T10:0${i}:00Z`;
  const changes: LedgerEntry['change'][] = [
    { kind: 'run.opened', lane: { project: 'alpha', header, lane_pin: { source: 'factory', name: 'demo', version: 1, hash: 'sha256:abc' } }, settings: {} },
    { kind: 'step.started', step: 'judge', session: 's1' },
    { kind: 'step.handed_off', session: 's1' },
    { kind: 'decision', action: 'next', target: 'patch', why: 'go' },
    { kind: 'step.started', step: 'patch', session: 's2' },
    { kind: 'step.handed_off', session: 's2' },
    { kind: 'decision', action: 'next', target: 'check', why: 'go' },
    { kind: 'step.started', step: 'check', session: 's3' },
    { kind: 'step.handed_off', session: 's3' },
    { kind: 'decision', action: 'next', target: 'review', why: 'go' },
    { kind: 'step.started', step: 'review', session: 's4' },
    { kind: 'step.handed_off', session: 's4' },
    { kind: 'decision', action: 'done', why: 'complete' },
  ];
  const ledger: LedgerEntry[] = changes.map((change, i) => ({ seq: i + 1, at: at(i), change }));
  let written: unknown;
  const client = {
    async workItemNotes() { return { notes: [] }; },
    async getWorkItemRaw() { return JSON.stringify({ slug: 'alpha#1', project: 'alpha' }); },
    async writeRunSummary(_wi: string, summary: unknown) { written = summary; },
  } as unknown as Parameters<typeof completeRun>[0];
  await completeRun(client, 'm1', root, { wi, lane: { lane_pin: { source: 'factory', name: 'demo', version: 1, hash: 'sha256:abc' }, header } } as unknown as Run, ledger);
  const summary = written as {
    steps: { step: string }[];
    review: { rounds: { round: number; verdict: string }[]; first_pass: boolean | null; fixup: { runs: number; done: number } };
    verification: { rounds: { round: number; status: string }[]; first_red: boolean | null };
  };
  assert.deepEqual(summary.steps.map(row => row.step), ['judge', 'patch', 'check', 'review']);
  assert.deepEqual(summary.review.rounds.map(row => [row.round, row.verdict]), [[1, 'redo']]);
  assert.equal(summary.review.first_pass, false);
  assert.deepEqual(summary.review.fixup, { runs: 1, done: 1 });
  assert.deepEqual(summary.verification.rounds.map(row => [row.round, row.status]), [[5, 'fail']]);
  assert.equal(summary.verification.first_red, true);
});

test('a ticket parked and then finished is one run in the statistics', async t => {
  const root = mkdtempSync(join(tmpdir(), 'completion-'));
  t.after(() => rmSync(root, { recursive: true }));
  const wi = 'W1';
  mkdirSync(join(root, wi));
  const lane = { project: 'alpha', header: { lane: 'demo', steps: [{ id: 'build', run: 'session' }] },
    lane_pin: { source: 'factory', name: 'demo', version: 1, hash: 'sha256:abc' } };
  const run = { wi, lane } as unknown as Run;
  const ledger: LedgerEntry[] = [
    { seq: 1, at: '2026-12-08T10:00:00Z', change: { kind: 'run.opened', lane, settings: {} } },
    { seq: 2, at: '2026-12-08T10:01:00Z', change: { kind: 'decision', action: 'park', why: 'env: no key' } },
  ];
  const written: RunSummary[] = [];
  const claimed = ['2026-12-08T10:00:00Z', '2026-12-08T11:00:00Z'];
  const client = {
    async workItemNotes() { return { notes: [] }; },
    async getWorkItemRaw() { return JSON.stringify({ slug: 'alpha#1', project: 'alpha', session_started_at: claimed[written.length] }); },
    async writeRunSummary(_wi: string, summary: RunSummary) { written.push(summary); },
  } as unknown as Parameters<typeof completeRun>[0];
  // Each claim writes the capsule's identity again.
  const claim = (id: string, at: string) => writeFileSync(join(root, wi, 'capsule.json'), JSON.stringify({ capsule_id: id, created_at: at }));
  claim('c1', claimed[0]);
  await completeRun(client, 'm1', root, run, ledger, { status: 'parked', reason: 'parked:env: no key', reason_kind: 'parked' });
  claim('c2', claimed[1]);
  ledger.push({ seq: 3, at: claimed[1], change: { kind: 'run.resumed' } }, { seq: 4, at: '2026-12-08T11:05:00Z', change: { kind: 'decision', action: 'done', why: 'complete' } });
  await completeRun(client, 'm1', root, run, ledger);
  assert.deepEqual(written.map(s => s.outcome.status), ['parked', 'done']);
  assert.equal(written[0].capsule.id, written[1].capsule.id);
  const { overall } = laneStats(written);
  assert.equal(overall.tickets, 1);
  assert.deepEqual(overall.final, { done: 1, parked: 0, failed: 0 });
  assert.equal(overall.parked.tickets, 1);
});
