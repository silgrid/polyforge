// carries: apps/workstation/bundle/package.mjs, apps/workstation/bundle/station-src.ts
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, request } from 'node:http';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { keyIdFor, verifyEnvelope } from '../channel/envelope.mjs';
import { materialize } from '../boot/test/vectors/make-vectors.mjs';
import { releaseTrees as referenceTrees } from '../boot/test/vectors/tree-digest.mjs';
import { AIHUB_ENTRY, checkEntries, checkPf, COMPONENTS, LAUNCHER_REQUIRED, PF_SHEBANG, scanRelease, scanTree, treeManifest, treeOf } from './package.mjs';

const script = fileURLToPath(new URL('./package.mjs', import.meta.url));
const source = fileURLToPath(new URL('../service/', import.meta.url));
const realLauncher = fileURLToPath(new URL('../launcher/', import.meta.url));
const realMigrate = fileURLToPath(new URL('../migrate-v02/', import.meta.url));
const placeholder = fileURLToPath(new URL('./station-src.ts', import.meta.url));
const repoWorkflows = fileURLToPath(new URL('../../../workflows', import.meta.url));
const vectors = JSON.parse(readFileSync(fileURLToPath(new URL('../boot/test/vectors/vectors.json', import.meta.url)), 'utf8'));
const version = '0.3.0-dev.26';
const published = '2026-12-20T03:00:00Z';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
const keyId = keyIdFor(publicKey, 'test');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
/** A lane's content hash over [path, text] pairs sorted by path (pf-core snapshot.ts contentHash, the archive's sha256). */
const officialHash = files => `sha256:${digest(Buffer.concat(files.flatMap(([path, text]) => {
  const bytes = Buffer.from(text);
  return [Buffer.from(`${Buffer.byteLength(path)}:${path}\0${bytes.length}:`), bytes];
})))}`;
const roots = Object.fromEntries(COMPONENTS);

// The dev.22–25 runtime's ZIP validator, verbatim from runtime.mjs:149-184 (dev.25): stage 1 extracts every component
// ZIP by the same rules (launcher/release.mjs extractZip), so each component must pass it.
const oldExtractZip = String.raw`
import os, shutil, stat, sys, zipfile
archive, root, limit = sys.argv[1:]
with zipfile.ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if len(entries) > 20000 or sum(item.file_size for item in entries) > int(limit):
        raise ValueError('archive limits')
    seen = set()
    for item in entries:
        name = item.orig_filename
        directory = item.is_dir()
        parts = name.removesuffix('/').split('/')
        mode = item.external_attr >> 16
        if (len(name.encode()) > 512 or len(parts) > 32 or any(p in ('', '.', '..') for p in parts)
                or any(ord(c) < 32 or ord(c) == 127 or c in '\\:' for c in name)
                or parts[0] not in ('bin', 'station', 'web', 'workflows')
                or len(parts) == 1 and not directory
                or parts[0] == 'bin' and len(parts) > 1 and (parts != ['bin', 'pf'] or directory)
                or stat.S_IFMT(mode) not in (0, stat.S_IFDIR if directory else stat.S_IFREG)
                or item.flag_bits & 1 or item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)
                or directory and item.file_size != 0 or tuple(parts) in seen):
            raise ValueError('invalid member')
        seen.add(tuple(parts))
        dest = os.path.join(root, *parts)
        if directory:
            os.makedirs(dest, mode=0o700, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(dest), mode=0o700, exist_ok=True)
        with bundle.open(item) as src:
            if not directory:
                with open(dest, 'xb') as out:
                    shutil.copyfileobj(src, out)
                    if out.tell() != item.file_size:
                        raise ValueError('invalid member size')
                os.chmod(dest, 0o700 if name == 'bin/pf' or mode & 0o111 else 0o600)
`;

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

/** {relative path: [mode & 0o777, sha256]} of every file below DIR. */
async function listing(dir) {
  const out = {};
  async function walk(path) {
    for (const item of await readdir(path, { withFileTypes: true })) {
      const child = join(path, item.name);
      if (item.isDirectory()) await walk(child);
      else out[relative(dir, child)] = [(await stat(child)).mode & 0o777, digest(await readFile(child))];
    }
  }
  await walk(dir);
  return out;
}

const zipNames = path => execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' }).trim().split('\n');

async function fixture(t, arch = 'arm64') {
  const root = await mkdtemp(join(tmpdir(), 'polyforge-bundle-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = join(root, 'pf-artifact');
  const workflows = join(artifact, 'workflows');
  const skill = join(artifact, 'skills', 'polyforge');
  const formatSkill = join(artifact, 'skills', 'output-format');
  const web = join(root, 'web');
  const launcher = join(root, 'launcher');
  const output = join(root, 'release');
  await mkdir(join(workflows, 'micro'), { recursive: true });
  await mkdir(join(skill, 'hooks'), { recursive: true });
  await mkdir(formatSkill, { recursive: true });
  await mkdir(join(web, 'assets'), { recursive: true });
  await mkdir(join(launcher, 'test'), { recursive: true });
  await mkdir(join(launcher, 'lib'), { recursive: true });

  // bin/pf is the TS pf (CONTRACT 附录 D1): one shebang JavaScript file the packager checks and asks its version.
  const pf = Buffer.from(`${PF_SHEBANG}\nprocess.stdout.write(JSON.stringify({ version: 'v0.3.0-dev.26', commit: 'fixture' }) + '\\n');\n`);
  await writeFile(join(artifact, 'pf'), pf, { mode: 0o600 });
  // The AIHub (附录 D2): the packager inspects the ELF header and hashes the full fixture without executing it.
  const aihub = elf(arch);
  await writeFile(join(artifact, 'aihub'), aihub, { mode: 0o600 });
  await writeFile(join(workflows, 'micro', 'workflow.yaml'), 'name: micro\n');
  await writeFile(join(workflows, 'micro', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await mkdir(join(workflows, '_shared', 'scripts'), { recursive: true });
  await writeFile(join(workflows, '_shared', 'scripts', 'step.py'), 'print()\n', { mode: 0o755 });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: polyforge\ndescription: fixture\n---\n');
  await writeFile(join(skill, 'hooks', 'claude-session-start.sh'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(formatSkill, 'SKILL.md'), '---\nname: output-format\ndescription: fixture\n---\n');
  await writeFile(join(web, 'index.html'), '<script type="module" src="/app/assets/index-test.js"></script>\n');
  await writeFile(join(web, 'assets', 'index-test.js'), 'console.log("fixture");\n');
  await writeFile(join(artifact, 'unrelated.txt'), 'not a bundle input\n');
  await writeFile(join(web, 'unrelated.txt'), 'not a bundle input\n');
  // A stage 1 shaped like lane MS1's: three entry points, a shared module, a nested one, docs and tests.
  await writeFile(join(launcher, 'supervise.mjs'), "import { release } from './release.mjs';\nimport { readFile } from 'node:fs/promises';\nexport { release, readFile };\n");
  await writeFile(join(launcher, 'cli.mjs'), "export * from './release.mjs';\nconst lazy = () => import('./lib/hub.mjs');\nexport { lazy };\n");
  await writeFile(join(launcher, 'settle.mjs'), "import './release.mjs';\n");
  await writeFile(join(launcher, 'release.mjs'), "import { join } from 'path';\nexport const release = join('a', 'b');\n");
  await writeFile(join(launcher, 'lib', 'hub.mjs'), "import { release } from '../release.mjs';\nexport default release;\n");
  await writeFile(join(launcher, 'README.md'), '# stage 1\n');
  await writeFile(join(launcher, 'release.test.mjs'), "import './test/helper.mjs';\n");
  await writeFile(join(launcher, 'test', 'helper.mjs'), 'export {};\n');

  function run(overrides = {}, signingKey = key, extra = []) {
    const options = {
      version, channel: 'dev', arch, 'pf-artifact': artifact, 'aihub-sha256': digest(aihub), web, out: output, published,
      'requires-base': '1', 'key-name': 'test', launcher, ...overrides,
    };
    const args = Object.entries(options).filter(([, value]) => value !== null).flatMap(([name, value]) => [`--${name}`, value]);
    return spawnSync(process.execPath, [script, ...args, ...extra], { input: signingKey, encoding: 'utf8' });
  }
  return { root, artifact, workflows, skill, formatSkill, web, launcher, output, pf, aihub, run };
}

/** A 64-bit Linux ELF header for ARCH (the packager reads 64 bytes), and a payload. */
function elf(arch) {
  const bytes = Buffer.alloc(72);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  bytes.writeUInt16LE(2, 16);
  bytes.writeUInt16LE(arch === 'arm64' ? 183 : 62, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.write('fixture', 64);
  return bytes;
}

/** A TCP port free on 127.0.0.1 now. */
async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

const pfStatus = socketPath => new Promise(resolve => request({ socketPath, path: '/status', headers: { host: 'daemon' } }, res => {
  let raw = '';
  res.on('data', chunk => { raw += chunk; }).once('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(raw) : null); } catch { resolve(null); } });
}).once('error', () => resolve(null)).end());

const webAuth = (port, host) => new Promise(resolve => request({ host: '127.0.0.1', port, path: '/api/web-auth', headers: { host } }, res => {
  res.resume();
  res.once('end', () => resolve(res.statusCode));
}).once('error', () => resolve(0)).end());

// ------------------------------------------------------------------------------------------------ pf-tree-v1 vectors
for (const vector of vectors.tree) {
  test(`tree vector ${vector.name}: entry list and directory scan match the reference`, () => {
    const files = vector.entries.filter(entry => entry.type === 'file').map(entry => {
      const content = entry.b64 !== undefined ? Buffer.from(entry.b64, 'base64') : Buffer.from(entry.text, 'utf8');
      return { path: entry.path, sha256: digest(content), size: content.length, exec: (Number.parseInt(entry.mode, 8) & 0o111) !== 0 };
    });
    assert.equal(treeManifest(files).toString('utf8'), vector.manifest);
    assert.equal(treeOf(files), vector.tree);
    const base = mkdtempSync(join(tmpdir(), 'pf-package-vector-'));
    try {
      materialize(base, vector.entries);
      const scanned = scanTree(base, vector.root);
      assert.equal(treeManifest(scanned).toString('utf8'), vector.manifest);
      assert.equal(treeOf(scanned), vector.tree);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
}

for (const vector of vectors.treeErrors) {
  test(`tree error vector ${vector.name}: ${vector.error}`, () => {
    const base = mkdtempSync(join(tmpdir(), 'pf-package-vector-'));
    try {
      materialize(base, vector.entries);
      assert.throws(() => scanTree(base, vector.root), error => error.code === vector.error);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
}

test('release vector: scanRelease gives the reference trees and the envelope verifies', () => {
  const base = mkdtempSync(join(tmpdir(), 'pf-package-vector-'));
  try {
    materialize(base, vectors.release.entries);
    assert.deepEqual(scanRelease(base), vectors.release.trees);
    const { envelope } = JSON.parse(vectors.release.releaseJson);
    const { payload } = verifyEnvelope(Buffer.from(JSON.stringify(envelope)), vectors.release.publicKeyPem, { keyId: vectors.release.keyId, kind: 'bundle' });
    assert.deepEqual(Object.fromEntries(payload.components.map(c => [c.name, c.tree])), vectors.release.trees);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

for (const vector of vectors.releaseErrors) {
  test(`release error vector ${vector.name}: ${vector.error}`, () => {
    const base = mkdtempSync(join(tmpdir(), 'pf-package-vector-'));
    try {
      materialize(base, vector.entries);
      assert.throws(() => scanRelease(base), error => error.code === vector.error);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
}

// ------------------------------------------------------------------------------------------------ packaging
for (const arch of ['arm64', 'amd64']) {
  test(`packages the ${arch} components and signed schema-2 envelope, no old-format ZIP`, async t => {
    const { root, pf, aihub, launcher, formatSkill, run } = await fixture(t, arch);
    const built = run();
    assert.equal(built.status, 0, built.stderr);
    const out = join(root, 'release', arch);
    assert.equal(built.stdout.trim(), out);
    // No release.json: the seedless image carries no seed (boot/CONTRACT.md 附录 B2); stage 0 writes .release.json itself.
    // No legacy/ either: /bundle/dev2 stays frozen at dev.28, the old single-ZIP format is no longer made.
    assert.deepEqual((await readdir(out)).sort(), ['components', `manifest-${version}.json`, `payload-${version}.json`]);
    assert.deepEqual((await readdir(join(out, 'components'))).sort(), ['pf.zip', 'station.zip', 'web.zip', 'workflows.zip']);

    // Envelope: verifies with envelope.mjs; payload = the signed bytes on disk; I3 fields in their fixed order.
    const envelopeBytes = await readFile(join(out, `manifest-${version}.json`));
    const verified = verifyEnvelope(envelopeBytes, publicKey.export({ type: 'spki', format: 'pem' }), { keyId, kind: 'bundle', channel: 'dev', version });
    assert.deepEqual(verified.payloadBytes, await readFile(join(out, `payload-${version}.json`)));
    const { payload } = verified;
    assert.deepEqual(Object.keys(payload), ['schema', 'kind', 'channel', 'version', 'platform', 'published', 'requires', 'stage0', 'security', 'components']);
    assert.deepEqual([payload.stage0, payload.security], [2, false], 'IMGUPD fields, defaults');
    assert.equal(payload.schema, 2);
    assert.equal(payload.platform, `linux/${arch}`);
    assert.equal(payload.published, published);
    assert.deepEqual(payload.requires, { base: 1 });
    assert.deepEqual(payload.components.map(c => c.name), ['pf', 'station', 'web', 'workflows']);
    const tamperedPayload = JSON.parse(envelopeBytes);
    tamperedPayload.payload = Buffer.from(JSON.stringify({ ...payload, requires: { base: 0 } })).toString('base64');
    assert.throws(() => verifyEnvelope(Buffer.from(JSON.stringify(tamperedPayload)), publicKey), /does not verify/);
    // .release.json (CONTRACT.md §I2.2) as stage 0 and stage 1 write it: the envelope object unchanged.
    const releaseJson = `${JSON.stringify({ schema: 1, envelope: JSON.parse(envelopeBytes) })}\n`;

    // Components: sha256/size of each ZIP, members only under its own root, expanded = member bytes.
    const extracted = join(root, 'extracted');
    for (const component of payload.components) {
      assert.deepEqual(Object.keys(component), ['name', 'sha256', 'size', 'expanded', 'tree']);
      const zipPath = join(out, 'components', `${component.name}.zip`);
      const zip = await readFile(zipPath);
      assert.equal(component.sha256, digest(zip));
      assert.equal(component.size, zip.length);
      const names = zipNames(zipPath);
      assert.deepEqual(names, [...names].sort());
      assert.ok(names.every(name => name.startsWith(`${roots[component.name]}/`)), component.name);
      const sizes = execFileSync('python3', ['-I', '-c', 'import sys, zipfile; print(sum(i.file_size for i in zipfile.ZipFile(sys.argv[1]).infolist()))', zipPath], { encoding: 'utf8' });
      assert.equal(component.expanded, Number(sizes));
      execFileSync('unzip', ['-tq', zipPath]);
      execFileSync('python3', ['-I', '-c', oldExtractZip, zipPath, extracted, String(512 * 1024 * 1024)]);
    }
    assert.deepEqual(zipNames(join(out, 'components', 'pf.zip')), ['bin/pf']);

    // Tree digest = recomputation after extraction: our scan, the CONTRACT reference, and with .release.json beside.
    const trees = Object.fromEntries(payload.components.map(c => [c.name, c.tree]));
    assert.deepEqual(scanRelease(extracted), trees);
    assert.deepEqual(referenceTrees(extracted), trees);
    await writeFile(join(extracted, '.release.json'), releaseJson);
    assert.deepEqual(referenceTrees(extracted), trees);
    const roundTrip = verifyEnvelope(Buffer.from(JSON.stringify(JSON.parse(await readFile(join(extracted, '.release.json'), 'utf8')).envelope)), publicKey, { keyId });
    assert.deepEqual(roundTrip.payloadBytes, verified.payloadBytes);

    // Contents: stage 1, the skills and the Pi extensions are in the station component (and only in the Bundle).
    const stationNames = zipNames(join(out, 'components', 'station.zip'));
    for (const expected of [
      'station/station.mjs', 'station/hub-key.mjs', AIHUB_ENTRY, 'station/src.ts', 'station/package.json', 'station/adapters/claude-workspace-mcp.mjs',
      'station/adapters/oci-fixup.mjs', 'station/adapters/pi-restricted-extension.mjs', 'station/adapters/workspace-worker.py',
      'station/skills/polyforge/SKILL.md', 'station/skills/polyforge/hooks/claude-session-start.sh', 'station/skills/output-format/SKILL.md',
      'station/pi-extensions/SOURCE.md', 'station/pi-extensions/PROTOCOL.md', 'station/pi-extensions/common.ts',
      'station/pi-extensions/bg-tasks/index.ts', 'station/pi-extensions/bg-tasks/supervisor.ts',
      'station/pi-extensions/subagents/index.ts', 'station/pi-extensions/subagents/guard.ts',
    ]) assert.ok(stationNames.includes(expected), expected);
    assert.deepEqual(stationNames.filter(name => name.startsWith('station/launcher/')), [
      'station/launcher/README.md', 'station/launcher/cli.mjs', 'station/launcher/lib/hub.mjs', 'station/launcher/release.mjs',
      'station/launcher/settle.mjs', 'station/launcher/supervise.mjs',
    ]);
    assert.deepEqual(stationNames.filter(name => name.startsWith('station/pi-extensions/')), (await piExtensionSources()).sort());
    assert.ok(stationNames.every(name => !/^station\/pi-extensions\/.*(?:\/test\/|\.test\.ts$|\.mjs$)/.test(name)));
    assert.ok(stationNames.every(name => !/\.test\.(?:ts|mjs)$|\.d\.mts$|(?:^|\/)(?:fixtures|test)\/|unrelated\.txt$/.test(name)));
    // The service's TypeScript is inside station.mjs (build-station.mjs): only the Pi extensions and the placeholder are .ts.
    assert.deepEqual(stationNames.filter(name => name.endsWith('.ts') && !name.startsWith('station/pi-extensions/')), ['station/src.ts']);
    assert.deepEqual(stationNames.filter(name => name.startsWith('station/adapters/')),
      ['station/adapters/claude-workspace-mcp.mjs', 'station/adapters/oci-fixup.mjs', 'station/adapters/pi-restricted-extension.mjs',
        'station/adapters/workspace-worker.py']);
    // The factory lanes ride in the Bundle beside the shared tree and their official set (a host installs them at its start).
    assert.deepEqual(zipNames(join(out, 'components', 'workflows.zip')), ['workflows/_official.json', 'workflows/_shared/scripts/step.py',
      'workflows/micro/run.sh', 'workflows/micro/workflow.yaml']);
    // The official set names the shipped lanes by the content hash of their directory.
    const official = JSON.parse(await readFile(join(extracted, 'workflows', '_official.json'), 'utf8'));
    const microHash = officialHash([['run.sh', '#!/bin/sh\n'], ['workflow.yaml', 'name: micro\n']]);
    assert.deepEqual(official, { version: 1, release: version, lanes: [{ name: 'micro', kind: 'lane', hash: microHash, contract: 0 }],
      history: [{ name: 'micro', hash: microHash, release: version }] });
    assert.deepEqual(zipNames(join(out, 'components', 'web.zip')), ['web/assets/index-test.js', 'web/index.html']);
    assert.equal((await stat(join(extracted, 'bin', 'pf'))).mode & 0o111, 0o100);
    assert.equal((await stat(join(extracted, AIHUB_ENTRY))).mode & 0o111, 0o100);
    assert.deepEqual(await readFile(join(extracted, AIHUB_ENTRY)), aihub);
    assert.equal((await stat(join(extracted, 'workflows', '_shared', 'scripts', 'step.py'))).mode & 0o100, 0o100);
    assert.equal((await stat(join(extracted, 'workflows', 'micro', 'run.sh'))).mode & 0o100, 0o100);
    assert.equal((await stat(join(extracted, 'station', 'skills', 'polyforge', 'hooks', 'claude-session-start.sh'))).mode & 0o100, 0o100);
    assert.equal((await stat(join(extracted, 'station', 'launcher', 'cli.mjs'))).mode & 0o111, 0);
    assert.deepEqual(await readFile(join(extracted, 'bin', 'pf')), pf);
    // The output-format skill is the pf artifact's (the commit that built pf), beside the routing skill.
    assert.deepEqual(stationNames.filter(name => name.startsWith('station/skills/output-format/')), ['station/skills/output-format/SKILL.md']);
    assert.deepEqual(await readFile(join(extracted, 'station', 'skills', 'output-format', 'SKILL.md')), await readFile(join(formatSkill, 'SKILL.md')));
    assert.deepEqual(await readFile(join(extracted, 'station', 'src.ts')), await readFile(placeholder));
    assert.deepEqual(await readFile(join(extracted, 'station', 'launcher', 'supervise.mjs')), await readFile(join(launcher, 'supervise.mjs')));
    const servicePackage = await readFile(join(extracted, 'station', 'package.json'));
    assert.deepEqual(servicePackage, await readFile(join(source, 'package.json')));
    assert.equal(JSON.parse(servicePackage).type, 'module');
    execFileSync(process.execPath, ['--input-type=module', '-e',
      'const { bindHubKey } = await import("./station/hub-key.mjs"); if (typeof bindHubKey !== "function") process.exit(3);'
      + ' await import("./station/launcher/cli.mjs").then(m => m.lazy()); await import("./station/launcher/settle.mjs");'], { cwd: extracted });
    // The station starts from the Bundle alone (no node_modules, no service sources) and serves; the launcher's argv.
    const port = await freePort();
    const home = join(root, 'station-home');
    for (const dir of ['ws', 'web', 'config']) await mkdir(join(home, dir), { recursive: true });
    await writeFile(join(home, 'web', 'index.html'), '<p>fixture</p>\n');
    const station = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(extracted, 'station', 'station.mjs'),
      // The repository's own lanes: the fixture's micro lane is no lane under workflow contract 1, and an engine refuses it.
      '--config', join(home, 'config', 'cli.toml'), '--data-dir', join(home, 'data'), '--workflows-dir', repoWorkflows], {
      cwd: join(extracted, 'station'), stdio: ['ignore', 'ignore', 'pipe'],
      env: { PATH: process.env.PATH, HOME: home, PF_STATION_PASSWORD: 'fixture', PF_STATION_ORIGIN: `http://127.0.0.1:${port}`,
        PF_STATION_HOST: '127.0.0.1', PF_STATION_PORT: String(port), PF_STATION_STATE: join(home, 'state'), PF_STATION_WORKSPACE: join(home, 'ws'),
        PF_STATION_WEB: join(home, 'web'), PF_STATION_PF: join(extracted, 'bin', 'pf'), XDG_CONFIG_HOME: join(home, 'xdg'),
        POLYFORGE_DATA_DIR: join(home, 'data'), PF_DAEMON_SOCKET: join(home, 'data', 'daemon.sock') } });
    let stderr = '';
    station.stderr.on('data', chunk => { stderr += chunk; });
    const exited = new Promise(resolve => station.once('exit', resolve));
    t.after(() => station.kill('SIGKILL'));
    let status = 0;
    for (let i = 0; i < 100 && status !== 200 && station.exitCode === null; i++) {
      status = await webAuth(port, `127.0.0.1:${port}`);
      if (status !== 200) await delay(100);
    }
    assert.equal(status, 200, stderr);
    // The stamp (附录 D1): a station with its engine in it (src.ts imports @polyforge/pf-station/engine, F1) answers on its
    // pf socket with bin/pf's own version, the one launcher statusReady compares.
    if (readFileSync(join(source, 'src.ts'), 'utf8').includes('@polyforge/pf-station/engine')) {
      let answer = null;
      for (let i = 0; i < 100 && !answer; i++) {
        answer = await pfStatus(join(home, 'data', 'daemon.sock'));
        if (!answer) await delay(100);
      }
      assert.equal(answer?.version, 'v0.3.0-dev.26', stderr);
    } else t.diagnostic('this station has no engine yet (before F1): its pf socket is not checked');
    station.kill('SIGTERM');
    await exited;
    assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', `
      const tools = [];
      const pi = { registerTool: tool => tools.push(tool.name), on() {}, sendMessage() {}, appendEntry() {} };
      (await import("./station/pi-extensions/bg-tasks/index.ts")).default(pi);
      (await import("./station/pi-extensions/subagents/index.ts")).default(pi);
      process.stdout.write(tools.join(","));`], { cwd: extracted, encoding: 'utf8' }), 'bg_run,bg_status,bg_output,bg_stop,Agent,steer_subagent,get_subagent_result');

    // What a dev.28 stage 1 (launcher/release.mjs verifyLayout) needs before it installs a download, the placeholder too.
    for (const member of ['bin/pf', 'station/src.ts', 'web/index.html']) assert.ok((await stat(join(extracted, member))).size > 0, member);
    assert.ok((await stat(join(extracted, 'workflows'))).isDirectory());

    // Existing output is never overwritten.
    const existing = run();
    assert.equal(existing.status, 1);
    assert.match(existing.stderr, /already exists/);
  });
}

test('the same inputs, published time and key give the same bytes; another time changes only the signed files', async t => {
  const { root, run } = await fixture(t);
  const first = run({ out: join(root, 'one') });
  assert.equal(first.status, 0, first.stderr);
  const second = run({ out: join(root, 'two') });
  assert.equal(second.status, 0, second.stderr);
  const one = await listing(join(root, 'one', 'arm64'));
  assert.ok(Object.keys(one).length === 6, Object.keys(one).join(' '));
  assert.deepEqual(await listing(join(root, 'two', 'arm64')), one);
  for (const [path, [mode]] of Object.entries(one)) assert.equal(mode, 0o644, path);
  const later = run({ out: join(root, 'three'), published: '2026-12-21T03:00:00Z' });
  assert.equal(later.status, 0, later.stderr);
  const three = await listing(join(root, 'three', 'arm64'));
  const changed = Object.keys(one).filter(path => one[path][1] !== three[path][1]).sort();
  assert.deepEqual(changed, [`manifest-${version}.json`, `payload-${version}.json`]);
});

test('--official-history carries the previous release\'s official hashes; the pf artifact cannot bring its own set', async t => {
  const { root, workflows, run } = await fixture(t);
  const previous = join(root, 'previous.json');
  const old = `sha256:${'a'.repeat(64)}`;
  await writeFile(previous, JSON.stringify({ version: 1, release: '0.3.0-rc.2', lanes: [{ name: 'micro', kind: 'lane', hash: old, contract: 1 }], history: [] }));
  const built = run({ 'official-history': previous });
  assert.equal(built.status, 0, built.stderr);
  const names = zipNames(join(root, 'release', 'arm64', 'components', 'workflows.zip'));
  assert.ok(names.includes('workflows/_official.json'));
  const set = JSON.parse(execFileSync('unzip', ['-p', join(root, 'release', 'arm64', 'components', 'workflows.zip'), 'workflows/_official.json'], { encoding: 'utf8' }));
  assert.deepEqual(set.history.map(h => [h.hash === old ? 'old' : 'now', h.release]), [['old', '0.3.0-rc.2'], ['now', version]]);
  await writeFile(previous, '{"version":1}');
  const bad = run({ out: join(root, 'bad') , 'official-history': previous });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not an official lane set/);
  await writeFile(join(workflows, '_official.json'), '{}');
  const own = run({ out: join(root, 'own') });
  assert.equal(own.status, 1);
  assert.match(own.stderr, /written by the packer/);
});

test('--stage0 and --security go into the payload (IMGUPD envelope fields); bad values are refused', async t => {
  const { root, run } = await fixture(t);
  const built = run({ out: join(root, 'flags'), stage0: '3', security: 'true' });
  assert.equal(built.status, 0, built.stderr);
  const payload = JSON.parse(await readFile(join(root, 'flags', 'arm64', `payload-${version}.json`), 'utf8'));
  assert.deepEqual([payload.stage0, payload.security], [3, true]);
  for (const [options, expected] of [[{ stage0: '0' }, /--stage0/], [{ stage0: 'x' }, /--stage0/], [{ security: 'yes' }, /--security/]]) {
    const r = run({ out: join(root, `bad-${Object.values(options)[0]}`), ...options });
    assert.equal(r.status, 1);
    assert.match(r.stderr, expected);
  }
});

test('optional https origins go into the payload; http, paths and duplicates are refused', async t => {
  const { root, output, run } = await fixture(t);
  const withOrigins = run({}, key, ['--origin', 'https://dl.polyforge.silgrid.ai', '--origin', 'https://mirror.example:8443']);
  assert.equal(withOrigins.status, 0, withOrigins.stderr);
  const payload = JSON.parse(await readFile(join(output, 'arm64', `payload-${version}.json`)));
  assert.deepEqual(payload.origins, ['https://dl.polyforge.silgrid.ai', 'https://mirror.example:8443']);
  assert.equal(Object.keys(payload).at(-1), 'origins');
  for (const bad of [['http://dl.polyforge.silgrid.ai'], ['https://dl.polyforge.silgrid.ai/'], ['https://dl.polyforge.silgrid.ai/channels'],
    ['https://a.example', 'https://a.example'], Array.from({ length: 9 }, (_, i) => `https://m${i}.example`)]) {
    const result = run({ out: join(root, 'bad') }, key, bad.flatMap(origin => ['--origin', origin]));
    assert.equal(result.status, 1, bad.join(' '));
    assert.match(result.stderr, /origin/);
  }
  assert.equal(existsSync(join(root, 'bad', 'arm64')), false);
});

test('rejects a missing or incomplete stage 1 launcher and launcher modules the Bundle would not contain', async t => {
  const { root, launcher, run } = await fixture(t);
  let result = run({ launcher: join(root, 'no-launcher') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing the stage 1 launcher directory/);
  for (const name of LAUNCHER_REQUIRED) {
    const moved = join(root, `${name}.away`);
    await writeFile(moved, await readFile(join(launcher, name)));
    await rm(join(launcher, name));
    result = run();
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, new RegExp(`Missing stage 1 launcher file: launcher/${name.replace('.', '\\.')}`));
    await writeFile(join(launcher, name), await readFile(moved));
  }
  for (const [file, content, expected] of [
    ['data.json', '{}\n', /Unexpected launcher input: .*data\.json/],
    ['outside.mjs', "import { verifyEnvelope } from '../../channel/envelope.mjs';\n", /imports \.\.\/\.\.\/channel\/envelope\.mjs/],
    ['missing.mjs', "export * from './gone.mjs';\n", /imports \.\/gone\.mjs/],
    ['tested.mjs', "import './test/helper.mjs';\n", /imports \.\/test\/helper\.mjs/],
    ['npm.mjs', "import zip from 'adm-zip';\n", /imports adm-zip: only node: modules/],
  ]) {
    await writeFile(join(launcher, file), content);
    result = run();
    assert.equal(result.status, 1, file);
    assert.match(result.stderr, expected);
    await rm(join(launcher, file));
  }
  await symlink(join(launcher, 'cli.mjs'), join(launcher, 'linked.mjs'));
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*linked\.mjs/);
  await rm(join(launcher, 'linked.mjs'));
  assert.equal(existsSync(join(root, 'release', 'arm64')), false);
  assert.equal(run().status, 0);
});

/** Every file below the repository's migrate-v02/ outside test/ and e2e/, as {source path: Bundle name}. */
async function migrateSources(dir = realMigrate, rel = '') {
  const found = {};
  for (const item of await readdir(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${item.name}` : item.name;
    if (item.isDirectory()) {
      if (item.name !== 'test' && item.name !== 'e2e') Object.assign(found, await migrateSources(dir, path));
    } else {
      found[join(dir, path)] = path.startsWith('skills/import-v02/') ? `station/skills/import-v02/${path.slice('skills/import-v02/'.length)}` : `station/migrate-v02/${path}`;
    }
  }
  return found;
}

test('ships the v0.2 migration tools: station/migrate-v02 and the import skill at station/skills/import-v02, without tests', async t => {
  const { root, output, run } = await fixture(t);
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  const zip = join(output, 'arm64', 'components', 'station.zip');
  const names = zipNames(zip);
  const sources = await migrateSources();
  const shipped = names.filter(name => name.startsWith('station/migrate-v02/') || name.startsWith('station/skills/import-v02/'));
  assert.deepEqual(shipped, Object.values(sources).sort());
  for (const name of ['station/migrate-v02/export-v02.mjs', 'station/migrate-v02/import-v02.mjs', 'station/migrate-v02/manifest.schema.json',
    'station/migrate-v02/export-guide.json', 'station/migrate-v02/skills/export-v02/SKILL.md', 'station/skills/import-v02/SKILL.md', 'station/pi-extensions/workflow-author/index.ts']) {
    assert.ok(names.includes(name), name);
  }
  assert.ok(names.every(name => !/^station\/(?:migrate-v02|skills\/import-v02)\/(?:.*\/)?(?:test|e2e)\//.test(name)));
  const extracted = join(root, 'migrate-extracted');
  execFileSync('unzip', ['-q', zip, '-d', extracted]);
  for (const [path, name] of Object.entries(sources)) {
    assert.deepEqual(await readFile(join(extracted, name)), await readFile(path), name);
    assert.equal((await stat(join(extracted, name))).mode & 0o777, 0o644, name);
  }
  // The places the skills and the station look the scripts up (SKILL.md 脚本位置; station.ts kit = skills/polyforge/../../migrate-v02).
  assert.ok(existsSync(join(extracted, 'station', 'skills', 'import-v02', '..', '..', 'migrate-v02', 'import-v02.mjs')));
  assert.ok(existsSync(join(extracted, 'station', 'migrate-v02', 'skills', 'export-v02', '..', '..', 'export-v02.mjs')));
  // Both scripts load from the Bundle (node: modules only) and answer their usage line.
  const usage = spawnSync(process.execPath, [join(extracted, 'station', 'migrate-v02', 'import-v02.mjs')], { encoding: 'utf8' });
  assert.equal(JSON.parse(usage.stdout).code, 'usage', usage.stderr);
  const exportUsage = spawnSync(process.execPath, [join(extracted, 'station', 'migrate-v02', 'export-v02.mjs')], { encoding: 'utf8' });
  assert.equal(JSON.parse(exportUsage.stdout).error.code, 'usage', exportUsage.stderr);
});

test('rejects migration inputs the Bundle could not carry; test/ and e2e/ stay out', async t => {
  const { root, output, run } = await fixture(t);
  const migrate = join(root, 'migrate');
  for (const [path, name] of Object.entries(await migrateSources())) {
    const dest = join(migrate, name.replace(/^station\/(?:migrate-v02\/|skills\/import-v02\/)/, name.startsWith('station/skills/') ? 'skills/import-v02/' : ''));
    await mkdir(join(dest, '..'), { recursive: true });
    await writeFile(dest, await readFile(path));
  }
  await mkdir(join(migrate, 'test', 'fixtures'), { recursive: true });
  await writeFile(join(migrate, 'test', 'fixtures', 'v024-ddl.sql'), 'create table x(y);\n');
  await mkdir(join(migrate, 'e2e'), { recursive: true });
  await writeFile(join(migrate, 'e2e', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  let result = run({ migrate: join(root, 'no-migrate') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing the v0\.2 migration directory/);
  for (const name of ['export-v02.mjs', 'import-v02.mjs', 'manifest.schema.json', 'export-guide.json', 'skills/export-v02/SKILL.md', 'skills/import-v02/SKILL.md']) {
    const moved = join(root, 'moved');
    await writeFile(moved, await readFile(join(migrate, name)));
    await rm(join(migrate, name));
    result = run({ migrate });
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, new RegExp(`Missing migration file: migrate-v02/${name.replaceAll('.', '\\.')}`));
    await writeFile(join(migrate, name), await readFile(moved));
  }
  for (const [file, content, expected] of [
    ['run.sh', '#!/bin/sh\n', /Unexpected migration input: .*run\.sh/],
    ['npm.mjs', "import tar from 'tar';\n", /imports tar: only node: modules/],
    ['outside.mjs', "import { verifyEnvelope } from '../channel/envelope.mjs';\n", /imports \.\.\/channel\/envelope\.mjs/],
    ['tested.mjs', "import './test/import-helpers.mjs';\n", /imports \.\/test\/import-helpers\.mjs/],
  ]) {
    await writeFile(join(migrate, file), content);
    result = run({ migrate });
    assert.equal(result.status, 1, file);
    assert.match(result.stderr, expected);
    await rm(join(migrate, file));
  }
  await symlink(join(migrate, 'export-v02.mjs'), join(migrate, 'linked.mjs'));
  result = run({ migrate });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*linked\.mjs/);
  await rm(join(migrate, 'linked.mjs'));
  assert.equal(existsSync(join(output, 'arm64')), false);
  result = run({ migrate });
  assert.equal(result.status, 0, result.stderr);
  const names = zipNames(join(output, 'arm64', 'components', 'station.zip'));
  assert.ok(names.every(name => !/(?:\/test\/|\/e2e\/|\.sql$|run\.sh$)/.test(name)));
});

test('checkEntries refuses extra roots, extra bin files, duplicates and a missing component or stage 1', () => {
  const good = [
    ['/x', 'bin/pf'], ['/x', 'station/station.mjs'], ['/x', 'station/hub-key.mjs'], ['/x', 'station/src.ts'], ['/x', AIHUB_ENTRY],
    ...LAUNCHER_REQUIRED.map(name => ['/x', `station/launcher/${name}`]), ['/x', 'web/index.html'], ['/x', 'workflows/micro/workflow.yaml'],
  ];
  assert.doesNotThrow(() => checkEntries(good));
  for (const [entries, expected] of [
    [[...good, ['/x', 'extra/file']], /outside bin\/, station\/, web\/, workflows\/: extra\/file/],
    [[...good, ['/x', 'skills/polyforge/SKILL.md']], /outside .*skills\/polyforge/],
    [[...good, ['/x', 'README.md']], /outside .*README\.md/],
    [[...good, ['/x', 'bin/tailscaled']], /bin\/ may hold only pf/],
    [[...good, ['/x', 'web/index.html']], /Duplicate bundle entry: web\/index\.html/],
    [good.filter(([, name]) => !name.startsWith('workflows/')), /Empty component root: workflows\//],
    [good.filter(([, name]) => name !== 'station/launcher/settle.mjs'), /Missing bundle entry: station\/launcher\/settle\.mjs/],
    [good.filter(([, name]) => name !== 'station/station.mjs'), /Missing bundle entry: station\/station\.mjs/],
    [good.filter(([, name]) => name !== AIHUB_ENTRY), /Missing bundle entry: station\/aihub\/aihub/],
    [good.filter(([, name]) => name !== 'station/src.ts'), /Missing bundle entry: station\/src\.ts/],
    [[...good, ['/x', 'bin/aihub']], /bin\/ may hold only pf/],
    [[...good, ['/x', `station/${'a/'.repeat(31)}b`]], /too long/],
  ]) assert.throws(() => checkEntries(entries), expected);
});

test('rejects invalid coordinates, options, signer and pf artifacts without writing output', async t => {
  const { output, run } = await fixture(t);
  const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const [options, expected, signingKey, status = 1] of [
    [{ version: '../escape' }, /SemVer/],
    [{ version: 'v0.3.0-dev.26' }, /SemVer/],
    [{ version: '0.3.0-dev.26+build' }, /SemVer/],
    [{ version: '0.3.0-dev.01' }, /SemVer/],
    [{ channel: '../escape' }, /channel/],
    [{ arch: 'x86_64' }, /architecture/],
    [{ 'aihub-sha256': 'bad-pin' }, /pinned lowercase SHA-256 for aihub/],
    [{ 'requires-base': '0' }, /requires-base/],
    [{ 'requires-base': '1.5' }, /requires-base/],
    [{ published: '2026-12-20 03:00:00' }, /published must be a UTC time/],
    [{ 'key-name': 'Dev' }, /Invalid key name/],
    [{ 'expect-key-id': 'test-0000000000000000' }, /signing key is test-[0-9a-f]{16}, expected test-0000000000000000/],
    [{}, /Ed25519 private key/, wrongKey],
    [{ arch: 'amd64' }, /aihub must be a 64-bit Linux ELF executable for the requested architecture/],
    [{ 'aihub-sha256': '0'.repeat(64) }, /aihub SHA-256 does not match the pinned digest/],
    [{ 'pf-sha256': '0'.repeat(64) }, /Usage: node package\.mjs/, key, 2],
    [{ published: null }, /Usage: node package\.mjs/, key, 2],
    [{ 'key-name': null }, /Usage: node package\.mjs/, key, 2],
  ]) {
    const result = run(options, signingKey);
    assert.equal(result.status, status, JSON.stringify(options));
    assert.match(result.stderr, expected);
  }
  const expected = run({ 'expect-key-id': keyId });
  assert.equal(expected.status, 0, expected.stderr);
  await rm(join(output, 'arm64'), { recursive: true });
  assert.deepEqual(await readdir(output), []);
});

// 附录 D1: the station is stamped with what bin/pf itself reports (`--json version`), never with the Bundle's version
// or a build flag of its own: launcher statusReady compares the two.
test('the stamp the station is built with is bin/pf\'s own --json version', async t => {
  const { artifact } = await fixture(t);
  assert.deepEqual(checkPf(join(artifact, 'pf')), { version: 'v0.3.0-dev.26', commit: 'fixture' });
});

// CONTRACT 附录 D1/D2: bin/pf is the TS pf and the AIHub is station/aihub/aihub. A dev.28-shaped artifact (the Go pf
// as bin/pf, no aihub) packs nothing.
test('bin/pf must be the TS pf: the dev.28 ELF pf, another first line, a file node --check refuses and a missing aihub write nothing', async t => {
  const { artifact, output, pf, run } = await fixture(t);
  for (const [bytes, expected] of [
    [elf('arm64'), /bin\/pf must be the TS pf: one JavaScript file whose first line is #!\/opt\/polyforge\/node\/bin\/node/],
    [Buffer.from('#!/usr/bin/env node\nconsole.log(1);\n'), /bin\/pf must be the TS pf/],
    [Buffer.from(`${PF_SHEBANG}\nconst = ;\n`), /bin\/pf does not pass node --check: SyntaxError/],
    [Buffer.from(`${PF_SHEBANG}\nprocess.exit(1);\n`), /bin\/pf --json version gives no version/],
  ]) {
    await writeFile(join(artifact, 'pf'), bytes);
    const result = run();
    assert.equal(result.status, 1, bytes.toString('latin1', 0, 40));
    assert.match(result.stderr, expected);
  }
  await writeFile(join(artifact, 'pf'), pf);
  await rm(join(artifact, 'aihub'));
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*aihub|ENOENT.*aihub/);
  assert.deepEqual(await readdir(output).catch(() => []), []);
});

test('a pf artifact without the shared workflows tree packs no Bundle: its lanes would have nothing to run over', async t => {
  const { root, workflows, run } = await fixture(t);
  await rm(join(workflows, '_shared'), { recursive: true });
  const result = run({ out: join(root, 'noshared') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected workflows\/_shared\//);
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
  assert.deepEqual(await readdir(output).catch(() => []), []);
});

test('rejects a pf artifact without the output-format skill of its commit', async t => {
  const { formatSkill, output, run } = await fixture(t);
  await rm(join(formatSkill, 'SKILL.md'));
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skills\/output-format\/SKILL\.md in the pf artifact/);
  await rm(formatSkill, { recursive: true });
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /skills\/output-format\/SKILL\.md in the pf artifact/);
  assert.deepEqual(await readdir(output).catch(() => []), []);
});

test('the repository launcher packages the shared release order and runs from the extracted component', { timeout: 60_000 }, async t => {
  const { output, run } = await fixture(t);
  const result = run({ launcher: realLauncher });
  assert.equal(result.status, 0, result.stderr);
  const zip = join(output, 'arm64', 'components', 'station.zip');
  const names = zipNames(zip);
  for (const name of [...LAUNCHER_REQUIRED, 'release-order.mjs']) assert.ok(names.includes(`station/launcher/${name}`), name);
  const extracted = await mkdtemp(join(tmpdir(), 'pf-launcher-order-'));
  t.after(() => rm(extracted, { recursive: true, force: true }));
  execFileSync('unzip', ['-q', zip, '-d', extracted]);
  assert.deepEqual(await readFile(join(extracted, 'station/launcher/release-order.mjs')),
    await readFile(new URL('../../../packages/shared/src/release-order.mjs', import.meta.url)));
  const runOrder = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { newer } from './station/launcher/common.mjs';
    const order = ['0.3.0-dev.31', '0.3.0-rc.3', '0.3.0-rc.3.1', '0.3.0-rc.4.dev.1',
      '0.3.0-rc.4.dev.2', '0.3.0-rc.4', '0.3.0'];
    for (const [i, left] of order.entries()) for (const [j, right] of order.entries()) {
      assert.equal(newer(left, right), i > j, left + ' vs ' + right);
    }
  `], { cwd: extracted, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 10_000 });
  assert.equal(runOrder.status, 0, runOrder.stderr);
});
