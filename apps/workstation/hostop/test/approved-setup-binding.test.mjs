import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCli } from '../cli.ts';
import { accountPaths, resolveApprovedSetupAccount } from '../linux.ts';

const expected = Object.freeze({ name: 'installer', uid: 1000, home: '/home/installer' });
const caller = { uid: '1000', name: 'installer' };
const argv = ['root-setup', '--account', expected.name, '--expected-uid', '1000', '--expected-home', expected.home, '--remote'];

test('the fixed setup entry requires exactly a well-formed ordinary account binding', () => {
  assert.deepEqual(parseCli(argv), { kind: 'root-setup', expected, remote: true });
  for (const input of [argv.slice(0, 3), [...argv.slice(0, 5), '--remote'],
    [...argv.slice(0, 3), '--expected-home', expected.home], [...argv, '--expected-uid', '1000'],
    ...['0', '01000', '1e3', '4294967295'].map(uid => argv.with(4, uid)),
    ...['/home/../installer', '/home//installer', '/home/installer/', 'relative', '/.hidden/installer'].map(home => argv.with(6, home)),
    argv.with(2, 'root'), argv.with(2, 'WITH SPACE')]) {
    assert.throws(() => parseCli(input), /hostop-invalid-arguments/);
  }
});

test('setup uses live NSS only after it matches the original tuple in both directions', async () => {
  const lookup = async key => { seen.push(key); return actual; };
  const seen = [], actual = { ...expected };
  assert.equal(await resolveApprovedSetupAccount(expected, caller, lookup), actual);
  assert.deepEqual(seen, ['installer', '1000']);

  for (const [key, value] of [['uid', 1001], ['name', 'another'], ['home', '/home/reassigned']]) {
    for (const staleKey of ['installer', '1000']) {
      await assert.rejects(resolveApprovedSetupAccount(expected, caller,
        async subject => subject === staleKey ? { ...actual, [key]: value } : actual), /hostop-root-account-mismatch/);
    }
  }
  await assert.rejects(resolveApprovedSetupAccount(expected, caller, async () => ({ ...actual, home: '/home/reassigned' })),
    /hostop-root-account-mismatch/);
});

test('a missing or mismatched sudo caller does not reach NSS', async () => {
  for (const different of [{}, { uid: caller.uid }, { name: caller.name }, { ...caller, uid: '1001' },
    { ...caller, uid: '01000' }, { ...caller, name: 'another' }]) {
    await assert.rejects(resolveApprovedSetupAccount(expected, different, async () => assert.fail('must not query NSS')),
      /hostop-root-account-mismatch/);
  }
});

test('install argv still works for either install account without approval flags', () => {
  const install = ['install', '--op', 'test', '--to', '0.3.0-rc.5', '--client', 'fixture'];
  assert.deepEqual(parseCli(install), { kind: 'install', id: 'test', to: '0.3.0-rc.5', client: 'fixture', remote: false, resume: false });
  assert.throws(() => parseCli([...install, '--expected-home', expected.home]), /hostop-invalid-arguments/);
  assert.equal(accountPaths({ uid: 0, name: 'root', home: '/root' }).install, '/opt/polyforge');
  assert.equal(accountPaths(expected).install, '/home/installer/.local/lib/polyforge');
});
