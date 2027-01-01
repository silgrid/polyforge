// carries: skills/polyforge/verbs/workflow-format.md
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { TICKET_LANE_FIELDS } from '@polyforge/contract';
import { authoringErrors, validateHeader } from '../src/index.ts';

test('the workflow format article supplies a complete develop lane and demonstrates real header errors', async () => {
  const article = await readFile(new URL('../../../skills/polyforge/verbs/workflow-format.md', import.meta.url), 'utf8');
  const files = new Map(Array.from(article.matchAll(/^```(?:markdown|ts) (\S+)\n([\s\S]*?)^```$/gm), m => [m[1], m[2]]));
  const md = files.get('LANE.md');
  assert.ok(md);
  const validate = (text: string) => validateHeader(text, files.keys(), 'develop', undefined, TICKET_LANE_FIELDS);
  const header = validate(md);
  assert.deepEqual(header.steps.map(s => s.id), ['build', 'review', 'sync', 'verify', 'diagnose', 'publish', 'merge']);
  for (const step of header.steps) if (step.brief) assert.ok(files.get(step.brief)?.trim());
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map(m => m[1]),
    ['目标', '正常路径', '步骤', '何时问人', '硬底线', '返工与停票']);
  assert.deepEqual(authoringErrors(header, TICKET_LANE_FIELDS), []);
  assert.deepEqual(header.done, [{ handoff: 'verdict' }, { file: 'artifacts/verify/report.md' }, { evidence: 'plan-light' }]);
  assert.match(authoringErrors(validate(md.replace('budget: 1h', 'budgets: 1h'))).join(), /budgets/);
  assert.match(authoringErrors(validate(md.replace('done: [{handoff: verdict}', 'done: [{handoff: result}'))).join(), /没有步骤会产出它：handoff:result/);
  assert.throws(() => validate(md.replace('format: 1', 'format: 2')), /format: 1/);
  assert.throws(() => validate(md.replace('back: [build]', 'back: [draft]')), /review.back/);
  assert.throws(() => validate(md.replace('steps/build.md', 'steps/missing.md')), /build.brief/);
});
