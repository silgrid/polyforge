import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { preflightAdminSetup } from '../linux.ts';

const binding = { uid: 12345, name: 'fixture', home: '/home/fixture' };
const success = { code: 0, stdout: '', stderr: '' };

function dependencies({ lookup, prerequisites, run } = {}) {
  return {
    lookup: lookup ?? (async () => binding),
    executable: prerequisites ?? (() => {}),
    run: run ?? (async () => success),
  };
}

test('ordinary root setup refuses inconsistent NSS before invoking the metadata probe', async () => {
  const queried = [];
  const result = preflightAdminSetup(binding, true, dependencies({
    lookup: async key => { queried.push(key); return key === binding.name ? binding : { ...binding, home: '/home/different' }; },
    run: async () => assert.fail('inconsistent identity must not reach the probe'),
  }));
  await assert.rejects(result, /hostop-root-account-mismatch/);
  assert.deepEqual(queried, [binding.name, String(binding.uid)]);
});

test('missing helper executables and a failed interpreter check stop first setup', async () => {
  for (const missing of ['/usr/bin/python3', '/usr/bin/flock', '/usr/sbin/visudo', '/usr/bin/systemctl', '/usr/bin/tailscale']) {
    await assert.rejects(preflightAdminSetup(binding, true, dependencies({
      prerequisites: file => { if (file === missing) throw Error('missing fixture tool'); },
      run: async () => assert.fail('preflight must stop at a missing prerequisite'),
    })), /missing fixture tool/);
  }
  await assert.rejects(preflightAdminSetup(binding, false, dependencies({ run: async () => ({ ...success, code: 3 }) })),
    /hostop-admin-python-unavailable/);
});

test('the privileged probe never receives a noncanonical home or root identity', async () => {
  const never = dependencies({ lookup: async () => assert.fail('invalid binding must not reach NSS') });
  for (const home of ['/home/../fixture', '/home/./fixture', '/home//fixture', '/home/fixture/']) {
    await assert.rejects(preflightAdminSetup({ ...binding, home }, false, never), /hostop-account-invalid/);
  }
  await assert.rejects(preflightAdminSetup({ uid: 0, name: 'root', home: '/root' }, false, never), /hostop-root-account-mismatch/);
});

test('a second NSS observation must still match the binding', async () => {
  let observations = 0;
  await assert.rejects(preflightAdminSetup(binding, false, dependencies({
    lookup: async () => ++observations <= 2 ? binding : { ...binding, uid: 12346 },
  })), /hostop-root-account-mismatch/);
});

test('the fixed metadata probe accepts only a canonical, owned, non-shared directory', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hostop-home-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o755);
  const uid = process.getuid() === 0 ? 65534 : process.getuid();
  const credentials = process.getuid() === 0 ? { uid, gid: uid } : {};
  assert.notEqual(uid, 0);
  const fixture = join(dir, 'fixture');
  mkdirSync(fixture, { mode: 0o755 });
  for (const [name, mode] of [['home', 0o700], ['shared', 0o770], ['public', 0o702]]) {
    const path = join(fixture, name);
    mkdirSync(path);
    chmodSync(path, mode);
    if (process.getuid() === 0) chownSync(path, uid, uid);
  }
  symlinkSync('home', join(fixture, 'link'));
  symlinkSync('fixture', join(dir, 'ancestor-link'));
  writeFileSync(join(fixture, 'file'), '', { mode: 0o600 });
  const probe = async (file, args, home) => {
    assert.equal(file, '/usr/bin/python3');
    assert.deepEqual(args.slice(0, 3), ['-I', '-S', '-c']);
    assert.equal(home, '/');
    const child = spawnSync(file, args, { ...credentials, encoding: 'utf8', env: {}, cwd: '/', timeout: 3000 });
    if (child.error) throw child.error;
    return { code: child.status, stdout: child.stdout, stderr: child.stderr };
  };
  const run = (home, owner = uid) => {
    const account = { ...binding, uid: owner, home };
    return preflightAdminSetup(account, false, dependencies({ lookup: async () => account, run: probe }));
  };
  await run(join(fixture, 'home'));
  for (const name of ['shared', 'public', 'link', 'file', 'missing']) {
    await assert.rejects(run(join(fixture, name)), /hostop-home-invalid/);
  }
  await assert.rejects(run(join(dir, 'ancestor-link', 'home')), /hostop-home-invalid/);
  await assert.rejects(run(join(fixture, 'home'), uid + 1), /hostop-home-invalid/);
});
