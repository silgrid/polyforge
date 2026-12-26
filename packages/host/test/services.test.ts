import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PfError } from '@polyforge/kernel';
import { createHostHealth } from '../src/host-health.ts';
import { createGitIdentity } from '../src/git-identity.ts';
import { resources } from '../src/host-resources.ts';
import { createResourceHistory } from '../src/host-resource-history.ts';

const principal = { kind: 'user' } as const;
const signal = new AbortController().signal;
const verify = () => {};

test('cancelling an idle health check preserves the no-run reason', async () => {
  const health = createHostHealth({ state: '/fixture', pf: '/fixture/pf', env: {}, roots: () => [], origins: async () => [] });
  await assert.rejects(health.change(principal, { body: { action: 'cancel' }, verify }, signal),
    e => e instanceof PfError && e.httpStatus === 409 && JSON.parse(e.extra!.text).code === 'no-run');
});

test('a settings read rechecks the login before returning the result', async t => {
  const verify = t.mock.fn(() => { throw new Error('login expired'); });
  const identity = createGitIdentity({ home: '/fixture', env: { PATH: '/fixture' } });
  await assert.rejects(identity.read(principal, { verify }, signal), /login expired/);
  assert.equal(verify.mock.callCount(), 1);
});

test('resources rejects ambiguous windows before reading counters', async () => {
  await assert.rejects(resources(principal, { query: new URLSearchParams('window=1h&window=1h'), history: createResourceHistory(0) }, signal),
    e => e instanceof PfError && e.httpStatus === 400);
});
