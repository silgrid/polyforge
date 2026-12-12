// carries: apps/workstation/service/butler.ts, apps/workstation/service/subagent-settings.ts, apps/workstation/service/claude-subagent-settings.ts, packages/session/src/pi-extensions/subagents/agent-files.ts, packages/session/src/adapters/claude-subagents.ts
// The host's readers of a chain candidate against the cases pf's parse shares (conformance/tables/candidate-vectors.json):
// the butler splits off only its harness's own efforts; the sub-agent settings read pf's split without its refusals
// and keep what their harness can run.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claudeEfforts, piEfforts } from '../../contract/src/index.ts';
import { isClaudeModelId } from '../../session/src/adapters/claude-subagents.ts';
import { candidatePicks } from '../../../apps/workstation/service/butler.ts';
import { claudeCandidate } from '../../../apps/workstation/service/claude-subagent-settings.ts';
import { PI_THINKING_LEVELS } from '../../session/src/pi-extensions/subagents/agent-files.ts';
import { piCandidate } from '../../../apps/workstation/service/subagent-settings.ts';

type Parts = { harness: string; model: string; effort: string } | null;
const doc = JSON.parse(readFileSync(new URL('../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
  efforts: { pi: string[]; claude: string[] };
  cases: { input: string; butler: Parts; loose: Parts }[];
};

test('the effort sets, the Pi extension\'s included, are the shared cases\' own', { timeout: 5_000 }, () => {
  assert.deepEqual({ pi: [...piEfforts], claude: [...claudeEfforts] }, doc.efforts);
  assert.deepEqual([...PI_THINKING_LEVELS], doc.efforts.pi);
});

test('the butler reads each shared case as its picks', { timeout: 5_000 }, () => {
  assert.ok(doc.cases.length > 0);
  for (const { input, butler } of doc.cases) {
    const picks = candidatePicks(input);
    assert.deepEqual(picks && { harness: picks.harness, model: picks.model, effort: picks.requested.effort ?? '' }, butler ?? undefined, input);
  }
});

test('the sub-agent settings read each shared case as pf splits it, keeping what their harness runs', { timeout: 5_000 }, () => {
  for (const { input, loose } of doc.cases) {
    const pi = loose?.harness === 'pi' && !/\s/.test(loose.model) && !loose.model.startsWith('-')
      ? { model: loose.model, ...(loose.effort ? { thinking: loose.effort } : {}) } : undefined;
    assert.deepEqual(piCandidate(input), pi, input);
    const claude = loose?.harness === 'claude' && isClaudeModelId(loose.model)
      ? { model: loose.model, ...(claudeEfforts.includes(loose.effort) ? { effort: loose.effort } : {}) } : undefined;
    assert.deepEqual(claudeCandidate(input), claude, input);
  }
});
