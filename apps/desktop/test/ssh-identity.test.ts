// The app's SSH files (main/ssh-identity.ts): the ed25519 key, known_hosts, targets.json and aihub-targets.json under
// userData/ssh/, all
// private. Where OpenSSH's ssh-keygen is installed, the key and known_hosts are checked against it too.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, chown, link, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIHUB_TARGETS_FILE, KEY_FILE, KNOWN_HOSTS_FILE, knownHostLine, knownHostName, newEd25519Key, SSH_DIR, SshStore, TARGETS_FILE } from '../src/main/ssh-identity.ts';
import { fingerprint, keyType, ssh2 } from '../src/main/ssh-session.ts';
import type { Ssh2Key } from '../src/main/ssh-session.ts';

const keygen = spawnSync('ssh-keygen', ['-?']).error ? undefined : 'ssh-keygen';
const profile = () => mkdtemp(join(tmpdir(), 'pf-ssh-identity-'));
const now = () => new Date('2026-12-01T08:00:00.123Z');
const mode = async (path: string) => (await stat(path)).mode & 0o777;

test('the app key is made once: ed25519 in OpenSSH format, 0600 files in a 0700 directory', async () => {
  const dir = await profile();
  const key = await new SshStore(dir, undefined, now).appKey();
  assert.match(key.publicKey, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+=* polyforge-mac-20261201$/);
  assert.match(key.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.equal(key.regenerated, undefined);
  assert.match(key.privateKey, /^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
  const ssh = join(dir, SSH_DIR);
  assert.equal(await mode(ssh), 0o700);
  assert.equal(await mode(join(ssh, KEY_FILE)), 0o600);
  assert.equal(await mode(join(ssh, `${KEY_FILE}.pub`)), 0o600);
  assert.equal(await readFile(join(ssh, `${KEY_FILE}.pub`), 'utf8'), `${key.publicKey}\n`);
  // Another start reads the same key.
  assert.deepEqual(await new SshStore(dir).appKey(), key);
  if (keygen) {
    assert.equal(execFileSync(keygen, ['-y', '-f', join(ssh, KEY_FILE)], { encoding: 'utf8' }).trim(), key.publicKey);
    assert.match(execFileSync(keygen, ['-lf', join(ssh, `${KEY_FILE}.pub`)], { encoding: 'utf8' }), new RegExp(`^256 ${key.fingerprint.replace(/[+/]/g, '\\$&')} `));
  }
});

test('the app key is written by the app, not ssh2\'s keygen: every key is 32 bytes and parses (ssh2 drops a leading zero byte)', () => {
  for (let index = 0; index < 1000; index++) {
    const text = newEd25519Key('polyforge-mac-20261201');
    const key = ssh2.utils.parseKey(text);
    assert.ok(!(key instanceof Error) && !Array.isArray(key) && key.type === 'ssh-ed25519' && key.isPrivateKey(), text);
    assert.equal(key.getPublicSSH().length, 4 + 11 + 4 + 32);
    assert.equal(key.comment, 'polyforge-mac-20261201');
  }
});

test('a key file that is not a private ed25519 key of this user is set aside and made again', async () => {
  const dir = await profile();
  const ssh = join(dir, SSH_DIR);
  const path = join(ssh, KEY_FILE);
  const other = newEd25519Key('x');
  const cases: [string, () => Promise<void>][] = [
    ['mode 0644', () => chmod(path, 0o644)],
    ['not a key', () => writeFile(path, 'hello', { mode: 0o600 })],
    ['a symbolic link', async () => { await rm(path); await writeFile(`${path}.target`, other, { mode: 0o600 }); await symlink(`${path}.target`, path); }],
    ['two links', () => link(path, join(dir, 'second-link'))],
    ...(process.getuid?.() === 0 ? [['another owner', () => chown(path, 4321, 4321)] as [string, () => Promise<void>]] : []),
  ];
  for (const [label, make] of cases) {
    for (const name of await readdir(ssh).catch(() => [])) await rm(join(ssh, name), { force: true });
    await rm(join(dir, 'second-link'), { force: true });
    const first = await new SshStore(dir, undefined, now).appKey();
    await make();
    const store = new SshStore(dir, undefined, now);
    const again = await store.appKey();
    assert.equal(again.regenerated, true, label);
    assert.notEqual(again.publicKey, first.publicKey, label);
    assert.ok((await readdir(ssh)).includes(`${KEY_FILE}.invalid-2026-12-01T08-00-00-123Z`), label);
    assert.equal(await mode(path), 0o600, label);
    // Kept for this run of the app: the page can still say so when the dialog opens again.
    assert.equal((await store.appKey()).regenerated, true);
  }
  await chmod(ssh, 0o755);
  await assert.rejects(new SshStore(dir).appKey(), /Invalid SSH directory/);
});

test('known_hosts: OpenSSH lines by host and [host]:port, a replacement touches its own line only', async () => {
  const dir = await profile();
  const store = new SshStore(dir, undefined, now);
  const a = ssh2.utils.parseKey(newEd25519Key('a')) as Ssh2Key;
  const b = ssh2.utils.parseKey(newEd25519Key('b')) as Ssh2Key;
  const [blobA, blobB] = [a.getPublicSSH(), b.getPublicSSH()];
  assert.equal(keyType(blobA), 'ssh-ed25519');
  assert.equal(knownHostName({ host: 'office.example.com', port: 22 }), 'office.example.com');
  assert.equal(knownHostName({ host: '2001:db8::1', port: 2222 }), '[2001:db8::1]:2222');
  const office = { host: 'office.example.com', port: 22, user: 'root' };
  const lab = { host: '10.0.0.5', port: 2222, user: 'root' };
  assert.equal(await store.knownHost(office), undefined);
  await store.rememberHost(office, blobA);
  await store.rememberHost(lab, blobA);
  assert.deepEqual(await store.knownHost(office), blobA);
  assert.deepEqual(await store.knownHost({ ...lab, port: 22 }), undefined);
  await store.rememberHost(lab, blobB);
  const file = join(dir, SSH_DIR, KNOWN_HOSTS_FILE);
  assert.equal(await readFile(file, 'utf8'), `${knownHostLine(office, blobA)}\n${knownHostLine(lab, blobB)}\n`);
  assert.equal(knownHostLine(lab, blobB), `[10.0.0.5]:2222 ssh-ed25519 ${blobB.toString('base64')}`);
  assert.equal(await mode(file), 0o600);
  if (keygen) {
    // OpenSSH finds both by name in the app's file.
    assert.match(execFileSync(keygen, ['-F', '[10.0.0.5]:2222', '-f', file], { encoding: 'utf8' }), /\[10\.0\.0\.5\]:2222 ssh-ed25519/);
    assert.match(execFileSync(keygen, ['-lf', file], { encoding: 'utf8' }), new RegExp(fingerprint(blobA).replace(/[+/]/g, '\\$&')));
  }
  // A known_hosts that is not private is set aside: every server is unknown again and asks for confirmation.
  await chmod(file, 0o644);
  assert.equal(await new SshStore(dir, undefined, now).knownHost(office), undefined);
  assert.ok((await readdir(join(dir, SSH_DIR))).includes(`${KNOWN_HOSTS_FILE}.invalid-2026-12-01T08-00-00-123Z`));
});

test('targets.json keeps the SSH target of each host id; a damaged file reads as none', async () => {
  const dir = await profile();
  const store = new SshStore(dir);
  assert.deepEqual(await store.targets(), {});
  await store.saveTarget('r-0123456789abcdef', { host: 'office.example.com', port: 22, user: 'root' });
  await store.saveTarget('r-fedcba9876543210', { host: '2001:db8::1', port: 2222, user: 'root' });
  assert.deepEqual(await store.targets(), {
    'r-0123456789abcdef': { host: 'office.example.com', port: 22, user: 'root' },
    'r-fedcba9876543210': { host: '2001:db8::1', port: 2222, user: 'root' },
  });
  await store.forgetTarget('r-0123456789abcdef');
  await store.forgetTarget('r-0000000000000000');
  assert.deepEqual(Object.keys(await store.targets()), ['r-fedcba9876543210']);
  const path = join(dir, SSH_DIR, TARGETS_FILE);
  assert.equal(await mode(path), 0o600);
  await writeFile(path, JSON.stringify({ schema: 1, targets: { 'r-0123456789abcdef': { host: 'bad host', port: 22, user: 'root' }, x: {} } }), { mode: 0o600 });
  assert.deepEqual(await store.targets(), {});
  await writeFile(path, '{', { mode: 0o600 });
  assert.deepEqual(await store.targets(), {});
  await store.saveTarget('r-0123456789abcdef', { host: 'office.example.com', port: 22, user: 'root' });
  assert.equal(Object.keys(await store.targets()).length, 1);
});

test('aihub-targets.json keeps a shared AIHub\'s SSH target by its address, apart from the hosts\' targets.json (polyforge#302)', { timeout: 10_000 }, async () => {
  const dir = await profile();
  const store = new SshStore(dir);
  assert.deepEqual(await store.aihubTargets(), {});
  await store.saveTarget('r-0123456789abcdef', { host: 'office.example.com', port: 22, user: 'root' });
  await store.saveAihubTarget('https://hub.example.com', { host: 'hub.example.com', port: 22, user: 'root' });
  await store.saveAihubTarget('http://10.0.0.5:8080', { host: '10.0.0.5', port: 2222, user: 'admin' });
  assert.deepEqual(await store.aihubTargets(), {
    'https://hub.example.com': { host: 'hub.example.com', port: 22, user: 'root' },
    'http://10.0.0.5:8080': { host: '10.0.0.5', port: 2222, user: 'admin' },
  });
  assert.deepEqual(Object.keys(await store.targets()), ['r-0123456789abcdef'], 'the hosts\' file is untouched');
  // Saved again under the same address (written any way that normalizes to it): replaced.
  await store.saveAihubTarget('https://HUB.example.com/', { host: 'hub-ssh.example.com', port: 22, user: 'root' });
  assert.deepEqual((await store.aihubTargets())['https://hub.example.com'], { host: 'hub-ssh.example.com', port: 22, user: 'root' });
  await store.forgetAihubTarget('http://10.0.0.5:8080');
  await store.forgetAihubTarget('https://none.example.com');
  assert.deepEqual(Object.keys(await store.aihubTargets()), ['https://hub.example.com']);
  await assert.rejects(store.saveAihubTarget('https://hub.example.com/path', { host: 'x', port: 22, user: 'root' }));
  const path = join(dir, SSH_DIR, AIHUB_TARGETS_FILE);
  assert.equal(await mode(path), 0o600);
  await writeFile(path, JSON.stringify({ schema: 1, targets: { 'https://a.example.com': { host: 'bad host', port: 22, user: 'root' }, 'not a url': { host: 'x', port: 22, user: 'root' } } }), { mode: 0o600 });
  assert.deepEqual(await store.aihubTargets(), {});
  await writeFile(path, '{', { mode: 0o600 });
  assert.deepEqual(await store.aihubTargets(), {});
});
