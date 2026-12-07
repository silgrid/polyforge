// The reds a result file names, in each of the three shapes a release may cite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redsDiff, redsOf, redText } from '../../src/stepcall/index.ts';

const T = { timeout: 10_000 };

test('redsOf reads a fast-checks result, a verification result and a run', T, () => {
  const fast = { details: { repo: 'app', reds: [{ command: 'mypy', unit: 'mypy', kind: 'command' }, { command: 'pytest', unit: 'tests/a.py::t', kind: 'case' }] } };
  assert.deepEqual(redsOf(fast).map(redText), ['app:mypy', 'app:pytest (tests/a.py::t)']);
  const verify = { details: { checks: [
    { id: 'app:mypy', status: 'fail', units: [{ unit: 'app:mypy', status: 'fail' }] }, { id: 'app:pytest', status: 'fail', units: [{ unit: 'tests/a.py::t', status: 'fail' }, { unit: 'tests/b.py::t', status: 'pass' }] },
    { id: 'app:gofmt', status: 'pass' },
  ] } };
  assert.deepEqual(redsDiff(redsOf(fast), redsOf(verify)), { added: [], gone: [] });
  const run = { details: { runs: [{ repo: 'docs', line: 'sh checks/links.sh', exit_code: 1 }, { repo: 'docs', line: 'true', exit_code: 0 }] } };
  assert.deepEqual(redsOf(run).map(redText), ['docs:sh checks/links.sh']);
  assert.throws(() => redsOf({ details: {} }), /none of a fast-checks result/);
  assert.throws(() => redsOf({ details: { reds: [{ command: 'x' }] } }), /no repo/);
});
