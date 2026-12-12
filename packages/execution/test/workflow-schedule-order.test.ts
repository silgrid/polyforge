// The host's half of the ready order and the claim judgement: readyOrder holds to the cases the AIHub's ready queue
// holds to (conformance/tables/ready-order.json); a host claims a work item that needs capabilities only when it has
// them, and none AIHub holds for it (another user's work item is held by AIHub, not judged here).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { claimJudgement, parseCapabilities, readyOrder, type ClaimFacts } from '../src/workflow/schedule-order.ts';

const repo = resolve(import.meta.dirname, '..', '..', '..');

test('readyOrder holds to conformance/tables/ready-order.json', { timeout: 10_000 }, () => {
  const doc = JSON.parse(readFileSync(join(repo, 'conformance', 'tables', 'ready-order.json'), 'utf8')) as {
    cases: { name: string; rows: { id: string; waited_by: number; priority: string; created_at: string }[]; order: string[] }[];
  };
  for (const c of doc.cases) {
    const got = readyOrder(c.rows, (r) => ({ waitedBy: r.waited_by, priority: r.priority, createdAt: r.created_at })).map((r) => r.id);
    assert.deepEqual(got, c.order, c.name);
  }
});

const base: ClaimFacts = { heldBy: '', required: [], declared: new Set(['gui']), have: new Set<string>() };

test('a work item nothing holds and needing nothing is claimed at once, whoever filed it', { timeout: 10_000 }, () => {
  assert.deepEqual(claimJudgement(base), { claim: true, reason: '' });
});
test('capabilities: undeclared, unchecked or missing ones keep a host off; declared and present ones let it claim', { timeout: 10_000 }, () => {
  const own = base;
  assert.match(claimJudgement({ ...own, required: ['gpu'] }).reason, /no repository of the project declares/);
  assert.match(claimJudgement({ ...own, required: ['gui'], have: null }).reason, /not checked its capabilities yet/);
  assert.match(claimJudgement({ ...own, required: ['gui'] }).reason, /lacks the capabilities gui/);
  assert.equal(claimJudgement({ ...own, required: ['gui'], have: new Set(['gui']) }).claim, true);
});

test('a row AIHub holds is not claimed, whoever\'s it is and whatever the host has', { timeout: 10_000 }, () => {
  const why = 'foundational alpha#2 goes first on component app:core';
  assert.deepEqual(claimJudgement({ ...base, heldBy: why }), { claim: false, reason: why });
  assert.deepEqual(claimJudgement({ ...base, heldBy: why, required: ['gpu'] }), { claim: false, reason: why }, 'the hold is said before the capabilities');
});

test('parseCapabilities: the declaration\'s shape', { timeout: 10_000 }, () => {
  assert.deepEqual(parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"gui","label":"a display","check":"test -n \\"$DISPLAY\\""}]}'),
    [{ id: 'gui', label: 'a display', check: 'test -n "$DISPLAY"' }]);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/2","capabilities":[]}'), /format/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"GUI","check":"x"}]}'), /id/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[{"id":"a","check":"x"},{"id":"a","check":"y"}]}'), /twice/);
  assert.throws(() => parseCapabilities('{"format":"pf-capabilities/1","capabilities":[],"extra":1}'), /unknown key/);
});
