// carries: packages/session/src/pi-extensions/subagents/agent-files.ts, packages/session/src/adapters/claude-subagents.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claudeEfforts, harnessEfforts, piEfforts } from '@polyforge/contract';
import { isClaudeModelId } from '../src/adapters/claude-subagents.ts';
import { PI_THINKING_LEVELS } from '../src/pi-extensions/subagents/agent-files.ts';

const doc = JSON.parse(readFileSync(new URL('../../../conformance/tables/candidate-vectors.json', import.meta.url), 'utf8')) as {
  efforts: { pi: string[]; claude: string[]; antigravity: string[] };
  cases: { loose: { harness: string; model: string } | null }[];
};

test('the effort sets, the Pi extension and Claude model acceptance match the shared cases', () => {
  assert.deepEqual({ pi: [...piEfforts], claude: [...claudeEfforts], antigravity: [...harnessEfforts.antigravity] }, doc.efforts);
  assert.deepEqual([...PI_THINKING_LEVELS], doc.efforts.pi);
  for (const { loose } of doc.cases) {
    if (loose?.harness === 'claude') assert.equal(isClaudeModelId(loose.model), !loose.model.startsWith('-'), loose.model);
  }
});
