import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conditionalBranchWhen,
  conditionalSteps,
  findForwardCycle,
  forwardEdges,
  mainPathSteps,
  parsePipelineProgress,
  type CoreLaneStep,
} from '@polyforge/contract';

const step = (id: string, next?: CoreLaneStep['next']): Pick<CoreLaneStep, 'id' | 'next'> =>
  next === undefined ? { id } : { id, next };

const sevenSteps = [
  step('build'),
  step('review', [{ to: 'sync', when: '全部审过' }]),
  step('sync'),
  step('verify', [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }]),
  step('diagnose', [{ to: 'publish', when: '补跑通过' }]),
  step('publish'),
  step('merge', []),
];

const diamondSteps = [
  step('define', ['code', 'rival', 'data']),
  step('code', ['summary']),
  step('rival', ['summary']),
  step('data', ['summary']),
  step('summary', ['review']),
  step('review', [{ to: 'publish', when: '通过' }, { to: 'archive', when: '不通过' }]),
  step('publish', []),
  step('archive', []),
];

test('forwardEdges uses implicit sequential edges when next is omitted and respects explicit next', () => {
  const linear = [step('a'), step('b'), step('c')];
  assert.deepEqual(forwardEdges(linear), [
    { from: 'a', to: 'b', implicit: true },
    { from: 'b', to: 'c', implicit: true },
  ]);
  assert.deepEqual(forwardEdges(sevenSteps), [
    { from: 'build', to: 'review', implicit: true },
    { from: 'review', to: 'sync', when: '全部审过' },
    { from: 'sync', to: 'verify', implicit: true },
    { from: 'verify', to: 'publish', when: '全部通过' },
    { from: 'verify', to: 'diagnose', when: '没过' },
    { from: 'diagnose', to: 'publish', when: '补跑通过' },
    { from: 'publish', to: 'merge', implicit: true },
  ]);
  assert.deepEqual(forwardEdges([step('a', []), step('b')]), []);
});

test('conditionalSteps and mainPathSteps identify reconverging branches and divergent conditional terminals', () => {
  const linear = [step('a'), step('b'), step('c')];
  assert.deepEqual([...conditionalSteps(linear)], []);
  assert.deepEqual(mainPathSteps(linear).map(s => s.id), ['a', 'b', 'c']);

  assert.deepEqual([...conditionalSteps(sevenSteps)], ['diagnose']);
  assert.equal(conditionalBranchWhen(sevenSteps).get('diagnose'), '没过');
  assert.deepEqual(mainPathSteps(sevenSteps).map(s => s.id), ['build', 'review', 'sync', 'verify', 'publish', 'merge']);

  assert.deepEqual([...conditionalSteps(diamondSteps)].sort(), ['archive', 'publish']);
  assert.equal(conditionalBranchWhen(diamondSteps).get('publish'), '通过');
  assert.equal(conditionalBranchWhen(diamondSteps).get('archive'), '不通过');
  assert.deepEqual(mainPathSteps(diamondSteps).map(s => s.id), ['define', 'code', 'rival', 'data', 'summary', 'review']);

  const mixedReconverge = [
    step('verify', [{ to: 'publish', when: 'ok' }, { to: 'diagnose', when: 'failed' }, 'manual']),
    step('diagnose', ['publish']),
    step('manual', ['publish']),
    step('publish', []),
  ];
  assert.deepEqual([...conditionalSteps(mixedReconverge)].sort(), ['diagnose', 'manual']);
  assert.equal(conditionalBranchWhen(mixedReconverge).get('diagnose'), 'failed');
  assert.equal(conditionalBranchWhen(mixedReconverge).get('manual'), undefined);
  assert.deepEqual(mainPathSteps(mixedReconverge).map(s => s.id), ['verify', 'publish']);

  const mixedDivergent = [
    step('review', [{ to: 'publish', when: 'pass' }, 'archive']),
    step('publish', []),
    step('archive', []),
  ];
  assert.deepEqual([...conditionalSteps(mixedDivergent)].sort(), ['archive', 'publish']);
  assert.equal(conditionalBranchWhen(mixedDivergent).get('publish'), 'pass');
  assert.equal(conditionalBranchWhen(mixedDivergent).get('archive'), undefined);
  assert.deepEqual(mainPathSteps(mixedDivergent).map(s => s.id), ['review']);
});

test('findForwardCycle returns null for DAGs and names cycle nodes when forward edges loop', () => {
  assert.equal(findForwardCycle(sevenSteps), undefined);
  assert.equal(findForwardCycle(diamondSteps), undefined);
  const twoCycle = findForwardCycle([step('a', ['b']), step('b', ['a'])]);
  assert.ok(twoCycle && twoCycle.includes('a') && twoCycle.includes('b'));
  const threeCycle = findForwardCycle([step('a', ['b']), step('b', ['c']), step('c', ['a'])]);
  assert.ok(threeCycle && threeCycle.includes('a') && threeCycle.includes('b') && threeCycle.includes('c'));
});

test('parsePipelineProgress accepts format 1 with resume fields, notes, and empty lists, and rejects invalid shapes', () => {
  const steps = ['build', 'review'];
  assert.deepEqual(parsePipelineProgress({ format: 1, units: [] }, steps), { ok: true, units: [] });
  const parsed = parsePipelineProgress({
    format: 1,
    units: [
      {
        id: 'u1',
        label: '单元 1',
        step: 'review',
        state: 'done',
        note: '已审过',
        repo: 'polyforge',
        ac: ['AC1'],
        status: '通过',
        reviewed_commit: 'abc123',
      },
      {
        id: 'u2',
        step: 'build',
        state: 'waiting',
        waiting_for: ['u1'],
      },
    ],
  }, steps);
  assert.deepEqual(parsed, {
    ok: true,
    units: [
      { id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已审过' },
      { id: 'u2', label: 'u2', step: 'build', state: 'waiting', waiting_for: ['u1'] },
    ],
  });

  for (const [name, bad] of [
    ['legacy array', [{ id: 'u1', step: 'build', state: 'running' }]],
    ['missing format', { units: [] }],
    ['wrong format', { format: 2, units: [] }],
    ['non-array units', { format: 1, units: {} }],
    ['unknown step', { format: 1, units: [{ id: 'u1', step: 'sync', state: 'running' }] }],
    ['non-coercible object step', { format: 1, units: [{ id: 'u1', step: { toString: 'x' }, state: 'running' }] }],
    ['invalid state', { format: 1, units: [{ id: 'u1', step: 'build', state: 'working' }] }],
    ['non-coercible object state', { format: 1, units: [{ id: 'u1', step: 'build', state: { toString: 'x' } }] }],
    ['duplicate id', {
      format: 1,
      units: [
        { id: 'u1', step: 'build', state: 'running' },
        { id: 'u1', step: 'review', state: 'done' },
      ],
    }],
    ['multiline note', { format: 1, units: [{ id: 'u1', step: 'build', state: 'running', note: 'a\nb' }] }],
    ['empty label', { format: 1, units: [{ id: 'u1', label: '  ', step: 'build', state: 'running' }] }],
    ['bad waiting_for', { format: 1, units: [{ id: 'u1', step: 'build', state: 'waiting', waiting_for: [''] }] }],
  ] as const) {
    const result = parsePipelineProgress(bad, steps);
    assert.equal(result.ok, false, name);
    assert.ok(!result.ok && result.error.length > 0, name);
  }
});
