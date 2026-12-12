// carries: skills/lane-authoring/SKILL.md
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { validateHeader } from '../src/index.ts';

test('the authoring skill supplies a complete develop lane and demonstrates real header errors', async () => {
  const skill = await readFile(new URL('../../../skills/lane-authoring/SKILL.md', import.meta.url), 'utf8');
  const files = new Map(Array.from(skill.matchAll(/^```markdown (\S+)\n([\s\S]*?)^```$/gm), m => [m[1], m[2]]));
  const md = files.get('LANE.md');
  assert.ok(md);
  const validate = (text: string) => validateHeader(text, files.keys(), 'develop');
  const header = validate(md);
  assert.deepEqual(header.steps.map(s => s.id), ['build', 'review', 'fixup', 'sync', 'verify', 'publish', 'merge', 'wrap']);
  for (const step of header.steps) if (step.brief) assert.ok(files.get(step.brief)?.trim());
  assert.deepEqual([...md.matchAll(/^## (.+)$/gm)].map(m => m[1]),
    ['目标', '正常路径', '步骤', '何时问人', '硬底线', '返工与停票']);
  assert.throws(() => validate(md.replace('format: 1', 'format: 2')), /format: 1/);
  assert.throws(() => validate(md.replace('back: [build]', 'back: [draft]')), /review.back/);
  assert.throws(() => validate(md.replace('steps/build.md', 'steps/missing.md')), /build.brief/);
});
