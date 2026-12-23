import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskCandidates } from '../../src/index.ts';

test('task candidates keep the host default chain order and leave out harnesses that cannot run tasks', () => {
  assert.deepEqual(taskCandidates('demo', ['antigravity:gemini-4-neon-low', 'pi:prov/a', 'claude:opus', 'pi:prov/b']),
    ['pi:prov/a', 'claude:opus', 'pi:prov/b']);
  assert.deepEqual(taskCandidates('demo', ['pi:prov/a']), ['pi:prov/a']);
});

test('an empty task-capable host default chain refuses and names host.default_models', () => {
  for (const chain of [undefined, [], ['antigravity:gemini-4-neon-low']]) {
    assert.throws(() => taskCandidates('demo', chain), (error: Error) => {
      assert.match(error.message, /task model candidates for project demo are not configured/);
      assert.match(error.message, /host\.default_models/);
      return true;
    });
  }
});
