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
    ['pass', 'build review sync verify diagnose build review sync verify diagnose ask', 0],
    ['pass', 'build review sync verify publish merge done', 0],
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
    const lane = await readLaneDirectory(join(root, name));
    await passes(lane, expected);
    if (name === 'develop') {
      assert.deepEqual(lane.header.pipelines, [{
        steps: ['build', 'review'],
        concurrent: ['build'],
        progress: 'artifacts/build/units.json',
      }]);
      const stepById = new Map(lane.header.steps.map(step => [step.id, step]));
      assert.deepEqual(stepById.get('review')?.next, [{ to: 'sync', when: '全部审过' }]);
      assert.deepEqual(stepById.get('verify')?.next, [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }]);
      assert.deepEqual(stepById.get('diagnose')?.next, [{ to: 'publish', when: '补跑通过' }]);
    }
  });
}

test('built-in develop LANE.md and steps/build.md specify format 1 units.json and all six status mappings', () => {
  const laneMd = readFileSync(join(root, 'develop/LANE.md'), 'utf8');
  assert.ok(laneMd.includes('{"format": 1, "units": []}'));
  assert.ok(!laneMd.includes('`units.json` 为 `[]`'));
  const buildMd = readFileSync(join(root, 'develop/steps/build.md'), 'utf8');
  assert.match(buildMd, /"format":\s*1/);
  assert.match(buildMd, /"units":/);
  for (const field of [
    'id', 'repo', 'ac', 'base_commit', 'branch', 'test_commit', 'impl_commit',
    'test_marker', 'red_evidence', 'green_evidence', 'status', 'reviewed_commit',
  ]) {
    assert.ok(buildMd.includes(field), `steps/build.md should preserve resume field ${field}`);
  }
  const rows = new Map<string, [string, string, string]>();
  for (const line of buildMd.split('\n')) {
    const cells = line.trim().match(/^\|(.+)\|$/);
    if (!cells) continue;
    const cols = cells[1]!.split('|').map(cell => cell.trim());
    if (cols.length !== 4 || !cols[0]!.startsWith('`')) continue;
    rows.set(cols[0]!.replaceAll('`', ''), [cols[1]!, cols[2]!, cols[3]!]);
  }
  const expectedRows: [string, string, RegExp, RegExp][] = [
    ['待做', '`build`', /`waiting`/, /waiting_for|可省略/],
    ['在做', '`build`', /`running`[\s\S]*`rework`/, /可省略/],
    ['送审', '`review`', /`running`/, /可省略/],
    ['通过', '`review`', /`done`/, /`已审过`/],
    ['已合入', '`review`', /`done`/, /`已合入`/],
    ['没审过', '`review`', /`failed`/, /`没审过`/],
  ];
  for (const [status, stepCell, stateRe, noteRe] of expectedRows) {
    const row = rows.get(status);
    assert.ok(row, `steps/build.md should map status ${status}`);
    assert.equal(row[0], stepCell, `status ${status} step`);
    assert.match(row[1], stateRe, `status ${status} state`);
    assert.match(row[2], noteRe, `status ${status} note`);
  }
});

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
    const header = parseHeader(block(`${dir}LANE\\.md`)!);
    await passes({ header, trial }, expected);
    if (file === 'skills/polyforge/verbs/workflow-format.md' && dir === '') {
      assert.deepEqual(header.pipelines, [{
        steps: ['build', 'review'],
        concurrent: ['build'],
        progress: 'artifacts/build/units.json',
      }]);
      const stepById = new Map(header.steps.map(step => [step.id, step]));
      assert.deepEqual(stepById.get('review')?.next, [{ to: 'sync', when: '全部审过' }]);
      assert.deepEqual(stepById.get('verify')?.next, [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }]);
      assert.deepEqual(stepById.get('diagnose')?.next, [{ to: 'publish', when: '补跑通过' }]);
    }
  });
}
