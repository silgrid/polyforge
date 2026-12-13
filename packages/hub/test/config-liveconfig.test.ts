import { tempDir } from './cells/harness.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Plan, resolveHost } from '@polyforge/settings';
import { LiveState } from '../src/config/liveconfig.ts';

const MIN = 60_000_000_000n;

test('TestStateDefaultsAndSwaps', t => {
  const p1 = Plan.build([{ workspace: tempDir(t), projects: ['a'] }]);
  const s = new LiveState(p1, 'claude-1', 30n * MIN, 5n * MIN);
  assert.ok(s.getMapping() === p1);
  assert.deepEqual([s.getClaudeBin(), s.getStepTimeout(), s.getStallWindow()], ['claude-1', 30n * MIN, 5n * MIN]);
  const p2 = Plan.build([{ workspace: tempDir(t), projects: ['b'] }]);
  s.setMapping(p2);
  s.setClaudeBin('claude-2');
  s.setStepTimeout(45n * MIN);
  s.setStallWindow(0n);
  assert.ok(s.getMapping() === p2);
  assert.deepEqual([s.getClaudeBin(), s.getStepTimeout(), s.getStallWindow()], ['claude-2', 45n * MIN, 0n]);
  s.setMapping(null);
  assert.ok(s.getMapping().isEmpty());
  assert.ok(new LiveState(null, '', 0n, 0n).getMapping().isEmpty());
});

test('TestPolicyCopies', () => {
  const s = new LiveState(null, '', 0n, 0n);
  s.setProjects('a', { '/ws': { name: 'ws', project: { p: { hub: 'a', memory_policy: { record: ['r'] } }, other: { hub: 'b' } } } });
  s.project('/ws', 'p')!.memory_policy!.record![0] = 'mutated';
  assert.equal(s.project('/ws', 'p')?.memory_policy?.record?.[0], 'r');
  assert.equal(s.project('/ws', 'p')?.memory_policy?.skip, undefined);
  assert.equal(s.project('/other', 'p'), undefined);
  assert.equal(s.project('/ws', 'other'), undefined);
});

test('default models are copied and language follows the host', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.deepEqual(s.getDefaultModels(), []);
  s.setHost(resolveHost({ default_models: ['pi:a', 'claude:b'], agent_language: 'zh' }));
  const got = s.getDefaultModels();
  got[0] = 'changed';
  assert.deepEqual(s.getDefaultModels(), ['pi:a', 'claude:b']);
  assert.equal(s.getAgentLanguage(), 'zh');
  s.setHost(resolveHost({}));
  assert.deepEqual(s.getDefaultModels(), []);
  assert.equal(s.getAgentLanguage(), 'en');
});

test('failure-classification rules: each pattern is plain text, matched case-insensitively (dev.30: no RE2)', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.equal(s.getTransientErrorRules(), null);
  s.setTransientErrorPatterns(['Over Quota', '\\b402\\b', '(a*)*b', '(']);
  const [quota, word, nested, paren] = s.getTransientErrorRules()!;
  assert.ok(quota!.test('upstream says OVER QUOTA, retry later') && quota!.test('over quota'), 'case-insensitive both ways');
  assert.ok(!quota!.test('over the quota'), 'a substring, not a word set');
  assert.ok(word!.test('HTTP \\b402\\b') && !word!.test('HTTP 402 payment'), 'a backslash is a backslash');
  // dev.29 let (a*)*b through the parse and threw "re2ToRegExp: unsupported" here; now it is the text itself
  assert.ok(nested!.test('saw (A*)*B here') && !nested!.test('aab'));
  assert.ok(paren!.test('call( failed') && !paren!.test('call failed'));
  s.setModelErrorPatterns(['(a+)+$']);
  const t0 = performance.now();
  assert.ok(!s.getModelErrorRules()![0]!.test('a'.repeat(40) + 'b'), 'a nested quantifier is literal text: no backtracking');
  assert.ok(performance.now() - t0 < 1000);
  s.setModelErrorPatterns([]);
  assert.deepEqual(s.getModelErrorRules(), []);
  s.setModelErrorPatterns(null);
  assert.equal(s.getModelErrorRules(), null);
  s.setHost(resolveHost({ slow_model_median: '1m', slow_model_p90: '3m' }));
  assert.deepEqual([s.getSlowModelMedianLatency(), s.getSlowModelP90Latency()], [MIN, 3n * MIN]);
});
