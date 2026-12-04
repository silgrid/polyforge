// Go internal/polyforge/liveconfig tests replayed on the TS port
// (liveconfig_test, step_tiers_test, autoanswer_test,
// w501_agent_language_inheritance_test) and workspace/memorypolicy_test.go. TestStateConcurrent has no TS
// counterpart: the station's live state lives on one event loop.

import { tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DefaultKey, DefaultSummarizeIntervalSec, DefaultSummarizeLanguage, LiveState, Plan, defaultMemoryPolicy, memoryPolicyFor,
  type PolicyEntry,
} from '../src/config/index.ts';

const MIN = 60_000_000_000n;

test('TestStateDefaultsAndSwaps', () => {
  const p1 = Plan.build([{ workspace: tempDir(), projects: ['a'] }]);
  const s = new LiveState(p1, 'claude-1', 30n * MIN, 5n * MIN);
  assert.ok(s.getMapping() === p1);
  assert.deepEqual([s.getClaudeBin(), s.getStepTimeout(), s.getStallWindow()], ['claude-1', 30n * MIN, 5n * MIN]);
  const p2 = Plan.build([{ workspace: tempDir(), projects: ['b'] }]);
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

test('TestSummarizeAndPolicyCopies', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.deepEqual(s.getSummarize(), { models: null, language: DefaultSummarizeLanguage, intervalSec: DefaultSummarizeIntervalSec });
  const input = { models: ['pi:a'], language: 'English', intervalSec: 30 };
  s.setSummarize(input);
  input.models[0] = 'pi:mutated';
  const got = s.getSummarize();
  assert.deepEqual(got, { models: ['pi:a'], language: 'English', intervalSec: 30 });
  got.models![0] = 'pi:mutated';
  assert.equal(s.getSummarize().models![0], 'pi:a');
  s.setMemoryPolicy(new Map([['/ws', new Map([['default', { record: ['r'], skip: null }]])]]));
  const mp = s.memoryPolicyOf('/ws')!;
  mp.get('default')!.record![0] = 'mutated';
  assert.equal(s.memoryPolicyOf('/ws')!.get('default')!.record![0], 'r');
  assert.equal(s.memoryPolicyOf('/ws')!.get('default')!.skip, null);
  assert.equal(s.memoryPolicyOf('/other'), null);
});

test('TestStepTiersSnapshot', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.equal(s.getStepTiers(), null);
  s.setStepTiers(new Map([['main', ['pi:a', 'claude:b']], ['judgment', ['pi:j']]]));
  const got = s.getStepTiers()!;
  assert.deepEqual([...got], [['main', ['pi:a', 'claude:b']], ['judgment', ['pi:j']]]);
  got.get('main')![0] = 'pi:mutated';
  got.delete('judgment');
  got.set('new', ['pi:new']);
  const again = s.getStepTiers()!;
  assert.deepEqual([again.get('main')![0], again.get('judgment'), again.get('new')], ['pi:a', ['pi:j'], undefined]);
  s.setStepTiers(new Map([['main', ['pi:c']]]));
  assert.deepEqual([...s.getStepTiers()!], [['main', ['pi:c']]]);
  s.setStepTiers(null);
  assert.equal(s.getStepTiers(), null);
  s.setStepTiers(new Map());
  assert.equal(s.getStepTiers(), null, 'an empty catalog reads as none');
});

test('TestAutoAnswerLiveValues', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.deepEqual([s.getAskAutoReplyEnabled(), s.getAskAutoReplyTimeout()], [null, 0n]);
  s.setAskAutoReplyEnabled(false);
  s.setAskAutoReplyTimeout(45n * MIN);
  assert.deepEqual([s.getAskAutoReplyEnabled(), s.getAskAutoReplyTimeout()], [false, 45n * MIN]);
  s.setAskAutoReplyEnabled(null);
  assert.equal(s.getAskAutoReplyEnabled(), null);
});

test('TestAgentLanguageUsesDefaultCellUntilNamedCellOverrides', () => {
  const def = new LiveState(Plan.empty(), '', 0n, 0n);
  const named = new LiveState(Plan.empty(), '', 0n, 0n);
  named.setAgentLanguageFallback(() => def.getAgentLanguage());
  assert.equal(named.getAgentLanguage(), 'en');
  def.setAgentLanguage('zh-CN');
  assert.equal(named.getAgentLanguage(), 'zh-CN');
  named.setAgentLanguage('en');
  def.setAgentLanguage('zh-CN');
  assert.equal(named.getAgentLanguage(), 'en');
  named.setAgentLanguage('');
  def.setAgentLanguage('en');
  assert.equal(named.getAgentLanguage(), 'en');
});

test('failure-classification rules: RE2 patterns compile to matching RegExps; a bad one changes nothing', () => {
  const s = new LiveState(null, '', 0n, 0n);
  assert.equal(s.getTransientErrorRules(), null);
  s.setTransientErrorPatterns(['\\b402\\b', '(?i)over quota']);
  const rules = s.getTransientErrorRules()!;
  assert.equal(rules.length, 2);
  assert.ok(rules[0]!.test('HTTP 402 payment'));
  assert.ok(!rules[0]!.test('HTTP 4021'));
  assert.ok(rules[1]!.test('Over Quota'));
  assert.throws(() => s.setTransientErrorPatterns(['(']), { message: 'transient_error_patterns: pattern "(": error parsing regexp: missing closing ): `(`' });
  assert.equal(s.getTransientErrorRules()!.length, 2, 'a refused swap keeps the old rules');
  s.setModelErrorPatterns([]);
  assert.deepEqual(s.getModelErrorRules(), []);
  s.setModelErrorPatterns(null);
  assert.equal(s.getModelErrorRules(), null);
  s.setSlowModelMedianLatency(MIN);
  s.setSlowModelP90Latency(3n * MIN);
  assert.deepEqual([s.getSlowModelMedianLatency(), s.getSlowModelP90Latency()], [MIN, 3n * MIN]);
});

// --- internal/polyforge/workspace/memorypolicy_test.go (TestParseTrailingContentReason is the YAML loader's: pending the YAML module)

test('TestMemoryPolicyBuiltinDefault', () => {
  const d = defaultMemoryPolicy();
  assert.ok(d.record.length === 3 && d.record[0]!.includes('踩坑和根因') && d.skip.length === 4 && d.skip[3] === '密钥和凭据的值');
  assert.deepEqual(memoryPolicyFor(null, 'e2e'), d);
  d.record[0] = 'x';
  assert.notEqual(defaultMemoryPolicy().record[0], 'x');
});

test('TestMemoryPolicyMerge', () => {
  const entries = new Map<string, PolicyEntry>([
    [DefaultKey, { record: ['r1', 'r2'], skip: null }],
    ['e2e', { record: ['r2', 'r3'], skip: ['s1'] }],
    ['other', { record: null, skip: [] }],
  ]);
  const builtinSkip = defaultMemoryPolicy().skip;
  let got = memoryPolicyFor(entries, 'e2e');
  assert.deepEqual(got, { record: ['r1', 'r2', 'r3'], skip: [...builtinSkip, 's1'] });
  got = memoryPolicyFor(entries, 'other');
  assert.deepEqual(got, { record: ['r1', 'r2'], skip: builtinSkip });
  assert.deepEqual(memoryPolicyFor(entries, 'third').record, ['r1', 'r2']);
  assert.deepEqual(memoryPolicyFor(new Map([[DefaultKey, { record: null, skip: [] }]]), 'e2e').skip, []);
  got = memoryPolicyFor(new Map([['e2e', { record: ['extra'], skip: null }]]), 'e2e');
  assert.equal(got.record.length, 4);
  assert.equal(got.record[3], 'extra');
});
