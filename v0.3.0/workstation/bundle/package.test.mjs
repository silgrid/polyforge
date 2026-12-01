// carries: v0.3.0/workstation/bundle/package.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./package.mjs', import.meta.url));
const source = fileURLToPath(new URL('../service/', import.meta.url));
const version = '0.3.0-dev.2';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Every file of the service's pi-extensions tree outside its test/ directories, named as the ZIP should. */
async function piExtensionSources(dir = join(source, 'pi-extensions'), parent = 'station/pi-extensions') {
  const found = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (item.name !== 'test') found.push(...await piExtensionSources(join(dir, item.name), `${parent}/${item.name}`));
    } else if (!/\.test\.ts$/.test(item.name)) found.push(`${parent}/${item.name}`);
  }
  return found;
}

async function fixture(t, arch = 'arm64') {
  const root = await mkdtemp(join(tmpdir(), 'polyforge-bundle-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = join(root, 'pf-artifact');
  const workflows = join(artifact, 'workflows');
  const skill = join(artifact, 'skills', 'polyforge');
  const web = join(root, 'web');
  const output = join(root, 'release');
  await mkdir(join(workflows, 'micro'), { recursive: true });
  await mkdir(join(skill, 'hooks'), { recursive: true });
  await mkdir(join(web, 'assets'), { recursive: true });

  // The packager inspects the ELF header and hashes the full fixture without executing it.
  const pf = Buffer.alloc(72);
  pf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  pf.writeUInt16LE(2, 16);
  pf.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
  pf.writeUInt32LE(1, 20);
  pf.write('fixture', 64);
  await writeFile(join(artifact, 'pf'), pf, { mode: 0o600 });
  await writeFile(join(workflows, 'micro', 'workflow.yaml'), 'name: micro\n');
  await writeFile(join(workflows, 'micro', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: polyforge\ndescription: fixture\n---\n');
  await writeFile(join(skill, 'hooks', 'claude-session-start.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(web, 'index.html'), '<script type="module" src="/app/assets/index-test.js"></script>\n');
  await writeFile(join(web, 'assets', 'index-test.js'), 'console.log("fixture");\n');
  await writeFile(join(artifact, 'unrelated.txt'), 'not a bundle input\n');
  await writeFile(join(web, 'unrelated.txt'), 'not a bundle input\n');

  function run(overrides = {}, signingKey = key) {
    const options = { version, channel: 'dev', arch, artifact, sha256: digest(pf), web, output, ...overrides };
    return spawnSync(process.execPath, [script, ...Object.values(options)], { input: signingKey, encoding: 'utf8' });
  }
  return { root, workflows, skill, web, output, pf, run };
}

for (const arch of ['arm64', 'amd64']) {
  test(`packages and signs the ${arch} ZIP`, async t => {
    const { root, pf, run } = await fixture(t, arch);
    const built = run();
    assert.equal(built.status, 0, built.stderr);
    const release = join(root, 'release', 'dev', arch);
    const archive = `bundle-${version}-${arch}.zip`;
    assert.equal(built.stdout.trim(), release);
    assert.deepEqual((await readdir(release)).sort(), [archive, 'manifest.json', 'manifest.sig']);
    const zipPath = join(release, archive);
    const zip = await readFile(zipPath);
    const manifest = await readFile(join(release, 'manifest.json'));
    const signature = await readFile(join(release, 'manifest.sig'));
    assert.deepEqual(JSON.parse(manifest), { version, platform: `linux/${arch}`, archive, sha256: digest(zip), size: zip.length });
    assert.equal(signature.length, 64);
    assert.ok(verify(null, manifest, publicKey, signature));
    assert.equal(verify(null, manifest.subarray(0, -1), publicKey, signature), false);

    const entries = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).trim().split('\n');
    assert.deepEqual(entries, [...entries].sort());
    for (const expected of [
      'bin/pf', 'station/src.ts', 'station/package.json', 'station/adapters/claude.ts', 'station/adapters/claude-workspace-mcp.mjs',
      'station/adapters/pi-restricted-extension.mjs', 'station/adapters/workspace-worker.py',
      'web/index.html', 'web/assets/index-test.js', 'workflows/micro/workflow.yaml', 'workflows/micro/run.sh',
      'station/skills/polyforge/SKILL.md', 'station/skills/polyforge/hooks/claude-session-start.sh',
      'station/pi-extensions/SOURCE.md', 'station/pi-extensions/PROTOCOL.md', 'station/pi-extensions/common.ts',
      'station/pi-extensions/bg-tasks/index.ts', 'station/pi-extensions/bg-tasks/supervisor.ts',
      'station/pi-extensions/subagents/index.ts', 'station/pi-extensions/subagents/guard.ts',
    ]) assert.ok(entries.includes(expected), expected);
    // The extensions ship without their tests and fixtures, and exactly as the service tree holds them.
    assert.deepEqual(entries.filter(entry => entry.startsWith('station/pi-extensions/')), (await piExtensionSources()).sort());
    assert.ok(entries.every(entry => !/^station\/pi-extensions\/.*(?:\/test\/|\.test\.ts$|\.mjs$)/.test(entry)));
    // Images already in use extract only these roots (runtime.mjs); a new root would refuse the whole Bundle.
    assert.deepEqual([...new Set(entries.map(entry => entry.split('/')[0]))].sort(), ['bin', 'station', 'web', 'workflows']);
    assert.ok(entries.every(entry => !/\.test\.ts$|\.d\.mts$|(?:^|\/)(?:fixtures|test)\/|unrelated\.txt$/.test(entry)));
    const extracted = join(root, 'extracted');
    execFileSync('unzip', ['-q', zipPath, '-d', extracted]);
    assert.equal((await stat(join(extracted, 'bin', 'pf'))).mode & 0o777, 0o755);
    assert.equal((await stat(join(extracted, 'workflows', 'micro', 'run.sh'))).mode & 0o777, 0o755);
    assert.equal((await stat(join(extracted, 'station', 'skills', 'polyforge', 'hooks', 'claude-session-start.sh'))).mode & 0o777, 0o755);
    assert.equal(await readFile(join(extracted, 'station', 'skills', 'polyforge', 'SKILL.md'), 'utf8'), '---\nname: polyforge\ndescription: fixture\n---\n');
    assert.deepEqual(await readFile(join(extracted, 'bin', 'pf')), pf);
    assert.deepEqual(await readFile(join(extracted, 'station', 'src.ts')), await readFile(join(source, 'src.ts')));
    const servicePackage = await readFile(join(extracted, 'station', 'package.json'));
    assert.deepEqual(servicePackage, await readFile(join(source, 'package.json')));
    assert.equal(JSON.parse(servicePackage).type, 'module');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'await import("./station/adapters/pi.ts"); await import("./station/adapters/claude.ts");'], { cwd: extracted });
    // The extensions import only each other and Node: the extracted copies load on their own.
    assert.deepEqual(await readFile(join(extracted, 'station', 'pi-extensions', 'common.ts')), await readFile(join(source, 'pi-extensions', 'common.ts')));
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', `
      const tools = [];
      const pi = { registerTool: tool => tools.push(tool.name), on() {}, sendMessage() {}, appendEntry() {} };
      (await import("./station/pi-extensions/bg-tasks/index.ts")).default(pi);
      (await import("./station/pi-extensions/subagents/index.ts")).default(pi);
      process.stdout.write(tools.join(","));`], { cwd: extracted, encoding: 'utf8' }), 'bg_run,bg_status,bg_output,bg_stop,Agent');

    const existing = run();
    assert.equal(existing.status, 1);
    assert.match(existing.stderr, /already exists/);
    const another = join(root, 'second');
    const repeated = run({ output: another });
    assert.equal(repeated.status, 0, repeated.stderr);
    for (const file of [archive, 'manifest.json', 'manifest.sig']) {
      assert.deepEqual(await readFile(join(another, 'dev', arch, file)), await readFile(join(release, file)));
    }
  });
}

test('rejects invalid release coordinates, signer and pf artifacts without publishing', async t => {
  const { output, run } = await fixture(t);
  const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const [options, expected, signingKey] of [
    [{ version: '../escape' }, /SemVer/],
    [{ version: 'v0.3.0-dev.01' }, /SemVer/],
    [{ channel: '../escape' }, /channel/],
    [{ arch: 'x86_64' }, /architecture/],
    [{ sha256: 'bad-pin' }, /pinned lowercase SHA-256/],
    [{}, /Ed25519 private key/, wrongKey],
    [{ arch: 'amd64' }, /Linux ELF executable for the requested architecture/],
    [{ sha256: '0'.repeat(64) }, /does not match the pinned digest/],
  ]) {
    const result = run(options, signingKey);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
  assert.deepEqual(await readdir(join(output, 'dev')), []);
});

test('rejects incomplete web builds and workflow symlinks', async t => {
  const { root, workflows, web, run } = await fixture(t);
  await symlink(join(web, 'index.html'), join(workflows, 'micro', 'linked.html'));
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*linked\.html/);

  await mkdir(join(root, 'incomplete', 'assets'), { recursive: true });
  await writeFile(join(root, 'incomplete', 'index.html'), '<div id="root"></div>');
  result = run({ web: join(root, 'incomplete') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /built web index.html and JavaScript assets/);
});

test('rejects a pf artifact without the polyforge skill of its commit', async t => {
  const { skill, output, run } = await fixture(t);
  await rm(join(skill, 'SKILL.md'));
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skills\/polyforge\/SKILL\.md in the pf artifact/);
  await rm(join(skill, '..'), { recursive: true });
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skills\/polyforge\/SKILL\.md in the pf artifact/);
  assert.deepEqual(await readdir(join(output, 'dev')).catch(() => []), []);
});
