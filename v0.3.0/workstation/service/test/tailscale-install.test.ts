// carries: v0.3.0/workstation/service/tailscale-install.ts
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  cleanOutput, installedVersion, installTailscale, latestRelease, minimumTailscaleVersion,
  pemKeys, pkgsRequest, placeDirectory, pruneVersions, reapInstallLeftovers, tailscaleRoots, writeCurrent,
} from '../tailscale-install.ts';
import { compareVersions, StepFailure } from '../tool-install.ts';
import type { InstallProgress } from '../tailscale-install.ts';
import { installFake, tailscaleRelease } from './tailscale-fixture.ts';
import type { Tamper } from './tailscale-fixture.ts';

const linux = { skip: process.platform !== 'linux' && 'needs GNU tar and /proc', timeout: 30_000 };

async function fixture(t: TestContext, version = '1.106.2', tamper?: Tamper) {
  const state = await mkdtemp(join(tmpdir(), 'pf-ts-install-'));
  const release = tailscaleRelease(version, { tamper });
  const calls: string[] = [];
  const mirror = pkgsRequest({ PF_STATION_TAILSCALE_PKGS: release.dir });
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    return mirror(input, init);
  }) as typeof fetch;
  t.after(async () => {
    release.cleanup();
    await rm(state, { recursive: true, force: true });
  });
  const progress: Partial<InstallProgress>[] = [];
  const install = () => installTailscale({ state, signal: new AbortController().signal, request, roots: release.roots,
    platform: 'linux', arch: 'x64', progress: update => progress.push(update) });
  return { state, release, calls, request, progress, install };
}

async function failure(promise: Promise<unknown>): Promise<StepFailure> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  throw new Error('the install succeeded');
}

test('installs the signed, checksummed client into bin/<version> and leaves current to the caller', linux, async t => {
  const { state, install, progress, calls, release } = await fixture(t);
  assert.equal(await install(), '1.106.2');
  const bin = join(state, 'tailscale', 'bin', '1.106.2');
  for (const name of ['tailscale', 'tailscaled']) {
    const info = statSync(join(bin, name));
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o755);
  }
  // Only the two binaries: no systemd unit, no LICENSE, no tarball, no scratch.
  assert.deepEqual(readdirSync(bin).sort(), ['tailscale', 'tailscaled']);
  assert.deepEqual(readdirSync(join(state, 'tailscale', 'bin')), ['1.106.2']);
  assert.equal(statSync(join(state, 'tailscale')).mode & 0o777, 0o700);
  assert.equal(installedVersion(state), undefined, 'current is written by the caller');
  await writeCurrent(state, '1.106.2');
  assert.equal(readFileSync(join(state, 'tailscale', 'current'), 'utf8'), '1.106.2\n');
  assert.equal(statSync(join(state, 'tailscale', 'current')).mode & 0o777, 0o600);
  assert.equal(installedVersion(state), '1.106.2');
  assert.deepEqual([...new Set(progress.flatMap(update => update.step ? [update.step] : []))], ['resolve', 'download', 'verify', 'extract', 'check']);
  const last = progress.filter(update => update.received !== undefined).at(-1);
  assert.equal(last?.received, release.size);
  assert.deepEqual(calls, ['https://pkgs.tailscale.com/stable/?mode=json', 'https://pkgs.tailscale.com/distsign.pub',
    'https://pkgs.tailscale.com/distsign.pub.sig', `https://pkgs.tailscale.com/stable/${release.file}.sha256`,
    `https://pkgs.tailscale.com/stable/${release.file}.sig`, `https://pkgs.tailscale.com/stable/${release.file}`]);
});

test('a tarball whose signature does not verify is refused, even with a matching sha256', linux, async t => {
  const { state, install } = await fixture(t, '1.106.2', 'tarball');
  const error = await failure(install());
  assert.equal(error.reason, 'verify-failed');
  assert.match(error.message, /签名校验没有通过/);
  assert.deepEqual(readdirSync(join(state, 'tailscale', 'bin')), [], 'nothing stays behind');
});

test('a tarball that does not match its published sha256 is refused', linux, async t => {
  const { install } = await fixture(t, '1.106.2', 'sha');
  const error = await failure(install());
  assert.equal(error.reason, 'verify-failed');
  assert.match(error.message, /sha256 不一致/);
  assert.match(error.detail ?? '', /期望 sha256：0{64}/);
});

test('signing keys no pinned root signed stop the install before the tarball is fetched', linux, async t => {
  const { install, calls, release } = await fixture(t, '1.106.2', 'root');
  const error = await failure(install());
  assert.equal(error.reason, 'verify-failed');
  assert.match(error.message, /根密钥/);
  assert.ok(!calls.includes(`https://pkgs.tailscale.com/stable/${release.file}`));
  // The real roots do not accept a test bundle either.
  const other = await fixture(t);
  const refused = await failure(installTailscale({ state: other.state, signal: new AbortController().signal, request: other.request,
    platform: 'linux', arch: 'x64', progress: () => {} }));
  assert.equal(refused.reason, 'verify-failed');
});

test('a binary reporting another version is refused', linux, async t => {
  const { state, install } = await fixture(t, '1.106.2', 'reports');
  const error = await failure(install());
  assert.equal(error.reason, 'install-failed');
  assert.match(error.message, /报告版本 9\.9\.9，不是 1\.106\.2/);
  assert.deepEqual(readdirSync(join(state, 'tailscale', 'bin')), []);
});

test('an index that names an unexpected file, an unreachable host and an unsupported platform fail with fixed reasons', linux, async t => {
  const index = await fixture(t, '1.106.2', 'index');
  assert.equal((await failure(index.install())).reason, 'download-failed');
  const offline = (async () => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND pkgs.tailscale.com'), { code: 'ENOTFOUND' }) });
  }) as typeof fetch;
  const unreachable = await failure(latestRelease({ request: offline, signal: new AbortController().signal, platform: 'linux', arch: 'x64' }));
  assert.equal(unreachable.reason, 'download-failed');
  assert.match(unreachable.message, /DNS/);
  const mac = await failure(latestRelease({ request: index.request, signal: new AbortController().signal, platform: 'darwin', arch: 'arm64' }));
  assert.equal(mac.reason, 'install-failed');
});

test('an install is cancelled by its signal and leaves no scratch directory', linux, async t => {
  const { state, release } = await fixture(t);
  const abort = new AbortController();
  const mirror = pkgsRequest({ PF_STATION_TAILSCALE_PKGS: release.dir });
  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith('.tgz')) abort.abort();
    return mirror(input, init);
  }) as typeof fetch;
  await assert.rejects(installTailscale({ state, signal: abort.signal, request, roots: release.roots, platform: 'linux', arch: 'x64', progress: () => {} }),
    (error: Error) => error.name === 'AbortError');
  assert.deepEqual(readdirSync(join(state, 'tailscale', 'bin')), []);
});

test('the mirror answers only pkgs.tailscale.com paths from its directory', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ts-mirror-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'stable.json'), '{"TarballsVersion":"1.106.2"}');
  await writeFile(join(dir, 'distsign.pub'), 'keys');
  const request = pkgsRequest({ PF_STATION_TAILSCALE_PKGS: dir });
  assert.equal(await (await request('https://pkgs.tailscale.com/stable/?mode=json')).text(), '{"TarballsVersion":"1.106.2"}');
  assert.equal(await (await request('https://pkgs.tailscale.com/distsign.pub')).text(), 'keys');
  assert.equal((await request('https://pkgs.tailscale.com/stable/missing.tgz')).status, 404);
  assert.equal((await request('https://example.test/distsign.pub')).status, 404);
  assert.equal((await request('https://pkgs.tailscale.com/stable/.hidden')).status, 404);
  assert.equal(pkgsRequest({}), fetch);
  assert.throws(() => pkgsRequest({ PF_STATION_TAILSCALE_PKGS: 'relative' }));
});

test('versions: compare, prune keeps what is named, leftovers go, current needs both binaries', linux, async t => {
  const state = await mkdtemp(join(tmpdir(), 'pf-ts-versions-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  assert.ok(compareVersions('1.104.7', '1.104.10') < 0);
  assert.ok(compareVersions('1.106.0', '1.104.7') > 0);
  assert.equal(compareVersions(minimumTailscaleVersion, '1.104.7'), 0);
  for (const version of ['1.100.0', '1.104.7', '1.106.2']) installFake(state, version, { current: false });
  await mkdir(join(state, 'tailscale', 'bin', '.pf-ts-abc'));
  await writeCurrent(state, '1.106.2');
  assert.equal(installedVersion(state), '1.106.2');
  await pruneVersions(state, ['1.106.2', '1.104.7', undefined]);
  reapInstallLeftovers(state);
  assert.deepEqual(readdirSync(join(state, 'tailscale', 'bin')).sort(), ['1.104.7', '1.106.2']);
  await rm(join(state, 'tailscale', 'bin', '1.106.2', 'tailscaled'));
  assert.equal(installedVersion(state), undefined);
  await writeFile(join(state, 'tailscale', 'current'), '../../etc\n');
  assert.equal(installedVersion(state), undefined);
  assert.ok(!existsSync(join(state, 'tailscale', 'bin', '1.100.0')));
});

test('the pinned roots parse as Ed25519 keys; PEM bundles accept only signing keys', () => {
  assert.equal(tailscaleRoots.length, 2);
  for (const root of tailscaleRoots) assert.equal(Buffer.from(root, 'base64').length, 32);
  const key = `-----BEGIN SIGNING PUBLIC KEY-----\n${tailscaleRoots[0]}\n-----END SIGNING PUBLIC KEY-----\n`;
  assert.equal(pemKeys(key, 'SIGNING PUBLIC KEY').length, 1);
  assert.throws(() => pemKeys(key.replaceAll('SIGNING', 'ROOT'), 'SIGNING PUBLIC KEY'), /unexpected PEM type/);
  assert.throws(() => pemKeys('nothing', 'SIGNING PUBLIC KEY'), /no keys/);
});

test('a detail masks keys, credentials and login links', () => {
  const said = cleanOutput('\x1b[31mtskey-auth-kAbCdEf123-xyz\x1b[0m https://u:p@hs.example/register/AbCdEf123456 https://login.tailscale.com/a/1f2e3d4c5b\n/home/node/x', '/home/node');
  assert.ok(!said.includes('kAbCdEf123'));
  assert.ok(!said.includes('AbCdEf123456'));
  assert.ok(!said.includes('1f2e3d4c5b'));
  assert.ok(!said.includes('u:p@'));
  assert.match(said, /~\/x/);
});

test('a repair puts the old version directory back when the new one cannot take its place', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-ts-place-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, '1.106.2');
  const fresh = join(dir, 'checked');
  await mkdir(target);
  await writeFile(join(target, 'tailscale'), 'old');
  await mkdir(fresh);
  await writeFile(join(fresh, 'tailscale'), 'new');
  let moves = 0;
  const failing = async (from: string, to: string) => {
    if (++moves === 2) throw new Error('fixture: rename failed');
    await rename(from, to);
  };
  await assert.rejects(placeDirectory(fresh, target, join(dir, 'aside'), failing), /fixture/);
  assert.equal(readFileSync(join(target, 'tailscale'), 'utf8'), 'old', 'the old directory is back');
  await placeDirectory(fresh, target, join(dir, 'aside2'));
  assert.equal(readFileSync(join(target, 'tailscale'), 'utf8'), 'new');
  assert.equal(readFileSync(join(dir, 'aside2', 'tailscale'), 'utf8'), 'old');
});
