import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');
const banned = [
  /票|管家附言|work item/,
  /tool:(?:sync|publish|merge)/,
  /(['"`])(?:sync|publish|merge|conflict)\1/,
  /\b(?:Repo|Snapshot|repos|reposOf|childrenBranch|slug)\b/,
  /Unknown repository|\bfrozenLane\(/,
  /landing\.(?:lost|granted)|base-moved|ownerPausedWhy|不改被审的代码|检出目录|guard\.landing/,
  /\b(?:Heads|Planned)\b|planEvidence|评审结论是|最后一次跑在|全套门禁|正在跑的测试/,
];
const engineBanned = [
  /LANE_VERDICTS|\b(?:metric|verdict)\b|parts\.heads/,
];

test('the engine speaks of no ticket and names none of the tools tickets bring', () => {
  assert.ok(banned.some(pattern => pattern.test("const x = 'conflict';")));
  const files = globSync('**/*.ts', { cwd: root });
  assert.ok(files.includes('engine/run.ts') && files.includes('model/run.ts'));
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) => {
    const rules = file.startsWith('engine/') ? [...banned, ...engineBanned] : banned;
    return rules.some(pattern => pattern.test(line)) ? [`${file}:${i + 1}: ${line.trim()}`] : [];
  }));
  assert.deepEqual(found, []);
});
