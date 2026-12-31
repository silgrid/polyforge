import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelText } from '../src/kit/browser/index.ts';

test('modelText formats harness display names and model ids', () => {
  assert.equal(modelText({ harness: 'claude', model: 'claude-opus-5-5' }), 'Claude Code · claude-opus-5-5');
  assert.equal(modelText({ harness: 'antigravity', model: 'gemini-3-pro' }), 'Antigravity · gemini-3-pro');
  assert.equal(modelText({ harness: 'pi', model: '' }), 'Pi · 默认模型');
  assert.equal(modelText({ harness: '', model: 'custom-model' }), 'custom-model');
  assert.equal(modelText({ harness: '', model: '' }), undefined);
  assert.equal(modelText(undefined), undefined);
});
