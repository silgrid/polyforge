// Port of internal/polyforge/gitops/remote_failure_test.go (polyforge#286 dev.29 D3b).

import './helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientRemoteFailure } from '../../src/gitops/index.ts';
import { GitError } from '../../src/gitops/exec.ts';

test('TestIsTransientRemoteFailure', { timeout: 10_000 }, () => {
  const cases = new Map<string, boolean>([
    ["fatal: unable to access 'http://h/x.git/': Failed to connect to h port 80: Connection refused", true],
    ["fatal: unable to access 'http://h/x.git/': Could not resolve host: h", true],
    ["fatal: unable to access 'http://h/x.git/': The requested URL returned error: 502", true],
    ['fatal: the remote end hung up unexpectedly', true],
    ['timed out after 30s: signal: killed', true],
    ["fatal: unable to access 'http://h/x.git/': The requested URL returned error: 403", false],
    ["fatal: Authentication failed for 'http://h/x.git/'", false],
    ["fatal: repository 'http://h/x.git/' not found", false],
    ['fatal: not a git repository', false],
  ]);
  const errs: string[] = [];
  for (const [msg, want] of cases) {
    const got = isTransientRemoteFailure(new GitError('git ls-remote: ' + msg, '', new Error('exit status 128')));
    if (got !== want) errs.push(`${JSON.stringify(msg)}: transient=${got}, want ${want}`);
  }
  if (isTransientRemoteFailure(null)) errs.push('nil is not a failure');
  assert.deepEqual(errs, []);
});
