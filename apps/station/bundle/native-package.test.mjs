import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./native-package.mjs', import.meta.url));
const version = '0.3.0-dev.20261211.1';
const commit = 'a'.repeat(40);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pf-native-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function put(name, bytes) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    return path;
  }
  put('pf-artifact/pf', `console.log(JSON.stringify(${JSON.stringify({ version, commit })}));\n`);
  for (const part of ['common', 'ticket']) put(`pf-artifact/workflows/_butler/${part}.md`, `book ${part}`);
  put('pf-artifact/workflows/develop/LANE.md', 'name: develop\n');
  put('pf-artifact/workflows/_shared/example', 'shared');
  for (const skill of ['polyforge', 'output-format', 'lane-authoring', 'ticket-talk', 'polyforge-feedback', 'project-onboarding', 'agent-authoring', 'skill-authoring', 'automation-authoring']) put(`pf-artifact/skills/${skill}/SKILL.md`, 'skill');
  put('web/index.html', '<html></html>');
  put('web/assets/test.js', 'void 0');
  put('hostop.mjs', 'export {};');
  put('runtime/LICENSE', 'license');
  put('runtime/bin/node', 'node');
  put('tailscale/tailscale', 'ts-cli');
  put('tailscale/tailscaled', 'ts-daemon');
  put('tailscale/LICENSE', 'tailscale license');
  put('pf-artifact/aihub', 'aihub');
  function inputs(arch, out, tailscale = true) {
    const args = [cli, '--unsigned', '--arch', arch, '--version', version, '--min-client', '0.3.0-rc.4.dev.5',
      '--pf-artifact', join(root, 'pf-artifact'), '--runtime', join(root, 'runtime')];
    if (tailscale) args.push('--tailscale', join(root, 'tailscale'));
    args.push('--web', join(root, 'web'), '--hostop', join(root, 'hostop.mjs'), '--out', join(root, out));
    return args;
  }
  return { root, put, inputs, pack(arch = 'amd64', out = 'out') {
    const result = spawnSync(process.execPath, inputs(arch, out), { encoding: 'utf8' });
    return [result, join(root, out, `polyforge-host-${version}-linux-${arch}.tar`)];
  } };
}

test('both Linux architectures package a directly usable version root with stable metadata', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const { readNativeRelease } = await import('@polyforge/host');
  for (const arch of ['amd64', 'arm64']) {
    const [result, archive] = f.pack(arch);
    assert.equal(result.status, 0, result.stderr);
    const sha = digest(readFileSync(archive));
    assert.equal(readNativeRelease(archive, sha).platform, `linux/${arch}`);
    assert.equal(execFileSync('sha256sum', ['-c', `${archive}.sha256`], { cwd: dirname(archive), encoding: 'utf8' }).trim().endsWith(': OK'), true);
    const release = join(f.root, arch);
    mkdirSync(release);
    execFileSync('tar', ['-xf', archive, '-C', release]);
    assert.deepEqual(JSON.parse(readFileSync(join(release, '.release.json'), 'utf8')), { version, platform: `linux/${arch}`, commit, minClient: '0.3.0-rc.4.dev.5' });
    assert.deepEqual(readdirSync(release).sort(), ['.release.json', 'bin', 'hostop', 'runtime', 'station', 'tailscale', 'web', 'workflows']);
    assert.deepEqual(readdirSync(join(release, 'tailscale')).sort(), ['LICENSE', 'tailscale', 'tailscaled']);
    assert.equal(statSync(join(release, 'tailscale', 'tailscale')).mode & 0o111, 0o111);
    assert.equal(statSync(join(release, 'tailscale', 'tailscaled')).mode & 0o111, 0o111);
    assert.equal(readFileSync(join(release, 'tailscale', 'LICENSE'), 'utf8'), 'tailscale license');
    assert.ok(!readdirSync(join(release, 'station')).some(name => /^(launcher|migrate-v02|src.ts)$/.test(name)));
    const runtime = join(release, 'runtime/bin/node');
    writeFileSync(runtime, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
    assert.equal(execFileSync(join(release, 'bin/pf'), ['arg with spaces'], { encoding: 'utf8' }), `${join(release, 'bin/pf.mjs')}\narg with spaces\n`);
  }
  const [repeat, other] = f.pack('amd64', 'other');
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.deepEqual(readFileSync(other), readFileSync(join(f.root, 'out', other.split('/').at(-1))));
  assert.throws(() => readNativeRelease(other, '0'.repeat(64)), /SHA-256 mismatch/);
});

test('Darwin arm64 packages pf-pty, and retention keeps three published dev pairs per system', { timeout: 120_000 }, async t => {
  const f = fixture(t);
  const { readNativeRelease } = await import('@polyforge/host');
  function older(os) {
    return ['20261208.1', '20261209.1', '20261210.1'].flatMap(stamp => {
      const name = `polyforge-host-0.3.0-dev.${stamp}-${os}-arm64.tar`;
      return [name, `${name}.sha256`];
    });
  }
  const linux = older('linux'), darwin = older('darwin');
  for (const name of [...linux, ...darwin, 'unrelated.tar']) f.put(`out/${name}`, 'existing development artifact');
  const name = `polyforge-host-${version}-darwin-arm64.tar`;
  f.put(`out/${name}.sha256`, 'interrupted publication');
  function pack({ out = 'out', arch = 'arm64' } = {}) {
    const args = [...f.inputs(arch, out), '--os', 'darwin', '--prune-dev'];
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  }
  const pty = f.put('pf-artifact/pf-pty', 'pty');
  const built = pack();
  assert.equal(built.status, 0, built.stderr);
  const archive = join(f.root, 'out', name);
  const sha = digest(readFileSync(archive));
  assert.deepEqual(readNativeRelease(archive, sha), { version, platform: 'darwin/arm64', commit, minClient: '0.3.0-rc.4.dev.5' });
  assert.equal(readFileSync(`${archive}.sha256`, 'utf8'), `${sha}  ${name}\n`);
  assert.deepEqual(readdirSync(dirname(archive)).sort(), [...linux, ...darwin.slice(2), 'unrelated.tar', name, `${name}.sha256`].sort());
  const members = execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(members.includes('bin/pf-pty'));
  assert.deepEqual(members.filter(member => member.startsWith('tailscale/')).sort(),
    ['tailscale/LICENSE', 'tailscale/tailscale', 'tailscale/tailscaled']);
  const extracted = join(f.root, 'extracted');
  mkdirSync(extracted);
  execFileSync('tar', ['-xf', archive, '-C', extracted]);
  assert.equal(statSync(join(extracted, 'tailscale', 'tailscale')).mode & 0o111, 0o111);
  assert.equal(statSync(join(extracted, 'tailscale', 'tailscaled')).mode & 0o111, 0o111);
  assert.equal(readFileSync(join(extracted, 'tailscale', 'LICENSE'), 'utf8'), 'tailscale license');
  assert.equal(readFileSync(join(extracted, 'tailscale', 'tailscale'), 'utf8'), 'ts-cli');
  assert.equal(readFileSync(join(extracted, 'tailscale', 'tailscaled'), 'utf8'), 'ts-daemon');

  const invalidArch = pack({ arch: 'amd64', out: 'bad' });
  assert.notEqual(invalidArch.status, 0);
  assert.match(invalidArch.stderr, /architecture/);
  rmSync(pty);
  const missing = spawnSync(process.execPath, [...f.inputs('arm64', 'bad'), '--os', 'darwin'], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /pf-pty/);
  rmSync(join(f.root, 'tailscale', 'LICENSE'));
  const noLicense = spawnSync(process.execPath, [...f.inputs('arm64', 'bad'), '--os', 'darwin'], { encoding: 'utf8' });
  assert.notEqual(noLicense.status, 0);
  assert.match(noLicense.stderr, /Expected --tailscale to hold exactly/);
});

test('both platforms refuse to package without --tailscale; the dir holds exactly its three files', { timeout: 30_000 }, t => {
  const f = fixture(t);
  for (const osArgs of [[], ['--os', 'darwin']]) {
    const without = spawnSync(process.execPath, [...f.inputs('amd64', 'bad', false), ...osArgs], { encoding: 'utf8' });
    assert.notEqual(without.status, 0);
    assert.match(without.stderr, /--tailscale/);
  }
  f.put('tailscale/extra', 'no');
  const extra = spawnSync(process.execPath, f.inputs('amd64', 'bad'), { encoding: 'utf8' });
  assert.notEqual(extra.status, 0);
  assert.match(extra.stderr, /Expected --tailscale to hold exactly/);
  const darwin = spawnSync(process.execPath, [...f.inputs('arm64', 'bad'), '--os', 'darwin'], { encoding: 'utf8' });
  assert.notEqual(darwin.status, 0);
  assert.match(darwin.stderr, /Expected --tailscale to hold exactly/);
});

test('the shared AIHub\'s launch entries do not set the native AIHub opt-in', () => {
  for (const file of ['../../../deploy/Dockerfile', '../../../deploy/docker-compose.yml']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /\bPF_AIHUB_BUILTIN\b/, file);
  }
});

test('a built host package answers pf help <topic> from the station skills it carries, outside the repository', { timeout: 180_000 }, t => {
  const f = fixture(t);
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const buildDir = mkdtempSync(join(tmpdir(), 'pf-real-build-'));
  t.after(() => rmSync(buildDir, { recursive: true, force: true }));
  const builtPf = join(buildDir, 'pf');
  const build = spawnSync(process.execPath, [join(repo, 'apps/pf/scripts/build.mjs'), '--outfile', builtPf, '--version', version, '--commit', commit], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '' },
  });
  assert.equal(build.status, 0, build.stderr);
  f.put('pf-artifact/pf', readFileSync(builtPf));
  cpSync(join(repo, 'skills'), join(f.root, 'pf-artifact/skills'), { recursive: true, force: true });
  f.put('runtime/bin/node', `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);

  const [packed, archive] = f.pack();
  assert.equal(packed.status, 0, packed.stderr);
  const outside = mkdtempSync(join(tmpdir(), 'pf-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  execFileSync('tar', ['-xf', archive, '-C', outside]);
  for (const topic of ['agents', 'workflow-format', 'checks-format', 'agent-format']) {
    const answer = spawnSync(join(outside, 'bin', 'pf'), ['help', topic], {
      cwd: outside, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: outside },
    });
    assert.equal(answer.status, 0, `${topic}: ${answer.stderr}`);
    assert.equal(answer.stderr, '');
    const packaged = readFileSync(join(outside, 'station', 'skills', 'polyforge', 'verbs', `${topic}.md`), 'utf8');
    assert.equal(answer.stdout, packaged, topic);
    assert.equal(answer.stdout, readFileSync(join(repo, `skills/polyforge/verbs/${topic}.md`), 'utf8'), topic);
  }
});
