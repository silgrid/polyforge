// carries: packages/settings/src/subagent-model.ts, apps/station/src/settings/subagent-settings.ts, packages/settings/src/claude-subagent-settings.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Catalog } from '@polyforge/contract';
import { resolvePiModel } from '@polyforge/settings/service';
import { claudeSettings } from '../../src/settings/subagent-settings.ts';
const { claudeCandidate, resolveClaudeModel } = claudeSettings;

const catalog: Catalog = { models: [
  { id: 'swift', name: 'Fast Model', provider: 'fixture' },
  { id: 'team-chat', name: 'Team Chat', provider: 'polyforge-12345678-1234-4234-8234-123456789abc', providerName: '团队网关' },
] };

test('resolution without a catalog takes the first Pi candidate; candidates are split as pf does', () => {
  assert.deepEqual(resolvePiModel('default', ['codex:x', 'pi:prov/qwen3:32b', 'pi:prov/b:low'], null), { kind: 'chain', model: 'prov/qwen3:32b', label: 'prov/qwen3:32b' });
  assert.deepEqual(resolvePiModel('default', ['pi:swift:xhigh'], catalog), { kind: 'chain', model: 'swift', label: 'Fast Model · fixture', thinking: 'xhigh' });
  assert.deepEqual(resolvePiModel('parent', ['pi:swift:xhigh'], catalog), { kind: 'parent' });
});

const claudeCatalog: Catalog = { models: [
  { id: 'opus', name: 'Claude Opus Fixture', resolvedModel: 'fixture-opus' },
  { id: 'sonnet', name: 'Claude Sonnet Fixture', resolvedModel: 'fixture-sonnet' },
] };

test('candidates are split as pf does; only Claude efforts are kept', () => {
  assert.deepEqual(claudeCandidate('claude:opus:high'), { model: 'opus', effort: 'high' });
  assert.deepEqual(claudeCandidate('claude:opus:minimal'), { model: 'opus' });
  assert.deepEqual(claudeCandidate('claude:claude-opus-4-6[1m]'), { model: 'claude-opus-4-6[1m]' });
  assert.equal(claudeCandidate('pi:opus'), undefined);
  assert.equal(claudeCandidate('claude:-x'), undefined);
  assert.equal(claudeCandidate('claude:a b'), undefined);
  assert.deepEqual(resolveClaudeModel('native', [], claudeCatalog), { kind: 'native' });
  assert.deepEqual(resolveClaudeModel('default', undefined, null), { kind: 'fallback', reason: '无法读取主机默认回退链，子代理沿用父会话的模型。' });
});
