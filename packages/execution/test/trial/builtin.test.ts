// carries: workflows/*/LANE.md, workflows/*/trial.yaml
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readLaneDirectory } from '@polyforge/workflow/host';
import { runTrial } from '../../src/index.ts';

const root = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const walked: Record<string, [string, string, number][]> = {
  develop: [
    ['pass', 'build review sync verify publish merge done', 1],
    ['pass', 'build review build review sync verify publish merge done', 1],
    ['pass', 'build review sync verify build review sync verify publish merge done', 1],
    ['pass', 'build review sync verify publish merge done', 0],
  ],
  epic: [
    ['pass', 'verify-children sync review verify publish merge done', 1],
    ['pass', 'verify-children sync review build review verify publish merge done', 1],
    ['pass', 'verify-children sync review verify publish merge sync review verify publish merge done', 2],
    ['pass', 'verify-children ask', 0],
  ],
  integrate: [
    ['pass', 'collect land full-gate dev-release close done', 0],
    ['pass', 'collect land full-gate repair review sync publish merge land full-gate close done', 1],
    ['pass', 'collect land full-gate close done', 0],
    ['pass', 'collect land full-gate close done', 0],
  ],
  release: [
    ['pass', 'release verify deploy done', 0],
    ['na', '', 0],
    ['pass', 'release verify ask', 0],
    ['pass', 'ask', 0],
  ],
};

test('every built-in workflow has a trial listed here', () => {
  assert.deepEqual(readdirSync(root).filter(name => !name.startsWith('_')).sort(), Object.keys(walked));
});

for (const [name, expected] of Object.entries(walked)) {
  test(`the built-in ${name} workflow passes its trial on every path that applies`, async () => {
    const { ok, paths, problems } = await runTrial(await readLaneDirectory(join(root, name)));
    assert.deepEqual(paths.flatMap(({ path, engine, extra }) => [...engine, ...extra].map(why => `${path}: ${why}`)), []);
    assert.deepEqual([ok, problems], [true, []]);
    assert.deepEqual(paths.map(p => p.path), ['normal', 'rework', 'failed', 'empty']);
    assert.deepEqual(paths.map(p => [p.status, [...p.steps, ...p.end ? [p.end] : []].join(' '), p.mergeChecks]), expected);
  });
}
