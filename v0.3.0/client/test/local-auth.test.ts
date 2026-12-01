import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
// The module loads without Electron (its safeStorage import is gone), so it can never ask the macOS keychain.
import { LOCAL_SECRET_FILE, localSecret } from '../src/main/local-auth.ts';

const secretPattern = /^[A-Za-z0-9_-]{43}$/;
const profile = () => mkdtemp(join(tmpdir(), 'local-auth-'));
const stored = async (dir: string) => {
  const bytes = await readFile(join(dir, LOCAL_SECRET_FILE));
  return { format: bytes[0], secret: bytes.subarray(1).toString('utf8') };
};
const mode = async (dir: string) => (await stat(join(dir, LOCAL_SECRET_FILE))).mode & 0o777;

test('the first start writes a new password as plain text (format 0) under 0600, and later starts read it back', async () => {
  const dir = await profile();
  const secret = await localSecret(dir);
  assert.match(secret, secretPattern);
  assert.deepEqual(await stored(dir), { format: 0, secret });
  assert.equal(await mode(dir), 0o600);
  assert.equal(await localSecret(dir), secret);
  assert.deepEqual(await readdir(dir), [LOCAL_SECRET_FILE]);
});

test('an existing format 0 file is read as it is', async () => {
  const dir = await profile();
  const secret = 'a'.repeat(43);
  await writeFile(join(dir, LOCAL_SECRET_FILE), Buffer.concat([Buffer.from([0]), Buffer.from(secret)]), { mode: 0o600 });
  assert.equal(await localSecret(dir), secret);
  assert.deepEqual(await stored(dir), { format: 0, secret });
});

test('a keychain-encrypted format 1 file from an earlier build is replaced by a new format 0 password, not decrypted', async () => {
  const dir = await profile();
  const ciphertext = Buffer.concat([Buffer.from([1]), Buffer.from('v10'), Buffer.alloc(48, 7)]);
  await writeFile(join(dir, LOCAL_SECRET_FILE), ciphertext, { mode: 0o600 });
  const secret = await localSecret(dir);
  assert.match(secret, secretPattern);
  assert.deepEqual(await stored(dir), { format: 0, secret });
  assert.equal(await mode(dir), 0o600);
  assert.equal((await stat(join(dir, LOCAL_SECRET_FILE))).nlink, 1);
  // The rename leaves no temporary file behind, and the next start keeps the new password.
  assert.deepEqual(await readdir(dir), [LOCAL_SECRET_FILE]);
  assert.equal(await localSecret(dir), secret);
});

test('a file that is not a private password file is refused and left as it is', async () => {
  const cases: [string, (path: string) => Promise<void>, RegExp][] = [
    ['readable by others', path => writeFile(path, Buffer.concat([Buffer.from([0]), Buffer.from('b'.repeat(43))]), { mode: 0o644 }),
      /Invalid workstation credential file/],
    ['an unknown format', path => writeFile(path, Buffer.concat([Buffer.from([2]), Buffer.from('b'.repeat(43))]), { mode: 0o600 }),
      /Invalid workstation credential\./],
    ['a malformed password', path => writeFile(path, Buffer.concat([Buffer.from([0]), Buffer.from('short')]), { mode: 0o600 }),
      /Invalid workstation credential\./],
  ];
  for (const [name, write, error] of cases) {
    const dir = await profile();
    const path = join(dir, LOCAL_SECRET_FILE);
    await write(path);
    const before = await readFile(path);
    await assert.rejects(localSecret(dir), error, name);
    assert.deepEqual(await readFile(path), before, name);
  }
  const dir = await profile();
  const target = join(dir, 'elsewhere');
  await writeFile(target, Buffer.concat([Buffer.from([0]), Buffer.from('c'.repeat(43))]), { mode: 0o600 });
  await symlink(target, join(dir, LOCAL_SECRET_FILE));
  await assert.rejects(localSecret(dir), { code: 'ELOOP' });
});
