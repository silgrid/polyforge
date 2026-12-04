// supervise-constants.test.ts — the translators' locally spelled F11 constants (src/parse/supervise.ts) equal
// supervise's own (polyforge#286 dev.29 HX1). harness/src takes only types from pf-engine; tests may load it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as supervise from '@polyforge/pf-engine/supervise';
import * as local from '../../src/parse/supervise.ts';

test('the translators\' F11 constants are supervise\'s values', { timeout: 10_000 }, () => {
  assert.deepEqual(Object.keys(local).sort(), ['GranularityToken', 'OutputText', 'OutputThinking', 'OutputToolCall', 'PiSubagentTool']);
  for (const [name, value] of Object.entries(local)) assert.equal(value, supervise[name as keyof typeof local], name);
});
