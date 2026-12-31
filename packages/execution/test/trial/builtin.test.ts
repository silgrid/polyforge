// carries: workflows/*/LANE.md, workflows/*/trial.yaml, skills/polyforge/verbs/workflow-format.md, docs/reference/workflow-contract.md
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseHeader, readLaneDirectory } from '@polyforge/workflow/host';
import { runTrial } from '../../src/index.ts';

const repo = fileURLToPath(new URL('../../../..', import.meta.url));
const root = join(repo, 'workflows');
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

async function passes(lane: Parameters<typeof runTrial>[0], expected: [string, string, number][]) {
  const { ok, paths, problems } = await runTrial(lane);
  assert.deepEqual(paths.flatMap(({ path, engine, extra }) => [...engine, ...extra].map(why => `${path}: ${why}`)), []);
  assert.deepEqual([ok, problems], [true, []]);
  assert.deepEqual(paths.map(p => p.path), ['normal', 'rework', 'failed', 'empty']);
  assert.deepEqual(paths.map(p => [p.status, [...p.steps, ...p.end ? [p.end] : []].join(' '), p.mergeChecks]), expected);
}

for (const [name, expected] of Object.entries(walked)) {
  test(`the built-in ${name} workflow passes its trial on every path that applies`, async () => {
    await passes(await readLaneDirectory(join(root, name)), expected);
  });
}

for (const [file, expected, dir = ''] of [
  ['skills/polyforge/verbs/workflow-format.md', walked.develop!],
  ['skills/polyforge/verbs/workflow-format.md', [
    ['pass', 'collect write done', 0], ['na', '', 0], ['pass', 'collect collect write done', 0], ['pass', 'collect write done', 0],
  ], 'weekly/'],
  ['docs/reference/workflow-contract.md', [
    ['pass', 'draft check done', 0], ['pass', 'draft check draft check done', 0], ['pass', 'draft check ask', 0], ['pass', 'draft ask', 0],
  ]],
] as [string, [string, string, number][], string?][]) {
  test(`the example lane ${dir}LANE.md of ${file} passes its trial with the trial data beside it`, async () => {
    const text = readFileSync(join(repo, file), 'utf8');
    const block = (name: string) => new RegExp(`^\`\`\`\\w+ ${name}\\n([\\s\\S]*?)^\`\`\`$`, 'm').exec(text)?.[1];
    const trial = block(`${dir}trial\\.yaml`);
    assert.ok(trial);
    await passes({ header: parseHeader(block(`${dir}LANE\\.md`)!), trial }, expected);
  });
}
