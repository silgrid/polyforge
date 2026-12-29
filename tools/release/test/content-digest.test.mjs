import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { aihubDigest, androidDigest, canonicalJson, hostTarDigest, linuxClientDigest, macAppDigest, machoCodePrefix, windowsClientDigest } from '../lib/content-digest.mjs';
import { checkClientPackage } from '../lib/client-package-check.mjs';

const cli = fileURLToPath(new URL('../lib/content-digest.mjs', import.meta.url));
const asarFixture = fileURLToPath(new URL('./channel/asar-fixture.mjs', import.meta.url));
const hex64 = /^[0-9a-f]{64}$/;

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pf-content-digest-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function put(root, path, data, mode = 0o644) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
  chmodSync(full, mode);
  return full;
}

function makeDir(root, path) {
  const full = join(root, path);
  mkdirSync(full, { recursive: true });
  chmodSync(full, 0o755);
  return full;
}

function tarOf(work, root, out, { order, mtime = '@0', owner = '0' } = {}) {
  const names = order ?? ['.'];
  execFileSync('tar', ['--format=ustar', `--mtime=${mtime}`, `--owner=${owner}`, `--group=${owner}`, '--numeric-owner',
    '-cf', out, '-C', root, ...names], { env: { ...process.env, LC_ALL: 'C' } });
  return out;
}

function hostTree(root, { version = '0.3.0-dev.20261221.1', commit = 'a'.repeat(40), minClient = '0.3.0', data = 'hello\n',
  mode = 0o644, linkTarget = 'data.txt' } = {}) {
  put(root, '.release.json', `${JSON.stringify({ version, platform: 'linux/amd64', commit, minClient })}\n`);
  put(root, 'bin/pf.mjs', `const version = ${JSON.stringify(version)}; const commit = ${JSON.stringify(commit)};\n`);
  put(root, 'station/station.mjs', `const v = ${JSON.stringify(version)}, c = ${JSON.stringify(commit)};\n`);
  put(root, 'data.txt', data, mode);
  symlinkSync(linkTarget, join(root, 'link'));
  return root;
}

test('host tar digest ignores tar order, mtime, owners, version and commit literals', t => {
  const root = temp(t);
  const treeA = makeDir(root, 'a');
  makeDir(treeA, 'bin'); makeDir(treeA, 'station');
  hostTree(treeA, { version: '0.3.0-dev.20261221.1', commit: 'a'.repeat(40) });
  const treeB = makeDir(root, 'b');
  makeDir(treeB, 'bin'); makeDir(treeB, 'station');
  hostTree(treeB, { version: '0.3.0-dev.20261221.2', commit: 'b'.repeat(40) });
  makeDir(root, 'out');
  const orderA = ['.release.json', 'bin', 'bin/pf.mjs', 'station', 'station/station.mjs', 'data.txt', 'link'];
  const orderB = ['link', 'data.txt', 'station/station.mjs', 'station', 'bin/pf.mjs', 'bin', '.release.json'];
  const tarA = tarOf(root, treeA, join(root, 'out/a.tar'), { order: orderA, mtime: '@1000', owner: '0' });
  const tarB = tarOf(root, treeB, join(root, 'out/b.tar'), { order: orderB, mtime: '@2000', owner: '7' });
  assert.notEqual(readFileSync(tarA).length, 0);
  const digest = hostTarDigest(tarA);
  assert.match(digest, hex64);
  assert.equal(hostTarDigest(tarB), digest);
});

test('host tar digest tracks content, release metadata, permissions and symlink targets', t => {
  const root = temp(t);
  makeDir(root, 'out');
  const build = (name, options) => {
    const tree = makeDir(root, name);
    makeDir(tree, 'bin'); makeDir(tree, 'station');
    hostTree(tree, options);
    return hostTarDigest(tarOf(root, tree, join(root, 'out', `${name}.tar`), {
      order: ['.release.json', 'bin', 'bin/pf.mjs', 'station', 'station/station.mjs', 'data.txt', 'link'],
    }));
  };
  const base = build('base', {});
  assert.notEqual(build('min-client', { minClient: '0.3.1' }), base);
  assert.notEqual(build('data', { data: 'changed\n' }), base);
  assert.notEqual(build('mode', { mode: 0o755 }), base);
  assert.notEqual(build('link', { linkTarget: 'other.txt' }), base);
});

function linuxTree(root, { version = '0.3.0-dev.20261221.1', extra = '' } = {}) {
  makeDir(root, '0.3.0-dev/resources');
  put(root, '0.3.0-dev/resources/app.asar', `asar bytes ${extra}\n`);
  put(root, '0.3.0-dev/resources/release.json', `${JSON.stringify({ version, ...(extra ? { extra } : {}) })}\n`);
  put(root, '0.3.0-dev/polyforge-client', '#!/bin/sh\nexit 0\n', 0o755);
  symlinkSync('polyforge-client', join(root, '0.3.0-dev/polyforge-client-link'));
  return root;
}

test('linux client digest ignores order, mtime and release version, and tracks app content', t => {
  const root = temp(t);
  makeDir(root, 'out');
  const build = (name, options, { order, mtime }) => {
    const tree = makeDir(root, name);
    linuxTree(tree, options);
    const tar = join(root, 'out', `${name}.tar`);
    tarOf(root, tree, tar, { order, mtime });
    const gz = `${tar}.gz`;
    execFileSync('bash', ['-c', 'gzip -n -c "$1" > "$2"', '_', tar, gz]);
    return gz;
  };
  const orderA = ['0.3.0-dev', '0.3.0-dev/resources', '0.3.0-dev/resources/app.asar', '0.3.0-dev/resources/release.json',
    '0.3.0-dev/polyforge-client', '0.3.0-dev/polyforge-client-link'];
  const orderB = ['0.3.0-dev/polyforge-client-link', '0.3.0-dev/polyforge-client', '0.3.0-dev/resources/release.json',
    '0.3.0-dev/resources/app.asar', '0.3.0-dev/resources', '0.3.0-dev'];
  const a = linuxClientDigest(build('a', { version: '0.3.0-dev.20261221.1' }, { order: orderA, mtime: '@1000' }));
  const b = linuxClientDigest(build('b', { version: '0.3.0-dev.20261221.2' }, { order: orderB, mtime: '@2000' }));
  assert.match(a, hex64);
  assert.equal(a, b);
  const c = linuxClientDigest(build('c', { version: '0.3.0-dev.20261221.2', extra: 'x' }, { order: orderA, mtime: '@1000' }));
  assert.notEqual(c, a);
});

function useFakeSevenZip(t, root) {
  const old = process.env.ELECTRON_BUILDER_7ZIP_PATH;
  t.after(() => { if (old === undefined) delete process.env.ELECTRON_BUILDER_7ZIP_PATH; else process.env.ELECTRON_BUILDER_7ZIP_PATH = old; });
  process.env.ELECTRON_BUILDER_7ZIP_PATH = put(root, '7za',
    '#!/bin/sh\nfor last; do case $last in -o*) to=${last#-o};; esac; done\ntar -xf "$last" -C "$to"\n', 0o755);
}

function windowsInstaller(root, name, { version = '0.3.0-dev.20261221.1', extra = '', asar = ['out/main/index.js'], mtime } = {}) {
  const app = makeDir(root, `${name}/app`), installer = makeDir(root, `${name}/installer`);
  put(app, 'Polyforge Dev.exe', 'program\n', 0o755);
  put(app, 'resources/release.json', `${JSON.stringify({ version })}\n`);
  execFileSync(process.execPath, [asarFixture, join(app, 'resources/app.asar'), ...asar]);
  if (extra) put(app, extra, 'extra\n');
  makeDir(installer, '$PLUGINSDIR');
  tarOf(root, app, join(installer, '$PLUGINSDIR/app-64.7z'), { mtime });
  return tarOf(root, installer, join(root, `${name}.exe`), { mtime });
}

test('windows client digest ignores mtime and release version, and tracks app content', t => {
  const root = temp(t);
  useFakeSevenZip(t, root);
  const a = windowsInstaller(root, 'a', { mtime: '@1000' });
  const digest = windowsClientDigest(a);
  assert.match(digest, hex64);
  assert.equal(windowsClientDigest(windowsInstaller(root, 'b', { version: '0.3.0-dev.20261221.2', mtime: '@2000' })), digest);
  assert.notEqual(windowsClientDigest(windowsInstaller(root, 'c', { extra: 'resources/more.txt' })), digest);
  const cliRun = spawnSync(process.execPath, [cli, 'windows-client', a], { encoding: 'utf8' });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.equal(cliRun.stdout, `${digest}\n`);
});

test('a Windows installer with a .node module beside or inside app.asar is refused', t => {
  const root = temp(t);
  useFakeSevenZip(t, root);
  const errorsOf = (name, options) => checkClientPackage(windowsInstaller(root, name, options)).errors;
  assert.equal(errorsOf('clean', {}), undefined);
  assert.deepEqual(errorsOf('beside', { extra: 'resources/sshcrypto.node' }), ['package: resources/sshcrypto.node']);
  assert.deepEqual(errorsOf('inside', { asar: ['out/main/index.js', 'out/main/chunks/sshcrypto.node'] }),
    ['app.asar resources/app.asar: out/main/chunks/sshcrypto.node']);
});

function fakeDmgTools(root) {
  const dir = makeDir(root, 'dmgtools');
  put(dir, 'dmg', '#!/bin/sh\ncp "$2" "$3"\n', 0o755);
  put(dir, 'hfsplus', '#!/bin/sh\nimage=$2; for last; do :; done\ntar -xf "$image" -C "$last"\n', 0o755);
  return dir;
}

function macho(prefixByte, tail) {
  const head = Buffer.alloc(64, 0);
  head.writeUInt32LE(0xfeedfacf, 0);
  head.writeUInt32LE(1, 16);
  head.writeUInt32LE(0x1d, 32);
  head.writeUInt32LE(16, 36);
  head.writeUInt32LE(64, 40);
  head.writeUInt32LE(tail.length, 44);
  head[10] = prefixByte;
  return Buffer.concat([head, Buffer.from(tail)]);
}

function macTree(root, { version = '0.3.0-dev.20261221.1', extra = '', code = 'v1', machoByte = 1, machoTail = 'sig-a' } = {}) {
  const app = 'Polyforge Dev.app';
  makeDir(root, `${app}/Contents/MacOS`);
  makeDir(root, `${app}/Contents/Resources`);
  makeDir(root, `${app}/Contents/_CodeSignature`);
  put(root, `${app}/Contents/Info.plist`, '<plist><dict><key>LSMinimumSystemVersion</key><string>13.0</string></dict></plist>\n');
  put(root, `${app}/Contents/Resources/app.asar`, 'asar bytes\n');
  put(root, `${app}/Contents/Resources/release.json`, `${JSON.stringify({ version, ...(extra ? { extra } : {}) })}\n`);
  put(root, `${app}/Contents/Resources/link`, 'target');
  symlinkSync('link', join(root, `${app}/Contents/Resources/link2`));
  put(root, `${app}/Contents/_CodeSignature/CodeResources`, `${code}\n`);
  put(root, `${app}/Contents/MacOS/Polyforge Dev`, macho(machoByte, machoTail), 0o755);
  return root;
}

function dmgOf(root, tree, out, order) {
  const app = 'Polyforge Dev.app';
  return tarOf(root, tree, out, { order: order ?? [app], mtime: '@1000' });
}

test('mac app digest drops HFS+ noise, CodeResources, release version and Mach-O signature tail', t => {
  const root = temp(t);
  const tools = fakeDmgTools(root);
  makeDir(root, 'out');
  const orderA = ['Polyforge Dev.app', 'Polyforge Dev.app/Contents', 'Polyforge Dev.app/Contents/Info.plist',
    'Polyforge Dev.app/Contents/MacOS', 'Polyforge Dev.app/Contents/MacOS/Polyforge Dev',
    'Polyforge Dev.app/Contents/Resources', 'Polyforge Dev.app/Contents/Resources/app.asar',
    'Polyforge Dev.app/Contents/Resources/release.json', 'Polyforge Dev.app/Contents/Resources/link',
    'Polyforge Dev.app/Contents/Resources/link2', 'Polyforge Dev.app/Contents/_CodeSignature',
    'Polyforge Dev.app/Contents/_CodeSignature/CodeResources'];
  const build = (name, opts, { order = orderA, mtime = '@1000' } = {}) => {
    const tree = makeDir(root, name);
    macTree(tree, opts);
    const dmg = join(root, 'out', `${name}.dmg`);
    tarOf(root, tree, dmg, { order, mtime });
    return macAppDigest(dmg, { dmgTools: tools });
  };
  const a = build('a', { version: '0.3.0-dev.20261221.1', code: 'v1', machoTail: 'sig-a' });
  const b = build('b', { version: '0.3.0-dev.20261221.2', code: 'v2', machoTail: 'sig-b' },
    { order: [...orderA].reverse(), mtime: '@2000' });
  assert.match(a, hex64);
  assert.equal(a, b);
  assert.notEqual(build('release-key', { extra: 'x' }), a);
  assert.notEqual(build('macho-code', { machoByte: 2 }), a);
  assert.equal(build('code-resources-only', { code: 'other' }), a);
});

test('Mach-O prefix strips the code signature of fat binaries too', () => {
  const sliceA = macho(1, 'tail-a');
  const sliceB = macho(1, 'tail-b');
  const fat = slice => {
    const header = Buffer.alloc(28);
    header.writeUInt32BE(0xcafebabe, 0);
    header.writeUInt32BE(1, 4);
    header.writeUInt32BE(0x0100000c, 8);
    header.writeUInt32BE(0, 12);
    header.writeUInt32BE(28, 16);
    header.writeUInt32BE(slice.length, 20);
    header.writeUInt32BE(12, 24);
    return Buffer.concat([header, slice]);
  };
  assert.deepEqual(machoCodePrefix(fat(sliceA)), machoCodePrefix(fat(sliceB)));
  assert.notDeepEqual(machoCodePrefix(fat(sliceA)), machoCodePrefix(fat(macho(2, 'tail-a'))));
});

function fakeApksigner(root) {
  const dir = makeDir(root, 'build-tools-36.1.0');
  put(dir, 'apksigner', '#!/bin/sh\nfor last; do :; done\ncert=$(sed -n "s/^cert=//p" "$last")\necho "Signer #1 certificate SHA-256 digest: $cert"\n', 0o755);
  return dir;
}

function androidTree(root, { extra = '', mode = 0o644 } = {}) {
  const dir = makeDir(root, 'android');
  makeDir(dir, 'app');
  makeDir(dir, 'build/tsbridge');
  put(dir, 'app/build.gradle.kts', 'val minHost = "0.3.0-dev.26"\n');
  put(dir, 'build/tsbridge/tsbridge.aar', 'aar bytes\n');
  put(dir, 'variant.txt', `seed ${extra}\n`, mode);
  return dir;
}

test('android digest tracks the source snapshot and certificate but not snapshot container metadata', t => {
  const root = temp(t);
  const tools = fakeApksigner(root);
  const cert = 'c'.repeat(64), other = 'd'.repeat(64);
  const apk = put(root, 'a.apk', `cert=${cert}\n`);
  const apkOther = put(root, 'c.apk', `cert=${other}\n`);
  const treeA = androidTree(join(root, 'ta'));
  const treeB = androidTree(join(root, 'tb'));
  const tarA = join(root, 'snap-a.tar.gz'), tarB = join(root, 'snap-b.tar.gz');
  execFileSync('bash', ['-c', 'tar --sort=name --mtime=@1000 --owner=0 --group=0 -C "$1" -cf - android | gzip -n > "$2"', '_', dirname(treeA), tarA]);
  const orderB = ['android/variant.txt', 'android/build/tsbridge/tsbridge.aar', 'android/build/tsbridge', 'android/build',
    'android/app/build.gradle.kts', 'android/app', 'android'];
  tarOf(root, dirname(treeB), tarB, { order: orderB, mtime: '@2000' });
  execFileSync('bash', ['-c', 'gzip -n -c "$1" > "$2"', '_', tarB, tarB + '.gz']);
  const old = process.env.ANDROID_BUILD_TOOLS;
  t.after(() => { if (old === undefined) delete process.env.ANDROID_BUILD_TOOLS; else process.env.ANDROID_BUILD_TOOLS = old; });
  process.env.ANDROID_BUILD_TOOLS = tools;
  const dirDigest = androidDigest(apk, treeA);
  assert.match(dirDigest, hex64);
  assert.equal(androidDigest(apk, tarA), dirDigest);
  assert.equal(androidDigest(apk, tarB + '.gz'), dirDigest);
  assert.notEqual(androidDigest(apkOther, treeA), dirDigest);
  assert.notEqual(androidDigest(apk, androidTree(join(root, 'tc'), { extra: 'changed' })), dirDigest);
  assert.notEqual(androidDigest(apk, androidTree(join(root, 'td'), { mode: 0o755 })), dirDigest);
  const cliRun = spawnSync(process.execPath, [cli, 'android', apk, tarA], { encoding: 'utf8', env: { ...process.env } });
  assert.equal(cliRun.status, 0, cliRun.stderr);
  assert.equal(cliRun.stdout, `${dirDigest}\n`);
});

function aihubSource(root, name, { dockerfile = 'FROM debian:bookworm-slim\nCOPY aihub /aihub\n', source = 'package main\n', goMod = 'module fixture\n\ngo 1.26.12\n' } = {}) {
  const src = makeDir(root, `aihub-src-${name}`);
  makeDir(src, 'cmd/aihub'); makeDir(src, 'deploy');
  put(src, 'cmd/aihub/main.go', source);
  put(src, 'deploy/Dockerfile', dockerfile);
  if (goMod !== null) put(src, 'go.mod', goMod);
  return src;
}

function fakeAihubGo(root) {
  return put(makeDir(root, 'aihub-bin'), 'go', '#!/bin/sh\nout=; while [ $# -gt 0 ]; do if [ "$1" = -o ]; then out=$2; shift 2; else shift; fi; done\ncat cmd/aihub/main.go > "$out"\nprintf "%s %s\\n" "$GOOS/$GOARCH" "${GOTOOLCHAIN:-}" >> "$out"\n', 0o755);
}

function aihubDeploy(root, name, { released = 'v0.3.0-rc.5\n', sql = 'select 1;\n', extra = '' } = {}) {
  const kit = makeDir(root, `aihub-kit-${name}`);
  makeDir(kit, 'sql/v0.3.17');
  put(kit, 'deploy.sh', '#!/bin/sh\necho deploy\n', 0o755);
  put(kit, 'docker-compose.yml', 'services: {}\n');
  put(kit, 'released-versions', released);
  put(kit, 'sql/v0.3.17/upgrade.sql', sql);
  if (extra) put(kit, 'extra.txt', extra);
  const out = join(root, `polyforge-aihub-deploy-0.3.0-dev.20261221.1-${name}.tar.gz`);
  execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '-czf', out, '-C', kit, '.']);
  return out;
}

test('aihub digest covers unstamped binaries, Dockerfile and deploy package files, not released-versions or archive metadata', t => {
  const root = temp(t), src = aihubSource(root, 'base'), go = fakeAihubGo(root);
  const a = aihubDeploy(root, 'a', { released: 'v0.3.0-rc.5\n' });
  const b = aihubDeploy(root, 'b', { released: 'v0.3.0-rc.5\nv0.3.0-dev.20261221.1\n' });
  const digest = aihubDigest(a, { source: src, go });
  assert.match(digest, hex64);
  assert.equal(aihubDigest(b, { source: src, go }), digest);
  const dir = makeDir(root, 'out');
  put(dir, 'polyforge-aihub-deploy-0.3.0-dev.20261221.1.tar.gz', readFileSync(a));
  put(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.tar.zst', 'archive bytes do not count');
  assert.equal(aihubDigest(join(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.tar.zst'), { source: src, go }), digest);
  assert.notEqual(aihubDigest(aihubDeploy(root, 'c', { sql: 'select 2;\n' }), { source: src, go }), digest);
  assert.notEqual(aihubDigest(aihubDeploy(root, 'd', { extra: 'changed\n' }), { source: src, go }), digest);
  const dockerSrc = aihubSource(root, 'docker', { dockerfile: 'FROM debian:bookworm-slim\nRUN true\n' });
  assert.notEqual(aihubDigest(a, { source: dockerSrc, go }), digest);
  assert.notEqual(aihubDigest(a, { source: aihubSource(root, 'code', { source: 'package main // changed\n' }), go }), digest);
});

test('aihub CLI accepts the deploy package, image archive or description path', t => {
  const root = temp(t), src = aihubSource(root, 'cli'), go = fakeAihubGo(root), dir = makeDir(root, 'out');
  const deploy = join(dir, 'polyforge-aihub-deploy-0.3.0-dev.20261221.1.tar.gz');
  put(dir, 'polyforge-aihub-deploy-0.3.0-dev.20261221.1.tar.gz', readFileSync(aihubDeploy(root, 'cli')));
  put(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.tar.zst', 'stamped archive');
  put(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.json', '{}');
  const env = { ...process.env, PATH: `${dirname(go)}:${process.env.PATH}` };
  const want = `${aihubDigest(deploy, { source: src, go })}\n`;
  for (const file of [deploy, join(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.tar.zst'), join(dir, 'polyforge-aihub-0.3.0-dev.20261221.1-arm64.json')]) {
    const run = spawnSync(process.execPath, [cli, 'aihub', file, '--source', src], { encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, want);
  }
  const bad = spawnSync(process.execPath, [cli, 'aihub', join(root, 'missing.tar.gz'), '--source', src], { encoding: 'utf8', env });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /content-digest:/);
});

test('CLI prints the digest, overlaps the module API and refuses bad input', t => {
  const root = temp(t);
  const tree = makeDir(root, 'tree');
  makeDir(tree, 'bin'); makeDir(tree, 'station');
  hostTree(tree);
  makeDir(root, 'out');
  const tar = tarOf(root, tree, join(root, 'out/host.tar'), { order: ['.release.json', 'bin', 'bin/pf.mjs', 'station', 'station/station.mjs', 'data.txt', 'link'] });
  const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const ok = run(['native-host', tar]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, `${hostTarDigest(tar)}\n`);
  assert.equal(run([]).status, 2);
  assert.equal(run(['unknown', tar]).status, 2);
  const bad = run(['native-host', join(root, 'missing.tar')]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /content-digest:/);
  assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] }), '{"a":[{"c":3,"d":2}],"b":1}');
});

test('aihub digest ignores umask: the same commit checked out at 022 and 077 matches', t => {
  const root = temp(t), go = fakeAihubGo(root);
  const repo = makeDir(root, 'umask-repo');
  makeDir(repo, 'cmd/aihub'); makeDir(repo, 'deploy');
  put(repo, 'cmd/aihub/main.go', 'package main\n');
  put(repo, 'deploy/Dockerfile', 'FROM debian:bookworm-slim\n');
  put(repo, 'go.mod', 'module fixture\n\ngo 1.26.12\n');
  execFileSync('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'fixture']);
  const clone = (name, umask) => {
    const dir = join(root, name);
    execFileSync('bash', ['-c', `umask ${umask}; git clone -q "$1" "$2"`, '_', repo, dir]);
    return dir;
  };
  const c022 = clone('clone-022', '022');
  const c077 = clone('clone-077', '077');
  assert.equal(statSync(join(c022, 'deploy/Dockerfile')).mode & 0o777, 0o644);
  assert.equal(statSync(join(c077, 'deploy/Dockerfile')).mode & 0o777, 0o600);
  const pkg = aihubDeploy(root, 'umask');
  makeDir(root, 'out');
  const base = aihubDigest(pkg, { source: c022, go });
  assert.match(base, hex64);
  assert.equal(aihubDigest(pkg, { source: c077, go }), base);
  chmodSync(join(c077, 'deploy/Dockerfile'), 0o700);
  const executable = aihubDigest(pkg, { source: c077, go });
  assert.notEqual(executable, base);
  chmodSync(join(c077, 'deploy/Dockerfile'), 0o755);
  assert.equal(aihubDigest(pkg, { source: c077, go }), executable);
});

test('host, linux, mac and android digests ignore read/write bits', t => {
  const root = temp(t);
  makeDir(root, 'out');
  const hostDigest = (name, strip) => {
    const tree = makeDir(root, name);
    makeDir(tree, 'bin'); makeDir(tree, 'station');
    hostTree(tree);
    if (strip) execFileSync('chmod', ['-R', 'go-rwx', tree]);
    const tar = tarOf(root, tree, join(root, 'out', `${name}.tar`),
      { order: ['.release.json', 'bin', 'bin/pf.mjs', 'station', 'station/station.mjs', 'data.txt', 'link'] });
    return hostTarDigest(tar);
  };
  assert.equal(hostDigest('host-strip', true), hostDigest('host-base', false));

  const linuxDigest = (name, strip) => {
    const tree = makeDir(root, name);
    linuxTree(tree);
    if (strip) execFileSync('chmod', ['-R', 'go-rwx', tree]);
    const tar = join(root, 'out', `${name}.tar`);
    tarOf(root, tree, tar, { order: ['0.3.0-dev', '0.3.0-dev/resources', '0.3.0-dev/resources/app.asar',
      '0.3.0-dev/resources/release.json', '0.3.0-dev/polyforge-client', '0.3.0-dev/polyforge-client-link'] });
    const gz = `${tar}.gz`;
    execFileSync('bash', ['-c', 'gzip -n -c "$1" > "$2"', '_', tar, gz]);
    return linuxClientDigest(gz);
  };
  assert.equal(linuxDigest('linux-strip', true), linuxDigest('linux-base', false));

  const tools = fakeDmgTools(root);
  const macDigest = (name, strip) => {
    const tree = makeDir(root, name);
    macTree(tree);
    if (strip) execFileSync('chmod', ['-R', 'go-rwx', tree]);
    const dmg = join(root, 'out', `${name}.dmg`);
    dmgOf(root, tree, dmg);
    return macAppDigest(dmg, { dmgTools: tools });
  };
  assert.equal(macDigest('mac-strip', true), macDigest('mac-base', false));

  const apkTools = fakeApksigner(root);
  const oldTools = process.env.ANDROID_BUILD_TOOLS;
  t.after(() => { if (oldTools === undefined) delete process.env.ANDROID_BUILD_TOOLS; else process.env.ANDROID_BUILD_TOOLS = oldTools; });
  process.env.ANDROID_BUILD_TOOLS = apkTools;
  const apk = put(root, 'rw.apk', `cert=${'c'.repeat(64)}\n`);
  const androidDigestOf = (name, strip) => {
    const base = join(root, name);
    const tree = androidTree(base);
    if (strip) execFileSync('chmod', ['-R', 'go-rwx', base]);
    return androidDigest(apk, tree);
  };
  assert.equal(androidDigestOf('android-strip', true), androidDigestOf('android-base', false));
});

test('aihub digest builds with the toolchain go.mod pins, not PATH or GOTOOLCHAIN', t => {
  const root = temp(t), go = fakeAihubGo(root), pkg = aihubDeploy(root, 'toolchain');
  const pinned = aihubSource(root, 'pinned', { goMod: 'module fixture\n\ngo 1.26\n\ntoolchain go1.26.12\n' });
  const goOnly = aihubSource(root, 'go-only', { goMod: 'module fixture\n\ngo 1.26.12\n' });
  const older = aihubSource(root, 'older', { goMod: 'module fixture\n\ngo 1.26\n\ntoolchain go1.26.11\n' });
  const missing = aihubSource(root, 'missing-mod', { goMod: null });
  const partial = aihubSource(root, 'partial-go', { goMod: 'module fixture\n\ngo 1.26\n' });
  const old = process.env.GOTOOLCHAIN;
  t.after(() => { if (old === undefined) delete process.env.GOTOOLCHAIN; else process.env.GOTOOLCHAIN = old; });
  delete process.env.GOTOOLCHAIN;
  const fromToolchain = aihubDigest(pkg, { source: pinned, go });
  assert.match(fromToolchain, hex64);
  process.env.GOTOOLCHAIN = 'local';
  assert.equal(aihubDigest(pkg, { source: pinned, go }), fromToolchain);
  delete process.env.GOTOOLCHAIN;
  assert.equal(aihubDigest(pkg, { source: goOnly, go }), fromToolchain);
  assert.notEqual(aihubDigest(pkg, { source: older, go }), fromToolchain);
  assert.throws(() => aihubDigest(pkg, { source: missing, go }), /go\.mod/);
  assert.throws(() => aihubDigest(pkg, { source: partial, go }), /go\.mod|toolchain|version/i);
});
