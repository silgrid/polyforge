// carries: v0.3.0/client/src/main/mac-owner.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { macOwner } from '../src/main/mac-owner.ts';

// `id -F` as a fake: records each call and answers `full` (or fails).
function idFake(full: string | Error) {
  const calls: [string, readonly string[]][] = [];
  const run = async (file: string, args: readonly string[]) => {
    calls.push([file, args]);
    if (full instanceof Error) throw full;
    return full;
  };
  return { calls, run };
}

test('on macOS the administrator is the account\'s full name from id -F, trimmed', async () => {
  const id = idFake('Zoë O\'Brien\n');
  assert.deepEqual(await macOwner({ platform: 'darwin', login: () => 'zoe', run: id.run }), { login: 'zoe', name: 'Zoë O\'Brien' });
  assert.deepEqual(id.calls, [['/usr/bin/id', ['-F']]]);
});

test('a full name id -F cannot give, or one the installer refuses, falls back to the login name', async () => {
  for (const full of [new Error('id failed'), '', '  \n', 'a\tb', '--flag', `${'名'.repeat(86)}`]) {
    const id = idFake(full);
    assert.deepEqual(await macOwner({ platform: 'darwin', login: () => 'zoe', run: id.run }), { login: 'zoe', name: 'zoe' }, String(full));
  }
});

test('elsewhere id -F is not asked; a login name that cannot be read or used gives no owner', async () => {
  const id = idFake('Never Asked');
  assert.deepEqual(await macOwner({ platform: 'linux', login: () => 'dev', run: id.run }), { login: 'dev', name: 'dev' });
  assert.deepEqual(id.calls, []);
  assert.equal(await macOwner({ platform: 'darwin', login: () => { throw new Error('no passwd entry'); }, run: id.run }), undefined);
  assert.equal(await macOwner({ platform: 'darwin', login: () => ' ', run: id.run }), undefined);
  assert.deepEqual(id.calls, []);
  // The real account of this machine, without a fake.
  const real = await macOwner();
  assert.ok(real === undefined || (real.login.length > 0 && real.name.length > 0));
});
