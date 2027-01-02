import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { TICKET_LANE_FIELDS, type LanePipeline, type LaneStep } from '@polyforge/contract';
import { parseHeader } from '@polyforge/workflow/model';
import {
  layoutLaneDag,
  rectsOverlap,
  segmentIntersectsRect,
  wrapIdentifier,
  type DagLayout,
  type DagPoint,
  type DagRect,
} from '../src/workflow/dag-layout.ts';
import { pipelineSummaryText, unitBadge } from '../src/workflow/pipeline-summary.ts';

const sevenStepFixture: { steps: LaneStep[]; pipelines: LanePipeline[] } = {
  pipelines: [
    { steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/build/units.json' },
  ],
  steps: [
    { id: 'build', run: 'session', brief: 'steps/build.md', budget: '180m' },
    {
      id: 'review',
      run: 'session',
      brief: 'steps/review.md',
      metric: 'review',
      back: ['build'],
      next: [{ to: 'sync', when: '全部审过' }],
    },
    { id: 'sync', run: 'tool:sync', brief: 'steps/sync.md' },
    {
      id: 'verify',
      run: 'scripts/verify.ts',
      metric: 'verification',
      back: ['build'],
      budget: '150m',
      next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }],
    },
    {
      id: 'diagnose',
      run: 'session',
      brief: 'steps/diagnose.md',
      back: ['build'],
      next: [{ to: 'publish', when: '补跑通过' }],
    },
    { id: 'publish', run: 'tool:publish', back: ['build'] },
    { id: 'merge', run: 'tool:merge', back: ['sync'], next: [] },
  ],
};

const legacyLinearSteps: LaneStep[] = [
  { id: 'prepare', run: 'session', brief: 'steps/prepare.md', budget: '30m' },
  { id: 'review', run: 'session', brief: 'steps/review.md', back: ['prepare'] },
  { id: 'publish', run: 'tool:publish' },
];

const diamondSteps: LaneStep[] = [
  { id: 'define', run: 'session', brief: 'steps/a.md', next: ['code', 'rival', 'data'] },
  { id: 'code', run: 'session', brief: 'steps/a.md', next: ['summary'] },
  { id: 'rival', run: 'session', brief: 'steps/a.md', next: ['summary'] },
  { id: 'data', run: 'scripts/data.ts', budget: '10m', next: ['summary'] },
  { id: 'summary', run: 'session', brief: 'steps/a.md', next: ['review'] },
  {
    id: 'review',
    run: 'session',
    brief: 'steps/a.md',
    back: ['define'],
    next: [{ to: 'publish', when: '通过' }, { to: 'archive', when: '不通过' }],
  },
  { id: 'publish', run: 'tool:publish', next: [] },
  { id: 'archive', run: 'tool:merge', next: [] },
];

function allEdgeSegments(layout: DagLayout): { kind: string; a: DagPoint; b: DagPoint }[] {
  const segs: { kind: string; a: DagPoint; b: DagPoint }[] = [];
  for (const edge of layout.edges) {
    for (let i = 0; i < edge.points.length - 1; i++) {
      segs.push({ kind: `fwd:${edge.from}->${edge.to}`, a: edge.points[i]!, b: edge.points[i + 1]! });
    }
  }
  for (const back of layout.backs) {
    for (let i = 0; i < back.trunkPoints.length - 1; i++) {
      segs.push({ kind: `trunk:${back.to}`, a: back.trunkPoints[i]!, b: back.trunkPoints[i + 1]! });
    }
    for (const spur of back.spurs) {
      for (let i = 0; i < spur.points.length - 1; i++) {
        segs.push({ kind: `spur:${spur.from}->${back.to}`, a: spur.points[i]!, b: spur.points[i + 1]! });
      }
    }
  }
  return segs;
}

function assertCleanGeometry(layout: DagLayout, name: string) {
  assert.ok(layout.width > 0 && layout.height > 0, `${name}: positive bounds`);
  for (let i = 0; i < layout.nodes.length; i++) {
    const a = layout.nodes[i]!;
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= layout.width + 0.5 && a.y + a.height <= layout.height + 0.5,
      `${name}: node ${a.id} inside viewBox`);
    for (let j = i + 1; j < layout.nodes.length; j++) {
      const b = layout.nodes[j]!;
      assert.equal(rectsOverlap(a, b, 0), false, `${name}: nodes ${a.id} and ${b.id} overlap`);
    }
  }
  for (const group of layout.groups) {
    for (const stepId of group.steps) {
      const node = layout.nodes.find(item => item.id === stepId)!;
      assert.ok(node.x >= group.x && node.y >= group.y
        && node.x + node.width <= group.x + group.width
        && node.y + node.height <= group.y + group.height,
      `${name}: group encloses ${stepId}`);
    }
  }
  const segs = allEdgeSegments(layout);
  for (const back of layout.backs) {
    const checkPoints = (pts: readonly DagPoint[], skip: ReadonlySet<string>, tag: string) => {
      for (let i = 0; i < pts.length - 1; i++) {
        for (const node of layout.nodes) {
          if (skip.has(node.id)) continue;
          assert.equal(segmentIntersectsRect(pts[i]!, pts[i + 1]!, node, 0), false,
            `${name}: ${tag} crosses node ${node.id}`);
        }
      }
    };
    checkPoints(back.trunkPoints, new Set([back.to]), `trunk->${back.to}`);
    for (const spur of back.spurs) {
      checkPoints(spur.points, new Set([spur.from]), `spur:${spur.from}->${back.to}`);
    }
  }
  const labels: { name: string; box: DagRect }[] = [
    ...layout.edges.flatMap(edge => edge.label ? [{ name: `edge:${edge.from}->${edge.to}`, box: edge.label.box }] : []),
    ...layout.backs.map(back => ({ name: `back:${back.to}`, box: back.label.box })),
    ...layout.groups.map(group => ({ name: `group:${group.index}`, box: group.labelBox })),
  ];
  for (const label of labels) {
    assert.ok(label.box.x >= 0 && label.box.y >= 0
      && label.box.x + label.box.width <= layout.width + 0.5
      && label.box.y + label.box.height <= layout.height + 0.5,
    `${name}: label ${label.name} inside viewBox`);
    for (const node of layout.nodes) {
      assert.equal(rectsOverlap(label.box, node, 2), false,
        `${name}: label ${label.name} collides with node ${node.id}`);
    }
    for (const seg of segs) {
      assert.equal(segmentIntersectsRect(seg.a, seg.b, label.box, 2), false,
        `${name}: label ${label.name} collides with segment ${seg.kind}`);
    }
  }
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      assert.equal(rectsOverlap(labels[i]!.box, labels[j]!.box, 2), false,
        `${name}: labels ${labels[i]!.name} and ${labels[j]!.name} overlap`);
    }
  }
}

test('layoutLaneDag lays out seven-step pipeline DAG, legacy linear lane, and diamond lane cleanly in LR and TB', () => {
  for (const direction of ['LR', 'TB'] as const) {
    const seven = layoutLaneDag({ ...sevenStepFixture, direction });
    assertCleanGeometry(seven, `seven-${direction}`);
    assert.equal(seven.groups.length, 1);
    assert.deepEqual(seven.groups[0]!.steps, ['build', 'review']);
    assert.equal(seven.nodes.find(n => n.id === 'diagnose')?.conditional, true);
    assert.equal(seven.nodes.find(n => n.id === 'build')?.concurrent, true);
    assert.equal(seven.nodes.find(n => n.id === 'review')?.concurrent, false);
    const buildTrunk = seven.backs.find(b => b.to === 'build');
    assert.ok(buildTrunk, `seven-${direction}: merged back trunk to build`);
    assert.deepEqual([...buildTrunk.froms].sort(), ['diagnose', 'publish', 'review', 'verify']);
    assert.equal(seven.backs.filter(b => b.to === 'build').length, 1);
    assert.equal(seven.edges.find(e => e.from === 'review' && e.to === 'sync')?.label?.text, '全部审过');

    const legacy = layoutLaneDag({ steps: legacyLinearSteps, direction });
    assertCleanGeometry(legacy, `legacy-${direction}`);
    assert.equal(legacy.groups.length, 0);
    assert.equal(legacy.backs.length, 1);

    const diamond = layoutLaneDag({ steps: diamondSteps, direction });
    assertCleanGeometry(diamond, `diamond-${direction}`);
    assert.equal(diamond.nodes.find(n => n.id === 'publish')?.conditional, true);
    assert.equal(diamond.nodes.find(n => n.id === 'archive')?.conditional, true);
    assert.equal(diamond.nodes.find(n => n.id === 'code')?.conditional, false);

    const middleBranchBack: LaneStep[] = [
      { id: 'define', run: 'session', brief: 'steps/a.md', next: ['a', 'b', 'c'] },
      { id: 'a', run: 'session', brief: 'steps/a.md', next: ['end'] },
      { id: 'b', run: 'session', brief: 'steps/a.md', back: ['define'], next: ['end'] },
      { id: 'c', run: 'session', brief: 'steps/a.md', next: ['end'] },
      { id: 'end', run: 'session', brief: 'steps/a.md', next: [] },
    ];
    assertCleanGeometry(layoutLaneDag({ steps: middleBranchBack, direction }), `middle-branch-${direction}`);

    const multiBackSteps: LaneStep[] = ['prepare', 'check', 'review', 'verify', 'merge'].map((id, idx) => ({
      id,
      run: 'session' as const,
      brief: 'steps/a.md',
      ...(idx >= 2 ? { back: ['prepare', 'check'] } : {}),
    }));
    assertCleanGeometry(layoutLaneDag({ steps: multiBackSteps, direction }), `multi-back-${direction}`);

    const pipeEntrySteps: LaneStep[] = ['prepare', 'build', 'review', 'done'].map(id => ({
      id,
      run: 'session' as const,
      brief: 'steps/a.md',
    }));
    assertCleanGeometry(layoutLaneDag({
      steps: pipeEntrySteps,
      pipelines: [{ steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/units.json' }],
      direction,
    }), `pipe-entry-${direction}`);

    const pipeJoinSteps: LaneStep[] = [
      { id: 'define', run: 'session', brief: 'steps/a.md', next: ['prep0', 'prep1'] },
      { id: 'prep0', run: 'session', brief: 'steps/a.md', next: ['build'] },
      { id: 'prep1', run: 'session', brief: 'steps/a.md', next: ['build'] },
      { id: 'build', run: 'session', brief: 'steps/a.md' },
      { id: 'review', run: 'session', brief: 'steps/a.md' },
      { id: 'done', run: 'session', brief: 'steps/a.md', next: [] },
    ];
    assertCleanGeometry(layoutLaneDag({
      steps: pipeJoinSteps,
      pipelines: [{ steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/units.json' }],
      direction,
    }), `pipe-join-${direction}`);
  }
});

test('wrapIdentifier preserves full step id across lines and unitBadge respects state over incompatible notes', () => {
  const longId = 'verify-production-repository-and-client-synchronization';
  const lines = wrapIdentifier(longId, 22);
  assert.ok(lines.length > 1);
  assert.equal(lines.join(''), longId);
  assert.ok(lines.every(line => line.length <= 22));

  assert.deepEqual(unitBadge({ id: 'u1', label: 'u1', step: 'review', state: 'done', note: '已合入' }),
    { kind: 'merged', text: '已合入' });
  assert.deepEqual(unitBadge({ id: 'u2', label: 'u2', step: 'review', state: 'done', note: '已审过' }),
    { kind: 'reviewed', text: '已审过' });
  assert.deepEqual(unitBadge({ id: 'u3', label: 'u3', step: 'review', state: 'failed', note: '没审过' }),
    { kind: 'failed', text: '没审过' });
  assert.deepEqual(unitBadge({ id: 'u4', label: 'u4', step: 'review', state: 'failed', note: '已合入' }),
    { kind: 'failed', text: '失败', extraNote: '已合入' });
  assert.deepEqual(unitBadge({ id: 'u5', label: 'u5', step: 'build', state: 'rework', note: '等待依赖' }),
    { kind: 'rework', text: '退回修改', extraNote: '等待依赖' });

  const summary = pipelineSummaryText({
    progress: 'artifacts/units.json',
    steps: ['build', 'review'],
    status: 'ok',
    units: [
      { id: 'u4', label: 'u4', step: 'review', state: 'failed', note: '已合入' },
      { id: 'u5', label: 'u5', step: 'build', state: 'rework', note: '等待依赖' },
    ],
  });
  assert.ok(!summary.includes('已合入'));
  assert.ok(summary.includes('1 个失败'));
  assert.ok(summary.includes('1 个退回修改'));
});

test('layoutLaneDag lays out real built-in workflows/develop/LANE.md cleanly in LR and TB', () => {
  const raw = readFileSync(new URL('../../../workflows/develop/LANE.md', import.meta.url), 'utf8');
  const header = parseHeader(raw, 'develop', TICKET_LANE_FIELDS);
  for (const direction of ['LR', 'TB'] as const) {
    const layout = layoutLaneDag({
      steps: header.steps,
      pipelines: header.pipelines,
      direction,
    });
    assertCleanGeometry(layout, `builtin-develop-${direction}`);
    assert.equal(layout.groups.length, 1);
    assert.deepEqual(layout.groups[0]!.steps, ['build', 'review']);
    assert.equal(layout.nodes.find(n => n.id === 'diagnose')?.conditional, true);
    assert.equal(layout.nodes.find(n => n.id === 'build')?.concurrent, true);
    assert.equal(layout.nodes.find(n => n.id === 'review')?.concurrent, false);
    const buildTrunk = layout.backs.find(b => b.to === 'build');
    assert.ok(buildTrunk);
    assert.deepEqual([...buildTrunk.froms].sort(), ['diagnose', 'publish', 'review', 'verify']);
    assert.equal(layout.edges.find(e => e.from === 'review' && e.to === 'sync')?.label?.text, '全部审过');
  }
});
