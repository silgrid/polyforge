// carries: packages/settings/src/subagent-model.ts, apps/station/src/settings/subagent-settings.ts, packages/settings/src/claude-subagent-settings.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claudeEfforts } from '@polyforge/contract';
import { piCandidate } from '@polyforge/settings/service';
import { claudeSettings } from '../../src/settings/subagent-settings.ts';
const { claudeCandidate } = claudeSettings;

type Parts = { harness: string; model: string; effort: string } | null;
const doc = JSON.parse(readFileSync(new URL('../../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
  cases: { input: string; loose: Parts }[];
};

test('the sub-agent settings read each shared case as pf splits it, keeping what their harness runs', { timeout: 5_000 }, () => {
  assert.ok(doc.cases.length > 0);
  for (const { input, loose } of doc.cases) {
    const pi = loose?.harness === 'pi' && !/\s/.test(loose.model) && !loose.model.startsWith('-')
      ? { model: loose.model, ...(loose.effort ? { thinking: loose.effort } : {}) } : undefined;
    assert.deepEqual(piCandidate(input), pi, input);
    const claude = loose?.harness === 'claude' && !loose.model.startsWith('-')
      ? { model: loose.model, ...(claudeEfforts.includes(loose.effort) ? { effort: loose.effort } : {}) } : undefined;
    assert.deepEqual(claudeCandidate(input), claude, input);
  }
});
