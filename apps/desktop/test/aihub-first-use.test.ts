// carries: apps/desktop/src/renderer/settings/aihub-first-use.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggestedProject } from '../src/renderer/settings/aihub-first-use.ts';

test('the project name offered for a folder is a valid AIHub project name, or none', () => {
  assert.equal(suggestedProject('work'), 'work');
  assert.equal(suggestedProject('My Notes'), 'my-notes');
  assert.equal(suggestedProject('polyforge_286.v2'), 'polyforge_286-v2');
  assert.equal(suggestedProject('--Alpha  Beta--'), 'alpha-beta');
  assert.equal(suggestedProject('数据 2026'), '2026');
  assert.equal(suggestedProject('笔记'), undefined);
  assert.equal(suggestedProject('...'), undefined);
  assert.equal(suggestedProject('a'.repeat(50)), 'a'.repeat(40));
  assert.equal(suggestedProject(`${'a'.repeat(39)} b`), 'a'.repeat(39));
});
