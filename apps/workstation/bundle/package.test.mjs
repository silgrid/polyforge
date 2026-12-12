// carries: apps/workstation/bundle/package.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AIHUB_ENTRY, checkPf, NODE_ENTRY, PF_WRAPPER } from './package.mjs';

const cli = fileURLToPath(new URL('./native-package.mjs', import.meta.url));
const source = fileURLToPath(new URL('../service/', import.meta.url));
const repoWorkflows = fileURLToPath(new URL('../../../workflows', import.meta.url));
const version = '0.3.0-rc.5-local.20261211T0930';
const commit = 'a'.repeat(40);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
/** A lane's content hash over [path, text] pairs sorted by path (pf-core snapshot.ts contentHash, the archive's sha256). */
const officialHash = files => `sha256:${digest(Buffer.concat(files.flatMap(([path, text]) => {
  const bytes = Buffer.from(text);
  return [Buffer.from(`${Buffer.byteLength(path)}:${path}\0${bytes.length}:`), bytes];
})))}`;

/** Every file of the service's pi-extensions tree outside its test/ directories, named as the package should. */
async function piExtensionSources(dir = join(source, 'pi-extensions'), parent = 'station/pi-extensions') {
  const found = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory()) {
      if (item.name !== 'test') found.push(...await piExtensionSources(join(dir, item.name), `${parent}/${item.name}`));
    } else if (!/\.test\.ts$/.test(item.name)) found.push(`${parent}/${item.name}`);
  }
  return found;
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'polyforge-bundle-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const artifact = join(root, 'pf-artifact');
  const workflows = join(artifact, 'workflows');
  const skill = join(artifact, 'skills', 'polyforge');
  const formatSkill = join(artifact, 'skills', 'output-format');
  const web = join(root, 'web');
  const runtime = join(root, 'runtime');
  const output = join(root, 'out');
  await mkdir(join(workflows, 'micro'), { recursive: true });
  await mkdir(join(skill, 'hooks'), { recursive: true });
  await mkdir(formatSkill, { recursive: true });
  await mkdir(join(web, 'assets'), { recursive: true });
  await mkdir(join(runtime, 'bin'), { recursive: true });

  // The pf artifact's pf is the TS pf, bin/pf.mjs in the package: JavaScript the packager checks and asks its version.
  const pf = Buffer.from(`#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(${JSON.stringify({ version, commit })}) + '\\n');\n`);
  await writeFile(join(artifact, 'pf'), pf, { mode: 0o600 });
  const node = Buffer.from('release node\n');
  await writeFile(join(runtime, 'bin', 'node'), node, { mode: 0o700 });
  await writeFile(join(runtime, 'LICENSE'), 'Node.js license\n');
  const aihub = Buffer.from('aihub\n');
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
  await writeFile(join(artifact, 'unrelated.txt'), 'not a package input\n');
  await writeFile(join(web, 'unrelated.txt'), 'not a package input\n');
  const hostop = join(root, 'hostop.mjs');
  await writeFile(hostop, 'export {};\n');

  let runs = 0;
  function run(overrides = {}) {
    const options = { version, 'min-client': '0.3.0-rc.4', arch: 'amd64', 'pf-artifact': artifact, runtime, web, hostop,
      out: join(output, String(runs++)), ...overrides };
    const args = Object.entries(options).filter(([, value]) => value !== null).flatMap(([name, value]) => [`--${name}`, value]);
    const result = spawnSync(process.execPath, [cli, '--unsigned', ...args], { encoding: 'utf8' });
    return Object.assign(result, { archive: join(options.out, `polyforge-host-${version}-linux-amd64.tar`), out: options.out });
  }
  return { root, artifact, workflows, skill, formatSkill, web, runtime, output, pf, aihub, node, run };
}

async function extract(t, archive) {
  const dir = await mkdtemp(join(tmpdir(), 'polyforge-bundle-extract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  return dir;
}

const members = archive => execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n');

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

test('the package carries pf, its Node, the station, the skills, the page and the lanes, and the station serves from it alone', { timeout: 120_000 }, async t => {
  const { root, pf, aihub, node, formatSkill, run } = await fixture(t);
  const built = run();
  assert.equal(built.status, 0, built.stderr);
  const names = members(built.archive);
  const extracted = await extract(t, built.archive);

  const stationNames = names.filter(name => name.startsWith('station/'));
  for (const expected of [
    'station/station.mjs', 'station/hub-key.mjs', AIHUB_ENTRY, 'station/package.json', 'station/adapters/claude-workspace-mcp.mjs',
    'station/adapters/oci-fixup.mjs', 'station/adapters/pi-restricted-extension.mjs', 'station/adapters/workspace-worker.py',
    'station/skills/polyforge/SKILL.md', 'station/skills/polyforge/hooks/claude-session-start.sh', 'station/skills/output-format/SKILL.md',
    'station/pi-extensions/SOURCE.md', 'station/pi-extensions/PROTOCOL.md', 'station/pi-extensions/common.ts',
    'station/pi-extensions/bg-tasks/index.ts', 'station/pi-extensions/bg-tasks/supervisor.ts',
    'station/pi-extensions/subagents/index.ts', 'station/pi-extensions/subagents/guard.ts',
  ]) assert.ok(stationNames.includes(expected), expected);
  assert.deepEqual(stationNames.filter(name => name.startsWith('station/pi-extensions/')).sort(), (await piExtensionSources()).sort());
  assert.ok(names.every(name => !/\.test\.(?:ts|mjs)$|\.d\.mts$|(?:^|\/)(?:fixtures|test)\/|unrelated\.txt$/.test(name)));
  // The service's TypeScript is inside station.mjs (build-station.mjs): only the Pi extensions are .ts.
  assert.deepEqual(stationNames.filter(name => name.endsWith('.ts') && !name.startsWith('station/pi-extensions/')), []);
  assert.deepEqual(stationNames.filter(name => name.startsWith('station/adapters/')).sort(),
    ['station/adapters/claude-workspace-mcp.mjs', 'station/adapters/oci-fixup.mjs', 'station/adapters/pi-restricted-extension.mjs',
      'station/adapters/workspace-worker.py']);
  // The factory lanes ride in the package beside the shared tree and their official set (a host installs them at its start).
  assert.deepEqual(names.filter(name => name.startsWith('workflows/')).sort(), ['workflows/_official.json', 'workflows/_shared/scripts/step.py',
    'workflows/micro/run.sh', 'workflows/micro/workflow.yaml']);
  // The official set names the shipped lanes by the content hash of their directory.
  const official = JSON.parse(await readFile(join(extracted, 'workflows', '_official.json'), 'utf8'));
  const microHash = officialHash([['run.sh', '#!/bin/sh\n'], ['workflow.yaml', 'name: micro\n']]);
  assert.deepEqual(official, { version: 1, release: version, lanes: [{ name: 'micro', kind: 'lane', hash: microHash, contract: 0 }],
    history: [{ name: 'micro', hash: microHash, release: version }] });
  assert.deepEqual(names.filter(name => name.startsWith('web/')).sort(), ['web/assets/index-test.js', 'web/index.html']);
  assert.deepEqual(names.filter(name => name.startsWith('bin/')).sort(), ['bin/pf', 'bin/pf.mjs']);
  assert.deepEqual(names.filter(name => name.startsWith('runtime/')).sort(), ['runtime/LICENSE', 'runtime/bin/node']);
  assert.equal((await stat(join(extracted, 'bin', 'pf'))).mode & 0o111, 0o111);
  assert.equal((await stat(join(extracted, AIHUB_ENTRY))).mode & 0o111, 0o111);
  assert.deepEqual(await readFile(join(extracted, AIHUB_ENTRY)), aihub);
  assert.equal((await stat(join(extracted, 'workflows', '_shared', 'scripts', 'step.py'))).mode & 0o100, 0o100);
  assert.equal((await stat(join(extracted, 'workflows', 'micro', 'run.sh'))).mode & 0o100, 0o100);
  assert.equal((await stat(join(extracted, 'station', 'skills', 'polyforge', 'hooks', 'claude-session-start.sh'))).mode & 0o100, 0o100);
  assert.equal(await readFile(join(extracted, 'bin', 'pf'), 'utf8'), PF_WRAPPER);
  assert.deepEqual(await readFile(join(extracted, 'bin', 'pf.mjs')), pf);
  assert.equal((await stat(join(extracted, 'bin', 'pf.mjs'))).mode & 0o111, 0);
  assert.deepEqual(await readFile(join(extracted, NODE_ENTRY)), node);
  assert.equal((await stat(join(extracted, NODE_ENTRY))).mode & 0o111, 0o111);
  // The output-format skill is the pf artifact's (the commit that built pf), beside the routing skill.
  assert.deepEqual(stationNames.filter(name => name.startsWith('station/skills/output-format/')), ['station/skills/output-format/SKILL.md']);
  assert.deepEqual(await readFile(join(extracted, 'station', 'skills', 'output-format', 'SKILL.md')), await readFile(join(formatSkill, 'SKILL.md')));
  const servicePackage = await readFile(join(extracted, 'station', 'package.json'));
  assert.deepEqual(servicePackage, await readFile(join(source, 'package.json')));
  assert.equal(JSON.parse(servicePackage).type, 'module');
  execFileSync(process.execPath, ['--input-type=module', '-e',
    'const { bindHubKey } = await import("./station/hub-key.mjs"); if (typeof bindHubKey !== "function") process.exit(3);'], { cwd: extracted });

  // The station starts from the package alone (no node_modules, no service sources) and serves.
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
  // The stamp: the station's engine answers on its pf socket with bin/pf's own version.
  let answer = null;
  for (let i = 0; i < 100 && !answer; i++) {
    answer = await pfStatus(join(home, 'data', 'daemon.sock'));
    if (!answer) await delay(100);
  }
  assert.equal(answer?.version, version, stderr);
  station.kill('SIGTERM');
  await exited;
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const tools = [];
    const pi = { registerTool: tool => tools.push(tool.name), on() {}, sendMessage() {}, appendEntry() {} };
    (await import("./station/pi-extensions/bg-tasks/index.ts")).default(pi);
    (await import("./station/pi-extensions/subagents/index.ts")).default(pi);
    process.stdout.write(tools.join(","));`], { cwd: extracted, encoding: 'utf8' }), 'bg_run,bg_status,bg_output,bg_stop,Agent,steer_subagent,get_subagent_result');
});

test('--official-history carries the previous release\'s official hashes; the pf artifact cannot bring its own set', async t => {
  const { root, workflows, run } = await fixture(t);
  const previous = join(root, 'previous.json');
  const old = `sha256:${'a'.repeat(64)}`;
  await writeFile(previous, JSON.stringify({ version: 1, release: '0.3.0-rc.2', lanes: [{ name: 'micro', kind: 'lane', hash: old, contract: 1 }], history: [] }));
  const built = run({ 'official-history': previous });
  assert.equal(built.status, 0, built.stderr);
  const set = JSON.parse(execFileSync('tar', ['-xOf', built.archive, 'workflows/_official.json'], { encoding: 'utf8' }));
  assert.deepEqual(set.history.map(h => [h.hash === old ? 'old' : 'now', h.release]), [['old', '0.3.0-rc.2'], ['now', version]]);
  await writeFile(previous, '{"version":1}');
  const bad = run({ 'official-history': previous });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /not an official lane set/);
  await writeFile(join(workflows, '_official.json'), '{}');
  const own = run();
  assert.equal(own.status, 1);
  assert.match(own.stderr, /written by the packer/);
});

// The station is stamped with what the TS pf itself reports (`--json version`), never with the package's version
// or a build flag of its own.
test('the stamp the station is built with is bin/pf\'s own --json version', async t => {
  const { artifact } = await fixture(t);
  assert.deepEqual(checkPf(join(artifact, 'pf')), { version, commit });
});

test('bin/pf.mjs must be the TS pf: an ELF pf, a file node --check refuses, a missing aihub and a foreign runtime write nothing', async t => {
  const { artifact, output, pf, runtime, run } = await fixture(t);
  for (const [bytes, expected] of [
    [Buffer.from('\x7fELF\x02\x01\x01fixture', 'latin1'), /bin\/pf\.mjs must be the TS pf, one JavaScript file, not an ELF executable/],
    [Buffer.from('#!/usr/bin/env node\nconst = ;\n'), /bin\/pf\.mjs does not pass node --check: SyntaxError/],
    [Buffer.from('#!/usr/bin/env node\nprocess.exit(1);\n'), /bin\/pf\.mjs --json version gives no version/],
  ]) {
    await writeFile(join(artifact, 'pf'), bytes);
    const result = run();
    assert.equal(result.status, 1, bytes.toString('latin1', 0, 40));
    assert.match(result.stderr, expected);
  }
  await writeFile(join(artifact, 'pf'), pf);
  await writeFile(join(runtime, 'npm'), '');
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--runtime to hold exactly bin\/node and LICENSE/);
  await rm(join(runtime, 'npm'));
  await rm(join(artifact, 'aihub'));
  result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*aihub|ENOENT.*aihub/);
  assert.deepEqual(await readdir(output).catch(() => []), []);
});

test('a pf artifact without the shared workflows tree packs nothing: its lanes would have nothing to run over', async t => {
  const { workflows, run } = await fixture(t);
  await rm(join(workflows, '_shared'), { recursive: true });
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected workflows\/_shared\//);
});

test('rejects incomplete web builds and workflow symlinks', async t => {
  const { root, workflows, web, run } = await fixture(t);
  await symlink(join(web, 'index.html'), join(workflows, 'micro', 'linked.html'));
  let result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Expected a regular file: .*linked\.html/);
  await rm(join(workflows, 'micro', 'linked.html'));

  await mkdir(join(root, 'incomplete', 'assets'), { recursive: true });
  await writeFile(join(root, 'incomplete', 'index.html'), '<div id="root"></div>');
  result = run({ web: join(root, 'incomplete') });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /built web index.html and JavaScript assets/);
});

for (const name of ['polyforge', 'output-format']) {
  test(`rejects a pf artifact without the ${name} skill of its commit`, async t => {
    const { artifact, run } = await fixture(t);
    const dir = join(artifact, 'skills', name);
    await rm(join(dir, 'SKILL.md'));
    let result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`skills/${name}/SKILL\\.md in the pf artifact`));
    await rm(dir, { recursive: true });
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`skills/${name}/SKILL\\.md in the pf artifact`));
  });
}

