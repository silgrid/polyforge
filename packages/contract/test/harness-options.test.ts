// carries: packages/contract/src/harness-options.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessChange, modelRef, parseHarnessOptions, providerLabel, readPicks } from '../src/harness-options.ts';

test('modelRef: Pi needs a provider, Claude Code has none, the page takes either', { timeout: 10_000 }, () => {
  const pi = { id: 'gpt', provider: 'openai' };
  const claude = { id: 'opus' };
  assert.deepEqual(modelRef(pi, 'pi'), pi);
  assert.equal(modelRef(claude, 'pi'), undefined);
  assert.deepEqual(modelRef(claude, 'claude'), claude);
  assert.equal(modelRef(pi, 'claude'), undefined);
  assert.deepEqual(modelRef(pi), pi);
  assert.deepEqual(modelRef(claude), claude);
  for (const bad of [{ id: '-x' }, { id: ' ' }, { id: 'a\nb' }, { id: 'x'.repeat(257) }, { id: 'x', provider: '' }, 'x', null]) {
    assert.equal(modelRef(bad), undefined, JSON.stringify(bad));
  }
});

test('readPicks takes only model and effort, of the harness; harnessChange one of the two', { timeout: 10_000 }, () => {
  assert.deepEqual(readPicks({ model: { id: 'gpt', provider: 'openai' }, effort: 'minimal' }, 'pi'), { model: { id: 'gpt', provider: 'openai' }, effort: 'minimal' });
  assert.equal(readPicks({ effort: 'minimal' }, 'claude'), undefined);
  assert.equal(readPicks({ model: { id: 'opus' }, extra: 1 }, 'claude'), undefined);
  assert.equal(readPicks([], 'claude'), undefined);
  assert.equal(readPicks({}, 'opencode' as never), undefined);
  assert.deepEqual(readPicks({}, 'claude'), {});
  assert.deepEqual(readPicks({ model: { id: 'gpt-6.1-sol' }, effort: 'max' }, 'codex'), { model: { id: 'gpt-6.1-sol' }, effort: 'max' });
  for (const effort of ['ultra', 'persistent']) {
    assert.deepEqual(readPicks({ effort }, 'codex'), { effort });
    assert.equal(readPicks({ effort }, 'claude'), undefined);
  }
  assert.deepEqual(harnessChange({ model: { id: 'opus' } }), { model: { id: 'opus' } });
  assert.deepEqual(harnessChange({ effort: 'high' }), { effort: 'high' });
  assert.equal(harnessChange({ model: { id: 'opus' }, effort: 'high' }), undefined);
  assert.equal(harnessChange({ effort: 'HIGH' }), undefined);
});

test('parseHarnessOptions reads the host answer; providerLabel names managed connections only', { timeout: 10_000 }, () => {
  assert.throws(() => parseHarnessOptions({ requested: {}, runtime: {} }), /主机未报告/);
  const options = parseHarnessOptions({
    requested: { model: { id: 'opus' } }, runtime: { effort: 'high', efforts: ['low', 'high', 3] }, locked: false,
    catalog: { models: [{ id: 'opus', name: 'Opus' }, { id: '-bad' }], defaultModel: { id: 'opus' } },
  });
  assert.deepEqual(options.requested.model, { id: 'opus' });
  assert.deepEqual(options.runtime.efforts, ['low', 'high']);
  assert.deepEqual(options.catalog?.models.map(model => model.name), ['Opus']);
  assert.equal(parseHarnessOptions({ requested: {}, runtime: {}, locked: true, catalog: 'x' }).catalog, null);
  const key = 'polyforge-12345678-1234-4123-8123-123456789abc';
  assert.equal(providerLabel(key, new Map([[key, '网关 A']])), '网关 A');
  assert.equal(providerLabel(key, new Map()), '第三方网关');
  assert.equal(providerLabel('openai', new Map()), undefined);
});
