// carries: packages/ui/src/kit/model-label.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidateHarnesses, isCandidateHarness, readCandidate } from '@polyforge/contract';
import { candidateName, candidateText, firstUsable, internalProvider } from '@polyforge/ui/kit/state';

const managed = 'polyforge-4d6e27dc-0b1c-4a7e-9a55-2f1d0c9e8b7a';
const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: managed, providerName: 'gmi-sub2' },
    { id: 'sol', name: 'Sol', provider: 'gw' }],
  claude: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
  antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }],
};
const text = (candidate: string, known?: typeof catalogs) => candidateText(candidateName(candidate, known));

test('a chain candidate reads as its model, its connection and its effort, never a managed connection\'s internal key', { timeout: 10_000 }, () => {
  // The catalog read: a managed connection by its name, a provider of the user's own by its key, Claude Code by the harness.
  assert.equal(text(`pi:${managed}/glm-5.3:high`, catalogs), 'GLM 5.3 · gmi-sub2 · 思考 高');
  assert.equal(text('pi:gw/sol', catalogs), 'Sol · gw');
  assert.equal(text('claude:claude-opus-5-5:max', catalogs), 'Claude Opus 5.5 · Claude Code · 思考 最高');
  // No catalog, or a model it does not list: the model's own ID; only Claude Code names its connection.
  assert.equal(text(`pi:${managed}/glm-5.3:high`), 'glm-5.3 · 思考 高');
  assert.equal(text('pi:polyforge-b6857920-1111-4222-8333-444455556666/gpt-6.2-sol', catalogs), 'gpt-6.2-sol');
  assert.equal(text('pi:gw/sol'), 'sol');
  assert.equal(text('claude:claude-opus-5-5'), 'claude-opus-5-5 · Claude Code');
  assert.equal(text('antigravity:gemini-4-neon-low', catalogs), 'Gemini 4 Neon Low · Antigravity');
  assert.equal(text('antigravity:gemini-4-neon-low'), 'gemini-4-neon-low · Antigravity');
  // A historical/external run record keeps its read-only Codex label; Codex is still no candidate to pick or start.
  assert.equal(text('codex:gpt'), 'gpt · Codex');
  assert.deepEqual(candidateName('codex:gpt'), { name: 'gpt', connection: 'Codex', listed: false });
  assert.deepEqual([...candidateHarnesses], ['pi', 'claude', 'antigravity']);
  assert.equal(isCandidateHarness('codex'), false);
  assert.equal(readCandidate('codex:gpt').ok, false);
  // A model ID with a colon that is no effort stays whole; anything else reads as it is.
  assert.equal(text('pi:ollama/qwen3:32b'), 'qwen3:32b');
  assert.equal(text('glm-5.3'), 'glm-5.3');
  assert.deepEqual(candidateName(`pi:${managed}/glm-5.3:high`, catalogs), { name: 'GLM 5.3', connection: 'gmi-sub2', effort: 'high', listed: true });
  assert.equal(internalProvider(managed), true);
  assert.equal(internalProvider('polyforge'), false);
  assert.equal(internalProvider('gw'), false);
});

test('a new session takes the first candidate whose Harness runs and lists its model', { timeout: 10_000 }, () => {
  const none = () => false;
  assert.deepEqual(firstUsable(['pi:gw/gone', `pi:${managed}/glm-5.3:high`, 'claude:claude-opus-5-5'], none, catalogs),
    { harness: 'pi', requested: { model: { provider: managed, id: 'glm-5.3' }, effort: 'high' } });
  assert.deepEqual(firstUsable(['pi:gw/sol', 'antigravity:gone', 'claude:some-alias'], id => id === 'pi', catalogs),
    { harness: 'claude', requested: { model: { id: 'some-alias' } } });
  // A catalog nobody read refuses nothing.
  assert.equal(firstUsable(['pi:gw/gone'], none, undefined)?.harness, 'pi');
  assert.equal(firstUsable(['nope', 'pi:gw/gone'], none, catalogs), undefined);
  assert.equal(firstUsable([], none, catalogs), undefined);
});
