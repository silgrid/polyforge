// carries: apps/workstation/service/container-engine-install.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  dockerWrapper, installedEngine, installEngine, kiriPackages, linkCli, pinnedRelease, pruneVersions, reapInstallLeftovers, writeCurrent,
} from '../container-engine-install.ts';
import type { EngineInstallProgress } from '../container-engine-install.ts';
import { StepFailure } from '../tool-install.ts';
import { kiriPackage, serve } from './container-engine-fixture.ts';
import { later, stop } from './fixtures/teardown.ts';

/** The fixup linkCli copies (src.ts gives the station its path: config.ociFixup). */
const fixup = fileURLToPath(new URL('../adapters/oci-fixup.mjs', import.meta.url));
const linux = { skip: (process.platform !== 'linux' || spawnSync('dpkg-deb', ['--version']).status !== 0) && 'needs Linux, dpkg-deb and GNU tar',
  timeout: 60_000 };

async function fixture(t: TestContext, options: Parameters<typeof kiriPackage>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-kiri-install-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const { release, bytes } = kiriPackage(root, options);
  const calls: string[] = [];
  const progress: Partial<EngineInstallProgress>[] = [];
  const install = (over: Partial<typeof release> = {}, signal = new AbortController().signal) =>
    installEngine({ state, signal, request: serve(release.url, bytes, { calls }), release: { ...release, ...over },
      progress: update => progress.push(update) });
  return { root, state, release, bytes, calls, progress, install };
}

async function failure(promise: Promise<unknown>): Promise<StepFailure> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof StepFailure, String(error));
    return error;
  }
  throw new Error('the install succeeded');
}

const bin = (state: string) => join(state, 'containers', 'bin');

test('the pinned release is Kiri 0.3.0\'s full package for this Linux architecture, from its GitHub release', { timeout: 5000 }, () => {
  assert.deepEqual(pinnedRelease('linux', 'x64'), { version: '0.3.0', file: 'kiri_0.3.0_amd64.deb', size: 58_099_116,
    sha256: '0faaa0ed2f8af21c4bf37684061978403c97385bfd23a1515239caa210197afc',
    url: 'https://github.com/libracoder/kiri/releases/download/v0.3.0/kiri_0.3.0_amd64.deb' });
  assert.equal(pinnedRelease('linux', 'arm64')?.sha256, kiriPackages.arm64.sha256);
  assert.equal(pinnedRelease('darwin', 'arm64'), undefined);
  assert.equal(pinnedRelease('linux', 'ia32'), undefined);
});

test('installs the four files of the checked package into bin/<version>, leaves current to the caller', linux, async t => {
  const { state, install, progress, calls, release } = await fixture(t);
  assert.equal(await install(), '0.3.0');
  const dir = join(bin(state), '0.3.0');
  assert.deepEqual(readdirSync(dir).sort(), ['docker', 'docker-buildx', 'kiri', 'kiri-init']);
  for (const name of readdirSync(dir)) {
    const info = statSync(join(dir, name));
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o755, name);
  }
  // No package, no scratch directory, nothing named current yet.
  assert.deepEqual(readdirSync(bin(state)), ['0.3.0']);
  assert.equal(statSync(join(state, 'containers')).mode & 0o777, 0o700);
  assert.equal(installedEngine(state), undefined);
  writeCurrent(state, '0.3.0');
  assert.equal(installedEngine(state), '0.3.0');
  assert.deepEqual(calls, [release.url]);
  assert.deepEqual(progress.filter(update => update.step).map(update => update.step), ['download', 'verify', 'extract', 'check']);
  assert.ok(progress.some(update => update.received === release.size));
});

test('a package whose sha256 or size is not the pinned one is refused before anything of it runs', linux, async t => {
  const { state, install, release } = await fixture(t, { kiriSays: 'never-run' });
  for (const over of [{ sha256: '0'.repeat(64) }, { size: release.size + 1 }]) {
    const refused = await failure(install(over));
    assert.equal(refused.reason, 'verify-failed');
    assert.match(refused.message, /^kiri_0\.3\.0_amd64\.deb 与钉住的 sha256 不一致，已拒绝安装。$/);
    assert.match(refused.detail ?? '', /期望 sha256：[0-9a-f]{64}（\d+ 字节）\n实际 sha256：[0-9a-f]{64}（\d+ 字节）/);
    assert.deepEqual(readdirSync(bin(state)), []);
  }
});

test('a package without one of the files, or whose kiri reports another version, is refused', linux, async t => {
  const missing = await fixture(t, { missing: 'usr/libexec/kiri/cli-plugins/docker-buildx' });
  const without = await failure(missing.install());
  assert.equal(without.reason, 'install-failed');
  assert.match(without.message, /^解开 kiri_0\.3\.0_amd64\.deb 失败|里没有 usr\/libexec\/kiri\/cli-plugins\/docker-buildx/);
  assert.deepEqual(readdirSync(bin(missing.state)), []);
  const other = await fixture(t, { kiriSays: 'kiri 0.2.2' });
  const wrong = await failure(other.install());
  assert.equal(wrong.reason, 'install-failed');
  assert.equal(wrong.message, '下载的 kiri 不能运行或版本不对，已拒绝安装。');
  assert.match(wrong.detail ?? '', /kiri 0\.2\.2/);
  assert.deepEqual(readdirSync(bin(other.state)), []);
});

test('an install killed with SIGKILL mid-download leaves only its scratch directory, which the next start removes; the install then succeeds',
  linux, async t => {
    const { root, state, install } = await fixture(t);
    const module = fileURLToPath(new URL('../container-engine-install.ts', import.meta.url));
    const helper = fileURLToPath(new URL('./container-engine-fixture.ts', import.meta.url));
    const child = join(root, 'child.ts');
    await writeFile(child, `import { installEngine } from ${JSON.stringify(module)};
import { kiriPackage, serve } from ${JSON.stringify(helper)};
const { release, bytes } = kiriPackage(${JSON.stringify(join(root, 'child-pkg'))});
await installEngine({ state: ${JSON.stringify(state)}, signal: new AbortController().signal, release,
  request: serve(release.url, bytes, { stall: true }), progress: update => { if (update.received) console.log('received', update.received); } });
`);
    await mkdir(join(root, 'child-pkg'));
    const proc = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', child], { stdio: ['ignore', 'pipe', 'inherit'] });
    // a failed assertion before the kill below leaves it stalled mid-download, writing under root
    later(t, () => stop(proc));
    let out = '';
    proc.stdout.on('data', chunk => { out += chunk; });
    for (let i = 0; i < 200 && !out.includes('received'); i++) await delay(50);
    assert.match(out, /received [1-9]/);
    proc.kill('SIGKILL');
    await new Promise(resolve => proc.once('exit', resolve));
    const left = readdirSync(bin(state));
    assert.equal(left.length, 1);
    assert.match(left[0], /^\.pf-kiri-/);
    assert.ok(readdirSync(join(bin(state), left[0])).some(name => name.endsWith('.deb')));
    reapInstallLeftovers(state);
    assert.deepEqual(readdirSync(bin(state)), []);
    assert.equal(await install(), '0.3.0');
    assert.deepEqual(readdirSync(bin(state)), ['0.3.0']);
  });

test('an aborted install leaves nothing behind', linux, async t => {
  const { state, release, bytes } = await fixture(t);
  const abort = new AbortController();
  const running = installEngine({ state, signal: abort.signal, release, request: serve(release.url, bytes, { stall: true }),
    progress: update => { if (update.received) abort.abort(); } });
  await assert.rejects(running);
  assert.deepEqual(readdirSync(bin(state)), []);
});

test('the docker CLI and buildx are linked where nothing else is, moved with the version, and an owner\'s own file is left alone',
  { timeout: 10_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'pf-kiri-links-'));
    later(t, () => rm(root, { recursive: true, force: true }));
    const state = join(root, 'state');
    const home = join(root, 'home');
    for (const version of ['0.3.0', '0.4.0']) await mkdir(join(bin(state), version), { recursive: true });
    // A station start (create: false) makes nothing where nothing is.
    assert.deepEqual(await linkCli(state, home, '0.3.0', { fixup, create: false }), { docker: false, buildx: false });
    assert.equal(existsSync(join(home, '.local')), false);
    assert.deepEqual(readdirSync(join(bin(state), '0.3.0')), []);
    assert.deepEqual(await linkCli(state, home, '0.3.0', { fixup }), { docker: true, buildx: true });
    // docker is the wrapper, written beside Kiri's CLI with a copy of the fixup it runs after a save.
    assert.equal(readlinkSync(join(home, '.local/bin/docker')), join(bin(state), '0.3.0', 'docker-pf'));
    assert.equal(readlinkSync(join(home, '.docker/cli-plugins/docker-buildx')), join(bin(state), '0.3.0', 'docker-buildx'));
    const wrapper = join(bin(state), '0.3.0', 'docker-pf');
    assert.equal(statSync(wrapper).mode & 0o777, 0o755);
    assert.equal(readFileSync(wrapper, 'utf8'), dockerWrapper({ docker: join(bin(state), '0.3.0', 'docker'), node: process.execPath,
      fixup: join(bin(state), '0.3.0', 'oci-fixup.mjs') }));
    assert.ok(readFileSync(join(bin(state), '0.3.0', 'oci-fixup.mjs')).equals(readFileSync(fixup)));
    assert.ok(!readFileSync(wrapper, 'utf8').includes(home), 'no HOME path in the wrapper');
    // A refresh (create: false) of a link that is ours rewrites the wrapper and the fixup: every station start, so the
    // wrapper runs the running release's Node, not a pruned release's.
    await writeFile(join(bin(state), '0.3.0', 'oci-fixup.mjs'), 'stale');
    await writeFile(wrapper, dockerWrapper({ docker: join(bin(state), '0.3.0', 'docker'), node: '/pruned/release/runtime/bin/node',
      fixup: join(bin(state), '0.3.0', 'oci-fixup.mjs') }));
    assert.deepEqual(await linkCli(state, home, '0.3.0', { fixup, create: false }), { docker: true, buildx: true });
    assert.notEqual(readFileSync(join(bin(state), '0.3.0', 'oci-fixup.mjs'), 'utf8'), 'stale');
    assert.equal(readFileSync(wrapper, 'utf8'), dockerWrapper({ docker: join(bin(state), '0.3.0', 'docker'), node: process.execPath,
      fixup: join(bin(state), '0.3.0', 'oci-fixup.mjs') }));
    assert.deepEqual(readdirSync(join(bin(state), '0.3.0')).sort(), ['docker-pf', 'oci-fixup.mjs']);
    assert.deepEqual(await linkCli(state, home, '0.4.0', { fixup }), { docker: true, buildx: true });
    assert.equal(readlinkSync(join(home, '.local/bin/docker')), join(bin(state), '0.4.0', 'docker-pf'));
    // A dev.31 link straight at Kiri's CLI is ours too: it moves to the wrapper.
    await rm(join(home, '.local/bin/docker'));
    symlinkSync(join(bin(state), '0.4.0', 'docker'), join(home, '.local/bin/docker'));
    assert.deepEqual(await linkCli(state, home, '0.4.0', { fixup, create: false }), { docker: true, buildx: true });
    assert.equal(readlinkSync(join(home, '.local/bin/docker')), join(bin(state), '0.4.0', 'docker-pf'));
    await rm(join(home, '.local/bin/docker'));
    await writeFile(join(home, '.local/bin/docker'), '#!/bin/sh\n');
    assert.deepEqual(await linkCli(state, home, '0.4.0', { fixup }), { docker: false, buildx: true });
    assert.ok(lstatSync(join(home, '.local/bin/docker')).isFile());
    assert.equal(readFileSync(join(home, '.local/bin/docker'), 'utf8'), '#!/bin/sh\n');
    assert.equal(existsSync(join(home, '.local/bin/docker.pf-new')), false);
    // A version directory other than the ones kept goes.
    for (const version of ['0.2.2', '0.3.0', '0.4.0']) await mkdir(join(bin(state), version), { recursive: true });
    await pruneVersions(state, ['0.4.0', undefined]);
    assert.deepEqual(readdirSync(bin(state)), ['0.4.0']);
  });
