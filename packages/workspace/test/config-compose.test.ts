import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholder, normalizeModels, PlaceholderPrefix } from '@polyforge/settings';
import { ticketButlerModels } from '../src/index.ts';

const errText = (fn: () => unknown): string => {
  try { fn(); } catch (e) { return (e as Error).message; }
  return '';
};

test('TestNormalizeModels', () => {
  assert.deepStrictEqual(normalizeModels([' pi:a/x ', 'claude: claude-opus-5-5']), ['pi:a/x', 'claude:claude-opus-5-5']);
  assert.deepStrictEqual(normalizeModels(['pi:a/x:low', 'pi:a/x : high', 'pi:a/x']), ['pi:a/x:low', 'pi:a/x:high', 'pi:a/x'], 'effort chain');
  const cases: Record<string, [string[] | null, string]> = {
    'empty list': [null, 'models list is empty'],
    'empty id': [['pi:a', ''], 'empty candidate'],
    'blank id': [['pi:a', '  '], 'empty candidate'],
    duplicate: [['pi:a', 'pi:b', ' pi: a'], 'repeats "pi:a"'],
    'no prefix': [['example-gateway/model-a'], '"example-gateway/model-a" needs a harness prefix (pi:… or claude:… or antigravity:… or codex:…)'],
    'unknown prefix': [['opencode:gpt-6'], 'unknown harness prefix "opencode"'],
    'empty model': [['claude:'], 'names no model'],
    'claude effort': [['pi:a:off', 'claude:m:off'], 'effort "off" is not accepted by claude'],
    'effort dup': [['pi:a:high', 'pi: a : high'], 'repeats "pi:a:high"'],
  };
  for (const [name, [input, want]] of Object.entries(cases)) {
    const msg = errText(() => normalizeModels(input));
    assert.ok(msg !== '' && msg.includes(want), `${name}: err ${msg}, want ${want}`);
  }
  assert.equal(errText(() => normalizeModels([])), 'models list is empty');
  assert.equal(errText(() => normalizeModels(['pi:a', ' '])), 'models list has an empty candidate');
  assert.equal(errText(() => normalizeModels(['pi:a', 'pi: a'])), 'models list repeats "pi:a"');
});

test('placeholder prefixes are recognized only on valid model names', () => {
  assert.ok(isPlaceholder('pi:example-gateway/model-a'));
  assert.ok(isPlaceholder('claude:example-x'));
  assert.ok(!isPlaceholder('pi:prov/example-not-a-prefix'));
  assert.ok(!isPlaceholder('nope'));
  assert.ok(!isPlaceholder('pi:example'));
  assert.equal(PlaceholderPrefix, 'example-');
});

test('the ticket butler chain falls back to the host defaults; an empty chain does not', () => {
  const host = ['pi:host/default'];
  assert.deepEqual(ticketButlerModels({ butler: { ticket: { models: ['pi:butler-ticket'] } } }, host), ['pi:butler-ticket']);
  assert.deepEqual(ticketButlerModels({}, host), host);
  assert.equal(ticketButlerModels({}, undefined), undefined);
  assert.deepEqual(ticketButlerModels({ butler: { ticket: { models: [] } } }, host), []);
});
