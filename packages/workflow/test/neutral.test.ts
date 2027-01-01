import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');

test('the engine speaks of no ticket and names none of the tools tickets bring', () => {
  const files = globSync('**/*.ts', { cwd: root });
  assert.ok(files.includes('engine/run.ts') && files.includes('model/run.ts'));
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) =>
    /票|管家附言|work item|tool:(sync|publish|merge)|(['"`])(sync|publish|merge)\2|\b(Repo|Snapshot|repos|reposOf|childrenBranch|slug)\b|Unknown repository|\bfrozenLane\(|landing\.(lost|granted)|base-moved|ownerPausedWhy|不改被审的代码|检出目录|guard\.landing|(['"`])conflict\4|LANE_VERDICTS|\bverdict\b|\bHeads\b|\bPlanned\b|planEvidence|评审结论是|最后一次跑在|全套门禁|正在跑的测试/.test(line)
      || (file.startsWith('engine/') && /\bmetric\b|parts\.heads/.test(line))
      ? [`${file}:${i + 1}: ${line.trim()}`] : []));
  assert.deepEqual(found, []);
});
