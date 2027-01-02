import assert from 'node:assert/strict';
import test from 'node:test';
import { isTicketLane, runText, workflowChanges } from '../src/workflow/model.ts';

test('workflowChanges marks only an inserted line in body and brief files', () => {
  const header = { format: 1 as const, lane: 'a', summary: 'old', steps: [{ id: 'work', run: 'session' as const, brief: 'do.md' }] };
  const before = {
    name: 'a',
    summary: 'old',
    header,
    body: '第一行\n第二行\n第三行',
    files: { 'do.md': '说明一\n说明二\n说明三' },
  };
  const after = {
    ...before,
    summary: 'new',
    body: '第一行\n插入行\n第二行\n第三行',
    files: { 'do.md': '说明一\n新增说明\n说明二\n说明三' },
  };
  const changes = workflowChanges(before, after);
  assert.deepEqual(changes.map(section => section.part), ['说明', '正文', '说明文件 do.md']);
  assert.deepEqual(changes[0]!.lines, [
    { change: 'remove', text: 'old' },
    { change: 'add', text: 'new' },
  ]);
  assert.deepEqual(changes[1]!.lines, [
    { text: '第一行' },
    { change: 'add', text: '插入行' },
    { text: '第二行' },
    { text: '第三行' },
  ]);
  assert.deepEqual(changes[2]!.lines, [
    { text: '说明一' },
    { change: 'add', text: '新增说明' },
    { text: '说明二' },
    { text: '说明三' },
  ]);
});

test('workflowChanges diffs individual step owes lines without JSON strings', () => {
  const beforeHeader = {
    format: 1 as const,
    lane: 'dev',
    summary: '开发',
    steps: [{
      id: 'build',
      run: 'session' as const,
      brief: 'steps/build.md',
      owes: [{ file: 'artifacts/plan.md' }, { evidence: 'plan-full' }, { handoff: 'summary' }],
    }],
  };
  const afterHeader = {
    ...beforeHeader,
    steps: [{
      ...beforeHeader.steps[0]!,
      owes: [{ file: 'artifacts/plan.md' }, { evidence: 'plan-light' }, { handoff: 'summary' }],
    }],
  };
  const changes = workflowChanges(
    { name: 'dev', summary: '开发', header: beforeHeader, body: '', files: {} },
    { name: 'dev', summary: '开发', header: afterHeader, body: '', files: {} },
  );
  assert.equal(changes.length, 1);
  assert.equal(changes[0]!.part, '步骤 build');
  const changed = changes[0]!.lines.filter(line => line.change);
  assert.deepEqual(changed, [
    { change: 'remove', text: '要交：evidence:plan-full' },
    { change: 'add', text: '要交：evidence:plan-light' },
  ]);
  assert.ok(changes[0]!.lines.every(line => !line.text.includes('{') && !line.text.includes('[')));
});

test('workflowChanges reports a step order change when only two steps are swapped', () => {
  const stepA = { id: 'collect', run: 'scripts/collect.ts' as const, budget: '10m' };
  const stepB = { id: 'write', run: 'session' as const, brief: 'steps/write.md' };
  const before = {
    name: 'weekly',
    summary: '周报',
    header: { format: 1 as const, lane: 'weekly', summary: '周报', steps: [stepA, stepB] },
    body: '',
    files: {},
  };
  const after = {
    ...before,
    header: { ...before.header, steps: [stepB, stepA] },
  };
  const changes = workflowChanges(before, after);
  assert.deepEqual(changes.map(section => section.part), ['步骤顺序']);
  assert.ok(changes[0]!.lines.some(line => line.change === 'add' || line.change === 'remove'));
});

test('workflowChanges returns empty when only list numbering changes or content is equal', () => {
  const header = { format: 1 as const, lane: 'a', summary: 's', steps: [{ id: 'work', run: 'session' as const }] };
  const before = { name: 'a', summary: 's', header, body: '1. 甲\n2. 乙', files: { 'do.md': '1. 步骤一\n2. 步骤二' } };
  const renumbered = { name: 'a', summary: 's', header, body: '1. 甲\n3. 乙', files: { 'do.md': '1. 步骤一\n9. 步骤二' } };
  assert.deepEqual(workflowChanges(before, renumbered), []);
  assert.deepEqual(workflowChanges(before, before), []);
});

test('workflowChanges reports added and removed empty files instead of treating them as equal', () => {
  const header = { format: 1 as const, lane: 'a', summary: 's', steps: [{ id: 'work', run: 'session' as const }] };
  const base = { name: 'a', summary: 's', header, body: '', files: {} };
  const withEmpty = { name: 'a', summary: 's', header, body: '', files: { 'steps/empty.md': '' } };
  assert.deepEqual(workflowChanges(base, withEmpty), [
    { part: '说明文件 steps/empty.md', lines: [{ change: 'add', text: '（空文件）' }] },
  ]);
  assert.deepEqual(workflowChanges(withEmpty, base), [
    { part: '说明文件 steps/empty.md', lines: [{ change: 'remove', text: '（空文件）' }] },
  ]);
  assert.deepEqual(workflowChanges(withEmpty, withEmpty), []);
});

test('workflowChanges uses standalone return wording unless the lane requires a ticket', () => {
  const standaloneBefore = {
    format: 1 as const,
    lane: 'weekly',
    summary: '周报',
    acceptance: 'none' as const,
    steps: [
      { id: 'collect', run: 'scripts/collect.ts' as const, budget: '10m' },
      { id: 'write', run: 'session' as const, brief: 'steps/write.md' },
    ],
  };
  const standaloneAfter = {
    ...standaloneBefore,
    steps: [
      standaloneBefore.steps[0]!,
      { id: 'write', run: 'session' as const, brief: 'steps/write.md', back: ['collect'] },
    ],
  };
  assert.equal(isTicketLane(standaloneAfter), false);
  const standaloneDiff = workflowChanges(
    { name: 'weekly', summary: '周报', header: standaloneBefore, body: '', files: {} },
    { name: 'weekly', summary: '周报', header: standaloneAfter, body: '', files: {} },
  );
  assert.equal(standaloneDiff.length, 1);
  assert.equal(standaloneDiff[0]!.part, '步骤 write');
  assert.deepEqual(standaloneDiff[0]!.lines.filter(line => line.change), [{ change: 'add', text: '退回：collect' }]);
  assert.ok(standaloneDiff[0]!.lines.every(line => !line.text.includes('返工')));

  const ticketBefore = {
    format: 1 as const,
    lane: 'develop',
    summary: '开发',
    steps: [
      { id: 'build', run: 'session' as const, brief: 'steps/build.md' },
      { id: 'review', run: 'session' as const, brief: 'steps/review.md' },
      { id: 'merge', run: 'tool:merge' as const },
    ],
  };
  const ticketAfter = {
    ...ticketBefore,
    steps: [
      ticketBefore.steps[0]!,
      { id: 'review', run: 'session' as const, brief: 'steps/review.md', back: ['build'] },
      ticketBefore.steps[2]!,
    ],
  };
  assert.equal(isTicketLane(ticketAfter), true);
  const ticketDiff = workflowChanges(
    { name: 'develop', summary: '开发', header: ticketBefore, body: '', files: {} },
    { name: 'develop', summary: '开发', header: ticketAfter, body: '', files: {} },
  );
  assert.equal(ticketDiff.length, 1);
  assert.equal(ticketDiff[0]!.part, '步骤 review');
  assert.deepEqual(ticketDiff[0]!.lines.filter(line => line.change), [{ change: 'add', text: '返工：build' }]);
});

test('runText looks up action labels by name and falls back to the raw action name', () => {
  assert.equal(runText({ id: 'a', run: 'session' }), '会话');
  assert.equal(runText({ id: 'b', run: 'scripts/collect.ts' }), '脚本 · collect.ts');
  assert.equal(runText({ id: 'c', run: 'tool:sync' }), '工具 · 同步');
  assert.equal(runText({ id: 'd', run: 'tool:publish' }), '工具 · 发布');
  assert.equal(runText({ id: 'e', run: 'tool:merge' }), '工具 · 合入');
  assert.equal(runText({ id: 'f', run: 'tool:fetch-news' as never }), '工具 · fetch-news');
});
