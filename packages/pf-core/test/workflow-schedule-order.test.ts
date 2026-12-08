// The host's half of the ready order and the claim judgement: readyOrder holds to the cases the AIHub's ready queue
// holds to (conformance/tables/ready-order.json); a host claims a work item that needs capabilities only when it has
// them, and another user's work item (its claim_for user's, else its reporter's) only after the grace.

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

const base: ClaimFacts = {
  heldBy: '', operator: 'usr_me', reporter: 'usr_other', claimFor: '', firstSeenMs: 0, nowMs: 0, graceMs: 600_000,
  required: [], declared: new Set(['gui']), have: new Set<string>(), operatorsUp: new Set(['usr_me', 'usr_other', 'usr_fixer']),
};

test('another user\'s work item waits out the grace; one\'s own and the assigned one\'s go at once', { timeout: 10_000 }, () => {
  assert.equal(claimJudgement({ ...base, nowMs: 599_999 }).claim, false);
  assert.match(claimJudgement({ ...base, nowMs: 599_000 }).reason, /reporter's host for 1s more/);
  assert.equal(claimJudgement({ ...base, nowMs: 600_000 }).claim, true);
  assert.equal(claimJudgement({ ...base, reporter: 'usr_me' }).claim, true);
  assert.equal(claimJudgement({ ...base, reporter: 'usr_me', claimFor: 'usr_fixer' }).claim, false, 'claim_for outranks the reporter');
  assert.equal(claimJudgement({ ...base, claimFor: 'usr_me' }).claim, true);
  assert.equal(claimJudgement({ ...base, operator: '' }).claim, true, 'an operator not known yet keeps no head start');
  assert.equal(claimJudgement({ ...base, operatorsUp: new Set(['usr_me']) }).claim, true, 'a reporter with no host up gets no head start');
  assert.equal(claimJudgement({ ...base, operatorsUp: null }).claim, true, 'nor when the hosts up are unknown');
});

test('capabilities: undeclared, unchecked or missing ones keep a host off; declared and present ones let it claim', { timeout: 10_000 }, () => {
  const own = { ...base, reporter: 'usr_me' };
  assert.match(claimJudgement({ ...own, required: ['gpu'] }).reason, /no repository of the project declares/);
  assert.match(claimJudgement({ ...own, required: ['gui'], have: null }).reason, /not checked its capabilities yet/);
  assert.match(claimJudgement({ ...own, required: ['gui'] }).reason, /lacks the capabilities gui/);
  assert.equal(claimJudgement({ ...own, required: ['gui'], have: new Set(['gui']) }).claim, true);
});

test('a row AIHub holds is not claimed, whoever\'s it is and whatever the host has', { timeout: 10_000 }, () => {
  const why = 'foundational alpha#2 goes first on component app:core';
  assert.deepEqual(claimJudgement({ ...base, reporter: 'usr_me', heldBy: why }), { claim: false, reason: why });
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
