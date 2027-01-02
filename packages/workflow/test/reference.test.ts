// carries: docs/reference/workflow-contract.md
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { LANE_FORMAT, TICKET_LANE_FIELDS, type LaneHeader, type LaneStep } from '@polyforge/contract';
import { authoringErrors, validateHeader } from '../index.ts';

const reference = await readFile(new URL('../../../docs/reference/workflow-contract.md', import.meta.url), 'utf8');

test('the workflow reference documents every format and step key', () => {
  const header: Record<keyof LaneHeader, true> = {
    lane: true, format: true, summary: true, max_rework: true, acceptance: true,
    exclusive: true, branch: true, fits: true, params: true, done: true, pipelines: true, steps: true,
  };
  const step: Record<keyof LaneStep, true> = {
    id: true, run: true, brief: true, budget: true, back: true, next: true, inputs: true, actions: true, owes: true, fields: true, access: true, metric: true, hub: true, interrupt: true,
  };
  assert.ok(reference.includes(`## 车道格式 ${LANE_FORMAT}\n`));
  for (const [title, keys] of [['Header keys', header], ['Step keys', step]] as const) {
    const section = reference.split(`### ${title}\n`)[1]?.split(/^##/m)[0] ?? '';
    assert.deepEqual([...section.matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]).sort(), Object.keys(keys).sort());
  }
  for (const key of Object.keys(TICKET_LANE_FIELDS.header)) assert.ok(key in header, key);
  for (const key of Object.keys(TICKET_LANE_FIELDS.step)) assert.ok(key in step, key);
});

test('the documented notes lane has a valid header, six instructions and both session briefs', () => {
  const example = reference.split('### A user lane, end to end\n')[1].split('\n## Installed lanes')[0];
  const files = new Map([...example.matchAll(/^```markdown (\S+)\n([\s\S]*?)^```$/gm)].map(m => [m[1], m[2]]));
  const md = files.get('LANE.md');
  assert.ok(md);
  const header = validateHeader(md, files.keys(), 'notes');
  assert.deepEqual(authoringErrors(header), []);
  assert.deepEqual(header.steps.map(s => [s.id, s.run, s.brief]), [
    ['draft', 'session', 'steps/draft.md'], ['check', 'session', 'steps/check.md'],
  ]);
  for (const s of header.steps) assert.match(files.get(s.brief!)!, /pf step handoff --status done/);
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map(m => m[1]),
    ['目标', '正常路径', '步骤', '何时问人', '硬底线', '返工与停票']);
});
