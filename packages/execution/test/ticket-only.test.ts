import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketOnly } from '@polyforge/execution';

test('a workflow that needs a ticket is told everything it needs one for', () => {
  assert.equal(ticketOnly.refusal('ship', { tools: ['sync', 'merge'], branch: 'ship/{id}', verbs: [{ step: 'try', names: ['note'] }],
    evidence: [{ step: 'try', names: ['plan-light', 'plan-full'] }, { names: ['plan-fast'] }] }),
  'ship 要有工单才能跑：sync、merge 是工单的工具步骤，branch（ship/{id}）是工单的代码分支，try 要改工单（note），try 欠 plan-light、plan-full 证据，done 欠 plan-fast 证据。请用 pf submit。');
  assert.equal(ticketOnly.refusal('ship', { tools: [], verbs: [], evidence: [{ step: 'try', names: ['plan-light'] }] }), 'ship 要有工单才能跑：try 欠 plan-light 证据。请用 pf submit。');
  assert.equal(ticketOnly.place(undefined, {}), undefined);
  assert.throws(() => ticketOnly.place(undefined, { repo: 'none' }), /Unknown repository: none/);
});
