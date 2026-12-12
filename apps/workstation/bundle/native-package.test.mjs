import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./native-package.mjs', import.meta.url));
const version = '0.3.0-rc.5-local.20261211T0930';
const commit = 'a'.repeat(40);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const run = promisify(execFile);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pf-native-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(name, bytes) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }
  function elf(machine) {
    const bytes = Buffer.alloc(64);
    bytes.set([0x7f, 69, 76, 70, 2, 1, 1]);
    bytes.writeUInt16LE(2, 16);
    bytes.writeUInt16LE(machine, 18);
    bytes.writeUInt32LE(1, 20);
    return bytes;
  }
  put('pf-artifact/pf', `console.log(JSON.stringify(${JSON.stringify({ version, commit })}));\n`);
  put('pf-artifact/workflows/develop/workflow.yaml', 'name: develop\n');
  put('pf-artifact/workflows/_shared/example', 'shared');
  for (const skill of ['polyforge', 'output-format']) put(`pf-artifact/skills/${skill}/SKILL.md`, 'skill');
  put('web/index.html', '<html></html>');
  put('web/assets/test.js', 'void 0');
  put('hostop.mjs', 'export {};');
  put('runtime/LICENSE', 'license');
  function inputs(arch, out, machine) {
    put('runtime/bin/node', elf(machine));
    put('pf-artifact/aihub', elf(machine));
    return [cli, '--unsigned', '--arch', arch, '--version', version, '--min-client', '0.3.0-rc.4.dev.5',
      '--pf-artifact', join(root, 'pf-artifact'), '--aihub-sha256', digest(elf(machine)), '--runtime', join(root, 'runtime'),
      '--web', join(root, 'web'), '--hostop', join(root, 'hostop.mjs'), '--out', join(root, out)];
  }
  return { root, put, inputs, elf, pack(arch = 'amd64', out = 'out', machine = arch === 'amd64' ? 62 : 183) {
    const result = spawnSync(process.execPath, inputs(arch, out, machine), { encoding: 'utf8' });
    return [result, join(root, out, `polyforge-host-${version}-linux-${arch}.tar`)];
  } };
}

test('both Linux architectures package a directly usable version root with stable metadata', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const { verifyNativeTar } = await import('./native-layout.mjs');
  for (const arch of ['amd64', 'arm64']) {
    const [result, archive] = f.pack(arch);
    assert.equal(result.status, 0, result.stderr);
    const sha = digest(readFileSync(archive));
    assert.equal(verifyNativeTar(archive, sha).release.platform, `linux/${arch}`);
    assert.equal(execFileSync('sha256sum', ['-c', `${archive}.sha256`], { cwd: dirname(archive), encoding: 'utf8' }).trim().endsWith(': OK'), true);
    const release = join(f.root, arch);
    mkdirSync(release);
    execFileSync('tar', ['-xf', archive, '-C', release]);
    assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')), { version, platform: `linux/${arch}`, commit, minClient: '0.3.0-rc.4.dev.5' });
    assert.deepEqual(readdirSync(release).sort(), ['.release.json', 'bin', 'hostop', 'manifest.json', 'runtime', 'station', 'units', 'web', 'workflows']);
    assert.ok(!readdirSync(join(release, 'station')).some(name => /^(launcher|migrate-v02|src.ts)$/.test(name)));
    const station = readFileSync(join(release, 'units/polyforge-station.service.in'), 'utf8');
    assert.match(station, /^ExecStart=@INSTALL@\/current\/runtime\/bin\/node @INSTALL@\/current\/station\/station.mjs$/m);
    assert.match(station, /^Environment=PF_STATION_PF=@INSTALL@\/current\/bin\/pf$/m);
    assert.doesNotMatch(station, /\bPF_AIHUB_BUILTIN\b/);
    assert.match(station, /^After=network-online.target polyforge-aihub.service$/m);
    assert.match(station, /^Wants=network-online.target polyforge-aihub.service$/m);
    const hub = readFileSync(join(release, 'units/polyforge-aihub.service.in'), 'utf8');
    const service = hub.split('\n[').find(section => section.startsWith('Service]\n')) ?? '';
    assert.match(service, /^Environment=PF_AIHUB_BUILTIN=1$/m);
    assert.match(hub, /^ExecStart=@INSTALL@\/current\/bin\/pf aihub --data-dir @STATE@\/aihub\/data --listen 127.0.0.1:8420$/m);
    for (const unit of [station, hub]) {
      assert.match(unit, /^ConditionPathExists=!@STATE@\/host\/hold$/m);
      assert.match(unit, /^User=@ACCOUNT@$/m);
    }
    assert.deepEqual(readFileSync(join(release, 'units/sudoers.in'), 'utf8').trim().split('NOPASSWD: ')[1].split(', '),
      ['start', 'stop', 'restart', 'is-active'].flatMap(verb => ['aihub', 'station'].map(service => `/usr/bin/systemctl ${verb} polyforge-${service}.service`)));
    const runtime = join(release, 'runtime/bin/node');
    writeFileSync(runtime, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    assert.equal(execFileSync(join(release, 'bin/pf'), ['arg with spaces'], { encoding: 'utf8' }), `${join(release, 'bin/pf.mjs')}\narg with spaces\n`);
  }
  const [duplicate] = f.pack();
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /already exists/i);
  const [repeat, other] = f.pack('amd64', 'other');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(readFileSync(other), readFileSync(join(f.root, 'out', other.split('/').at(-1))));
  const [wrong] = f.pack('arm64', 'bad', 62);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /ELF/);
});

test('Darwin arm64 packages Mach-O executables without Linux units', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const { verifyNativeTar } = await import('./native-layout.mjs');
  const files = ['runtime/bin/node', 'pf-artifact/aihub', 'pf-artifact/pf-pty'];
  const macho = Buffer.alloc(64);
  macho.writeUInt32LE(0xfeedfacf);
  macho.writeUInt32LE(0x0100000c, 4);
  macho.writeUInt32LE(2, 12);
  function older(os) {
    return ['0910', '0920', '0925'].flatMap(time => {
      const name = `polyforge-host-${version.replace('0930', time)}-${os}-arm64.tar`;
      return [name, `${name}.sha256`];
    });
  }
  const linux = older('linux'), darwin = older('darwin');
  for (const name of [...linux, ...darwin]) f.put(`out/${name}`, 'existing development artifact');
  const name = `polyforge-host-${version}-darwin-arm64.tar`;
  f.put(`out/${name}.sha256`, 'interrupted publication');
  function pack({ bad, bytes, out = 'out', omitPTY = false, arch = 'arm64' } = {}) {
    const args = [...f.inputs(arch, out, 183), '--os', 'darwin', '--prune-dev'];
    for (const file of omitPTY ? files.slice(0, 2) : files) f.put(file, file === bad ? bytes : macho);
    args[args.indexOf('--aihub-sha256') + 1] = digest(bad === files[1] ? bytes : macho);
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  }
  const built = pack();
  assert.equal(built.status, 0, built.stderr);
  const archive = join(f.root, 'out', name);
  const sha = digest(readFileSync(archive));
  assert.deepEqual(verifyNativeTar(archive, sha).release, { version, platform: 'darwin/arm64', commit, minClient: '0.3.0-rc.4.dev.5' });
  assert.equal(readFileSync(`${archive}.sha256`, 'utf8'), `${sha}  ${name}\n`);
  assert.deepEqual(readdirSync(dirname(archive)).sort(), [...linux, ...darwin.slice(2), name, `${name}.sha256`].sort());
  const members = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(members.includes('bin/pf-pty'));
  assert.ok(members.every(name => !name.startsWith('units/')));
  const duplicate = pack();
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /already exists/i);

  const x64 = Buffer.from(macho);
  x64.writeUInt32LE(0x01000007, 4);
  const dylib = Buffer.from(macho);
  dylib.writeUInt32LE(6, 12);
  for (const [bad, bytes] of [[files[0], f.elf(183)], [files[1], x64], [files[2], dylib]]) {
    const result = pack({ bad, bytes, out: 'bad' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Mach-O/);
  }
  assert.deepEqual(readdirSync(join(f.root, 'bad')), []);
  const invalidArch = pack({ arch: 'amd64', out: 'bad' });
  assert.notEqual(invalidArch.status, 0);
  assert.match(invalidArch.stderr, /architecture/);
  rmSync(join(f.root, files[2]));
  const missing = pack({ out: 'bad', omitPTY: true });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /pf-pty/);

  const withoutPTY = f.put('darwin-no-pty.tar', readFileSync(archive));
  execFileSync('tar', ['--delete', '-f', withoutPTY, 'bin/pf-pty']);
  assert.throws(() => verifyNativeTar(withoutPTY, digest(readFileSync(withoutPTY))), /Missing.*bin\/pf-pty/);
  const tampered = f.put('darwin-with-unit.tar', readFileSync(archive));
  const unit = 'units/pf.in';
  f.put(unit, 'Linux template');
  execFileSync('tar', ['--append', '--format=ustar', '-f', tampered, '-C', f.root, unit]);
  assert.throws(() => verifyNativeTar(tampered, digest(readFileSync(tampered))), /units\/pf.in/);
});

test('shared AIHub and Kiri launch entries do not set the native AIHub opt-in', () => {
  for (const file of ['../../../deploy/Dockerfile', '../../../deploy/docker-compose.yml',
    '../kiri/Containerfile', '../kiri/start.mjs', '../launcher/hub.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /\bPF_AIHUB_BUILTIN\b/, file);
  }
});

test('same-minute publishers cannot clobber each other, and retention counts published dev pairs only', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const dir = join(f.root, 'out');
  const name = `polyforge-host-${version}-linux-amd64.tar`;
  const older = ['0910', '0920', '0925'].map(minute => name.replace('0930', minute));
  for (const previous of older) {
    f.put(`out/${previous}`, 'old tar');
    f.put(`out/${previous}.sha256`, 'old digest');
  }
  f.put(`out/${name}.sha256`, 'interrupted publication');
  f.put('out/unrelated.tar', 'not a development artifact');
  const args = [...f.inputs('amd64', 'out', 62), '--prune-dev'];
  const results = await Promise.allSettled([run(process.execPath, args), run(process.execPath, args)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = results.find(result => result.status === 'rejected');
  assert.match(rejected.reason.stderr, /already exists/i);
  assert.deepEqual(readdirSync(dir).sort(), [...older.slice(1), name].flatMap(tar => [tar, `${tar}.sha256`]).concat('unrelated.tar').sort());
  assert.equal(readFileSync(join(dir, `${name}.sha256`), 'utf8'), `${digest(readFileSync(join(dir, name)))}  ${name}\n`);
});

test('native tar verification rejects digest mismatch, missing files and tampering before extraction', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const { verifyNativeTar } = await import('./native-layout.mjs');
  const [result, archive] = f.pack();
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => verifyNativeTar(archive, '0'.repeat(64)), /SHA-256/);
  const bytes = readFileSync(archive);
  const marker = Buffer.from('<html></html>');
  const offset = bytes.indexOf(marker);
  assert.notEqual(offset, -1);
  bytes[offset] ^= 1;
  assert.throws(() => verifyNativeTar(f.put('tampered.tar', bytes), digest(bytes)), /tree/i);
  for (const [file, problem] of [['escape.tar', /path/i], ['link.tar', /regular/i], ['missing.tar', /missing/i],
    ['duplicate.tar', /duplicate/i], ['extra.tar', /tree/i]]) {
    const copied = f.put(file, readFileSync(archive));
    f.put('addition', 'addition');
    if (file === 'link.tar') execFileSync('ln', ['-s', 'addition', join(f.root, 'link')]);
    const args = file === 'missing.tar' ? ['--delete', '--file', copied, 'hostop/hostop.mjs']
      : ['--append', '--format=ustar', '--file', copied, '-C', f.root, ...(file === 'escape.tar' ? ['--transform=s|addition|../escape|', 'addition']
        : file === 'extra.tar' ? ['--transform=s|addition|web/assets/addition.js|', 'addition']
        : file === 'duplicate.tar' ? ['--transform=s|addition|web/index.html|', 'addition'] : ['link'])];
    execFileSync('tar', args);
    assert.throws(() => verifyNativeTar(copied, digest(readFileSync(copied))), problem);
  }
});
