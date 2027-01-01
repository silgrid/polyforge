import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '../src');
const banned = [
  /票|管家附言|work item/,
  /tool:(?:sync|publish|merge)/,
  /(['"`])(?:sync|publish|merge|conflict|ticket)\1/,
  /\b(?:git|sync|merge)\b/i,
  /\b(?:Repo|Snapshot|repos|reposOf|childrenBranch|slug)\b/,
  /Unknown repository|\bfrozenLane\(/,
  /landing\.(?:lost|granted)|base-moved|ownerPausedWhy|不改被审的代码|检出目录|guard\.landing/,
  /(['"`])code\1|的 code/,
  /\b(?:acceptance|fits)\b|conf_paths|requiresAcceptance|返工|butlerHandbook/,
  /LANE_VERDICTS|\b(?:metric|verdict|Heads|Planned)\b|planEvidence|parts\.heads|评审结论是|最后一次跑在|全套门禁|正在跑的测试/,
  /\b(?:onScript|LaneTool|LANE_TOOLS)\b/,
  /\b(?:Turnstile|landing|pendingwrites|DecisionComment|clearLocks|onProgress)\b|仓库|提交|合并|分支|落地锁|推胶囊/,
];

const scopedExceptions: { pattern: RegExp; allow: ReadonlySet<string> }[] = [
  { pattern: /\bheads\b/, allow: new Set(['engine/records.ts']) },
  { pattern: /\bbranch\b/, allow: new Set(['engine/runs.ts']) },
  { pattern: /\brepo\b/, allow: new Set(['engine/commands.ts', 'engine/records.ts', 'engine/script-run.ts', 'engine/step.ts']) },
  { pattern: /\bpublish\b/, allow: new Set(['engine/butler-session.ts', 'engine/guard.ts', 'engine/slots.ts', 'engine/trial.ts']) },
];

test('the engine speaks of no ticket and names none of the tools tickets bring', () => {
  assert.ok(banned.some(pattern => pattern.test("const x = 'conflict';")));
  const files = globSync('**/*.ts', { cwd: root });
  assert.ok(files.includes('engine/run.ts') && files.includes('model/run.ts'));
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) => {
    const hit = banned.some(pattern => pattern.test(line))
      || scopedExceptions.some(({ pattern, allow }) => !allow.has(file) && pattern.test(line));
    return hit ? [`${file}:${i + 1}: ${line.trim()}`] : [];
  }));
  assert.deepEqual(found, []);
});

test('model and service layers know no ticket header or step fields', () => {
  const files = globSync('{model,service}/**/*.ts', { cwd: root });
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) => {
    const pattern = file === 'model/header.ts' ? /\b(?:acceptance|branch|fits|metric|hub)\b/ : /\b(?:acceptance|branch|fits|metric)\b/;
    return pattern.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [];
  }));
  assert.deepEqual(found, []);
});

test('the engine knows no AIHub, capsule copy, unreachable check, or landing leaves', () => {
  const files = [...globSync('engine/**/*.ts', { cwd: root }), ...globSync('model/**/*.ts', { cwd: root })];
  const patterns = [/\baihub\b/i, /\b(?:Copy|unreachable|leaves)\b/];
  const found = files.flatMap(file => readFileSync(join(root, file), 'utf8').split('\n').flatMap((line, i) =>
    patterns.some(pattern => pattern.test(line)) ? [`${file}:${i + 1}: ${line.trim()}`] : []));
  assert.deepEqual(found, []);
});
