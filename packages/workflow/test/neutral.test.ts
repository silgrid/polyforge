import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');

test('the engine speaks of no ticket and names none of the tools tickets bring', () => {
  const files = globSync('**/*.ts', { cwd: root });
  assert.ok(files.includes('engine/run.ts') && files.includes('model/run.ts'));
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) =>
    /票|管家附言|work item|tool:(sync|publish|merge)|(['"`])(sync|publish|merge)\2|\b(Repo|Snapshot|repos|reposOf|childrenBranch|slug)\b|Unknown repository|\bfrozenLane\(/.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
  assert.deepEqual(found, []);
});
