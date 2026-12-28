// carries: packages/session/src/harnesses.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { configFile } from '@polyforge/settings';
import { registeredWorkspacePaths } from '@polyforge/workspace';
import { createHarnesses, harnessPath, nodeRefusal } from '../src/harnesses.ts';
import { createAntigravityAdapter } from '../src/harness/antigravity.ts';
import { pathWithout } from '../../../test/ts/path.mts';

const piPackage = '@earendil-works/pi-coding-agent';
const checkFailed = (label: string, minimum: string, host = 'registry.npmmirror.com') =>
  `无法从 npm 源 ${host} 查询 ${label} 的最新受支持版本（不低于 ${minimum}），请检查主机网络或换一个 npm 源后重试。`;
const foreignInstall = (id: string) => `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;

/** `answer` gives a registry's versions, or an HTTP status; `seen` collects `<host> <package>` for each metadata lookup. */
function fakeRegistry(answer: (name: string, origin: string) => { latest: string; versions: string[]; engines?: string } | number,
  seen: string[] = []): typeof fetch {
  return async url => {
    const target = new URL(String(url));
    const name = decodeURIComponent(target.pathname.split('/').at(-1)!);
    seen.push(`${target.host} ${name}`);
    const answered = answer(name, target.origin);
    if (typeof answered === 'number') return new Response('', { status: answered });
    return Response.json({ name, 'dist-tags': { latest: answered.latest }, versions: Object.fromEntries(answered.versions.map(version =>
      [version, { ...(answered.engines ? { engines: { node: answered.engines } } : {}) }])) });
  };
}
const noLookup: typeof fetch = async () => assert.fail('a harness the workstation does not manage is never looked up on npm');

// The harnesses run on the node and npm PATH finds (harnesses.ts probeNode): this file's own Node and an npm stand-in come
// first for every case.
const ownerBin = await mkdtemp(join(tmpdir(), 'station-harness-node-'));
await symlink(process.execPath, join(ownerBin, 'node'));
await writeFile(join(ownerBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = pathWithout('agy', `${ownerBin}:${process.env.PATH ?? ''}`);
process.once('exit', () => rmSync(ownerBin, { recursive: true, force: true }));

test('a harness child on a Mac searches Homebrew before the system directories, one on Linux does not', () => {
  const system = '/usr/local/bin:/usr/bin:/bin';
  assert.equal(harnessPath({ node: '/Users/me/.local/bin/node' }, 'darwin'), `/Users/me/.local/bin:/opt/homebrew/bin:${system}`);
  assert.equal(harnessPath({}, 'darwin'), `/opt/homebrew/bin:${system}`);
  assert.equal(harnessPath({ node: '/home/me/.local/bin/node' }, 'linux'), `/home/me/.local/bin:${system}`);
  assert.equal(harnessPath({}, 'linux'), system);
});

test('a missing Node is refused with the place to link it', () => {
  assert.equal(nodeRefusal('Pi', '>=22.19.0', {}),
    'PATH 上没有 Node.js（node），Pi 要 Node.js >=22.19.0。请装好后把 node 放到 PATH 上，例如把 node 和 npm 链接到 ~/.local/bin。');
});

function restoreEnv(keys: string[]) {
  const original = new Map(keys.map(key => [key, process.env[key]]));
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}


test('an override or an operator-installed command is reported from its version; overrides are never installed over', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-detect-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const compat = join(root, 'old-pi');
  for (const dir of [workspace, join(home, '.local', 'bin'), join(home, '.local', 'share')]) await mkdir(dir, { recursive: true });
  await writeFile(compat, '#!/bin/sh\nprintf "1.4.3\\n"\n', { mode: 0o700 });
  // As Claude's own installer leaves it.
  const native = join(home, '.local', 'share', 'claude-2.1.330');
  await writeFile(native, '#!/bin/sh\nprintf "2.1.330 (Claude Code)\\n"\n', { mode: 0o700 });
  await symlink(native, join(home, '.local', 'bin', 'claude'));
  delete process.env.PF_STATION_CLAUDE;
  process.env.PF_STATION_PI = compat;
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a detected harness must not be installed'), noLookup, home);
  t.after(() => harnesses.close());
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'ready', version: '1.4.3' },
    { id: 'claude', state: 'ready', version: '2.1.330' }, { id: 'antigravity', command: 'agy', state: 'missing' }]);
  await harnesses.initialize('pi', () => {});
  await harnesses.initialize('claude', () => {});
  assert.equal(harnesses.executable('pi'), compat);
  assert.equal(harnesses.executable('claude'), native);
  await harnesses.update('pi', () => {});
  assert.deepEqual((await harnesses.snapshot()).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.3', updateStatus: 'failed',
    error: 'This harness is set by PF_STATION_PI; manage it outside the workstation.' });
  // The official installer's Claude is updated its own way, never replaced by npm.
  await harnesses.update('claude', () => {});
  assert.deepEqual((await harnesses.snapshot()).harnesses[1], { id: 'claude', state: 'ready', version: '2.1.330', updateStatus: 'failed',
    error: foreignInstall('claude') });
  assert.equal(harnesses.busy, false);
  assert.equal(await readlink(join(home, '.local', 'bin', 'claude')), native);
  process.env.PF_STATION_PI = join(root, 'absent');
  assert.equal(harnesses.executable('pi'), undefined);
  assert.equal((await harnesses.snapshot()).harnesses[0].state, 'failed');
  // A prefix inside the workspace would let session file tools replace the harness.
  delete process.env.PF_STATION_PI;
  const nested = createHarnesses({ workspace: home }, async () => assert.fail('no install inside the workspace'), fetch, home);
  t.after(() => nested.close());
  assert.equal(nested.executable('claude'), undefined);
});

test('a command at ~/.local/bin the workstation did not install is neither installed nor updated over', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-foreign-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const bin = join(home, '.local', 'bin');
  for (const dir of [workspace, bin]) await mkdir(dir, { recursive: true });
  // The Claude link is npm's wrapper package, not the native package the workstation links, and its target is gone.
  const pi = '#!/bin/sh\nprintf "broken\\n"\n';
  await writeFile(join(bin, 'pi'), pi, { mode: 0o700 });
  const wrapper = '../lib/node_modules/@anthropic-ai/claude-code/cli.js';
  await symlink(wrapper, join(bin, 'claude'));
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a foreign command must not be installed over'), noLookup, home);
  t.after(() => harnesses.close());
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'failed', error: 'Pi 的命令没有报告受支持的版本。' },
    { id: 'claude', state: 'failed', error: 'Claude Code 的命令没有报告受支持的版本。' },
    { id: 'antigravity', command: 'agy', state: 'missing' }]);
  for (const id of ['pi', 'claude'] as const) {
    await harnesses.initialize(id, () => {});
    await harnesses.update(id, () => {});
  }
  assert.equal(harnesses.busy, false);
  assert.deepEqual((await harnesses.snapshot()).harnesses, [
    ...['pi', 'claude'].map(id => ({ id, state: 'failed', error: foreignInstall(id), updateStatus: 'failed' })),
    { id: 'antigravity', command: 'agy', state: 'missing' },
  ]);
  assert.equal(await readFile(join(bin, 'pi'), 'utf8'), pi);
  assert.equal(await readlink(join(bin, 'claude')), wrapper);
  await assert.rejects(lstat(join(home, '.local', 'lib')), { code: 'ENOENT' });
});

test('an Apple silicon Mac installs the native darwin package of Claude Code', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-mac-'));
  const restore = restoreEnv(['PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_CLAUDE;
  const [workspace, home] = [join(root, 'workspace'), join(root, 'home')];
  await mkdir(workspace);
  const name = '@anthropic-ai/claude-code-darwin-arm64';
  const specs: string[] = [];
  t.mock.property(process, 'platform', 'darwin');
  const { arch } = process;
  const setArch = (value: string) => Object.defineProperty(process, 'arch', { value, configurable: true });
  t.after(() => setArch(arch));
  setArch('arm64');
  const harnesses = createHarnesses({ workspace }, async ({ spec }, prefix) => {
    specs.push(spec);
    const bin = join(prefix, 'lib', 'node_modules', name, 'claude');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\necho "2.1.358 (Claude Code)"\n', { mode: 0o700 });
  }, fakeRegistry(() => ({ latest: '2.1.358', versions: ['2.1.358'] })), home, { homebrew: join(root, 'homebrew') });
  t.after(() => harnesses.close());
  const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
  await harnesses.initialize('claude', () => {});
  if (harnesses.busy) await settled;
  assert.deepEqual((await harnesses.snapshot()).harnesses[1], { id: 'claude', state: 'ready', version: '2.1.358' });
  assert.deepEqual(specs, [`${name}@2.1.358`]);
  assert.equal(await readlink(join(home, '.local/bin/claude')), `../lib/node_modules/${name}/claude`);
  setArch('x64');
  await rm(join(home, '.local'), { recursive: true });
  await harnesses.initialize('claude', () => {});
  assert.deepEqual((await harnesses.snapshot()).harnesses[1], { id: 'claude', state: 'failed', error: '此平台不支持安装 Claude Code。' });
});

test('a Mac runs the Claude Code Homebrew holds when ~/.local/bin has none, and leaves its updates to Homebrew', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-homebrew-'));
  const restore = restoreEnv(['PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_CLAUDE;
  const [workspace, home, homebrew] = [join(root, 'workspace'), join(root, 'home'), join(root, 'homebrew')];
  for (const dir of [workspace, homebrew, join(home, '.local/bin')]) await mkdir(dir, { recursive: true });
  const report = (path: string, version: string) => writeFile(path, `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o700 });
  await report(join(homebrew, 'claude'), '2.1.350');
  const create = () => {
    const harnesses = createHarnesses({ workspace }, async () => assert.fail('nothing is installed over Homebrew'), noLookup, home, { homebrew });
    t.after(() => harnesses.close());
    return harnesses;
  };
  assert.equal(create().executable('claude'), undefined, 'Linux does not look there');
  t.mock.property(process, 'platform', 'darwin');
  const harnesses = create();
  assert.equal(harnesses.executable('claude'), join(homebrew, 'claude'));
  await harnesses.update('claude', () => {});
  assert.deepEqual((await harnesses.snapshot()).harnesses[1], { id: 'claude', state: 'ready', version: '2.1.350', updateStatus: 'failed',
    error: `${join(homebrew, 'claude')} 不是主机安装的，请按原方式更新，或移走后由主机安装。` });
  await report(join(home, '.local/bin/claude'), '2.1.358');
  assert.equal(harnesses.executable('claude'), join(home, '.local/bin/claude'));
});

test('the first install takes the newest supported release from npm, never a pinned one; an older release is reported as too old', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-newest-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const prefix = join(home, '.local');
  const relative = `lib/node_modules/${piPackage}/dist/bundle/cli.js`;
  await mkdir(workspace, { recursive: true });
  // As npm leaves it: the package's command and the ~/.local/bin link.
  async function place(version: string) {
    const bin = join(prefix, relative);
    await mkdir(dirname(bin), { recursive: true });
    await mkdir(join(prefix, 'bin'), { recursive: true });
    await rm(bin, { force: true });
    await writeFile(bin, `#!/bin/sh\nprintf "${version}\\n"\n`, { mode: 0o700 });
    await rm(join(prefix, 'bin', 'pi'), { force: true });
    await symlink(`../${relative}`, join(prefix, 'bin', 'pi'));
  }
  let npm: 'down' | 'only-old' | 'current' = 'down';
  const lookups: string[] = [];
  // Releases below the minimum are never candidates, not even as the latest tag.
  const request = fakeRegistry(() => npm === 'down' ? 503 : npm === 'only-old'
    ? { latest: '1.3.9', versions: ['1.3.9', '1.0.0', '2.0.0-rc.1'] } : { latest: '1.7.0', versions: ['1.3.9', '1.7.0', '1.6.2'] }, lookups);
  const specs: string[] = [];
  const harnesses = createHarnesses({ workspace }, async ({ spec }) => {
    specs.push(spec);
    await place(spec.split('@').at(-1)!);
  }, request, home);
  t.after(() => harnesses.close());
  const initialize = async () => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };

  await place('1.3.9');
  assert.deepEqual((await harnesses.snapshot()).harnesses[0], { id: 'pi', state: 'failed', error: '已安装的 Pi 1.3.9 低于最低支持版本 1.4.0。' });
  const unanswered = checkFailed('Pi', '1.4.0');
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', error: unanswered });
  npm = 'only-old';
  assert.deepEqual(await initialize(), { id: 'pi', state: 'failed', error: unanswered });
  assert.deepEqual(specs, []);
  npm = 'current';
  assert.deepEqual(await initialize(), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(specs, [`${piPackage}@1.7.0`]);
  // The failed ones too.
  assert.deepEqual(lookups, [...Array(3).fill(`registry.npmmirror.com ${piPackage}`)]);
});

test('an installed command that does not answer its version check in time fails the install and says so', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-probe-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await mkdir(workspace, { recursive: true });
  const request = fakeRegistry(() => ({ latest: '1.7.0', versions: ['1.7.0'] }));
  // npm leaves a command that hangs: the version check ends it at its limit (here 1 s, 30 s live).
  const harnesses = createHarnesses({ workspace }, async (_target, prefix) => {
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o700 });
  }, request, home, { probeTimeout: 1_000 });
  t.after(() => harnesses.close());
  const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
  await harnesses.initialize('pi', () => {});
  await settled;
  const row = (await harnesses.snapshot()).harnesses[0];
  assert.deepEqual({ ...row, detail: undefined }, { id: 'pi', state: 'failed', detail: undefined,
    error: '装好的 Pi 运行「pi --offline --version」超过 1 秒没有结束。' });
  assert.match(row.detail ?? '', /^步骤：版本检查（期望 1\.7\.0）\n命令：~\/\.local\/bin\/pi --offline --version\n错误：/);
});

test('installs from the chosen npm registry, keeps a custom https registry in the state directory, and says why npm failed', { timeout: 30_000 }, async t => {
  const { npmRegistries, registryUrl } = await import('../src/harnesses.ts');
  const root = await mkdtemp(join(tmpdir(), 'station-harness-registry-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(state);

  assert.equal(registryUrl('npmmirror'), 'https://registry.npmmirror.com/');
  assert.equal(registryUrl('npmjs'), 'https://registry.npmjs.org/');
  assert.equal(registryUrl(' https://NPM.Example.test/repository/npm//?token=x#top '), 'https://npm.example.test/repository/npm/');
  assert.equal(registryUrl('https://npm.example.test'), 'https://npm.example.test/');
  for (const refused of ['http://npm.example.test/', 'https://user:secret@npm.example.test/', 'ftp://x/', 'npm.example.test', '', 7, null]) {
    assert.equal(registryUrl(refused), undefined, String(refused));
  }

  const seen: string[] = [];
  const request = fakeRegistry(() => ({ latest: '1.7.0', versions: ['1.7.0'] }), seen);
  const installs: { spec: string; registry: string }[] = [];
  let npmTimesOut = false;
  const install = async ({ spec, registry }: { spec: string; registry: string }, prefix: string) => {
    installs.push({ spec, registry });
    // As execFile fails when its 10 min timeout killed npm.
    if (npmTimesOut) throw Object.assign(new Error('Command failed: npm install'), { killed: true, signal: 'SIGKILL', code: null, stderr: '' });
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nprintf "1.7.0\\n"\n', { mode: 0o700 });
  };
  let homes = 0;
  const home = () => join(root, `home-${++homes}`);
  const attempt = async (harnesses: ReturnType<typeof createHarnesses>) => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    await harnesses.initialize('pi', () => {});
    if (harnesses.busy) await settled;
    return (await harnesses.snapshot()).harnesses[0];
  };
  const fresh = () => {
    const harnesses = createHarnesses({ workspace, state }, install, request, home());
    t.after(() => harnesses.close());
    return harnesses;
  };

  const first = fresh();
  assert.deepEqual((await first.snapshot()).registry, { choice: 'npmmirror', url: npmRegistries.npmmirror });
  assert.deepEqual(await attempt(first), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(seen.splice(0), [`registry.npmmirror.com ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: npmRegistries.npmmirror }]);

  npmTimesOut = true;
  assert.equal((await attempt(fresh())).error, 'npm install 超过 600 秒没有完成，已中止。');
  installs.length = 0;
  npmTimesOut = false;

  const custom = fresh();
  assert.equal(await custom.setRegistry('http://npm.example.test/', () => {}), '请填写 https 开头的 npm 源地址（不含用户名和密码）。');
  assert.equal(await custom.setRegistry('https://npm.example.test/repo?x=1', () => {}), undefined);
  assert.deepEqual((await custom.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  assert.deepEqual(JSON.parse(await readFile(join(state, 'harness-registry.json'), 'utf8')), { registry: 'https://npm.example.test/repo/' });
  assert.equal(((await lstat(join(state, 'harness-registry.json'))).mode & 0o777), 0o600);
  const reopened = fresh();
  assert.deepEqual((await reopened.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  seen.length = 0;
  assert.equal(((await attempt(reopened))).state, 'ready');
  assert.deepEqual(seen, [`npm.example.test ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: 'https://npm.example.test/repo/' }]);
  await assert.rejects(reopened.setRegistry('npmjs', () => { throw new Error('signed out'); }), /signed out/);
  assert.deepEqual((await reopened.snapshot()).registry.choice, 'custom');
  assert.equal(await reopened.setRegistry('npmjs', () => {}), undefined);
  assert.deepEqual((await fresh().snapshot()).registry, { choice: 'npmjs', url: npmRegistries.npmjs });
});

test('a native host bounds the harness prefix and its command by registered workspaces, not by its home', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-harness-native-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  const home = join(root, 'root');
  for (const dir of [join(home, '.local', 'bin'), join(home, '.local', 'share')]) await mkdir(dir, { recursive: true });
  const request = fakeRegistry(() => ({ latest: '1.7.0', versions: ['1.7.0'] }));
  const install = async (_target: unknown, prefix: string) => {
    const bin = join(prefix, 'lib/node_modules', piPackage, 'dist/bundle/cli.js');
    await mkdir(dirname(bin), { recursive: true });
    await writeFile(bin, '#!/bin/sh\nprintf "1.7.0\\n"\n', { mode: 0o700 });
  };
  const attempt = async (services: ReturnType<typeof createHarnesses>) => {
    t.after(() => services.close());
    const settled = new Promise<void>(resolve => services.onSettled(resolve));
    await services.initialize('pi', () => {});
    if (services.busy) await settled;
    return (await services.snapshot()).harnesses[0];
  };
  assert.deepEqual(await attempt(createHarnesses({ workspace: home }, install, request, home,
    { registeredWorkspaces: () => ['/workspace/osp-ws'] })), { id: 'pi', state: 'ready', version: '1.7.0' });
  const emptyHome = join(root, 'empty');
  assert.deepEqual(await attempt(createHarnesses({ workspace: emptyHome }, install, request, emptyHome,
    { registeredWorkspaces: () => [] })), { id: 'pi', state: 'ready', version: '1.7.0' });
  const nested = join(home, '.local', 'share', 'nested');
  for (const workspace of [home, nested]) {
    assert.deepEqual(await attempt(createHarnesses({ workspace: home }, install, request, home,
      { registeredWorkspaces: () => [workspace] })), { id: 'pi', state: 'failed',
      error: `Pi 的安装目录 ~/.local 必须在工作空间 ${workspace} 之外。` });
  }
  // A link into a registered workspace is not used.
  const linkHome = join(root, 'link');
  await mkdir(join(linkHome, '.local', 'bin'), { recursive: true });
  const workspace = join(root, 'workspace');
  await mkdir(workspace, { recursive: true });
  const inside = join(workspace, 'pi');
  await writeFile(inside, '#!/bin/sh\nprintf "1.7.0\\n"\n', { mode: 0o700 });
  await symlink(inside, join(linkHome, '.local', 'bin', 'pi'));
  const linked = createHarnesses({ workspace: linkHome }, install, request, linkHome,
    { registeredWorkspaces: () => [workspace] });
  t.after(() => linked.close());
  assert.equal(linked.executable('pi'), undefined);
  const badConfig = join(root, 'bad.toml');
  await writeFile(badConfig, '[workspace."/broken"\nname = ', { mode: 0o600 });
  const broken = createHarnesses({ workspace: join(root, 'broken') }, install, request, join(root, 'broken'),
    { registeredWorkspaces: () => registeredWorkspacePaths(configFile(badConfig)) });
  t.after(() => broken.close());
  assert.equal(broken.executable('pi'), undefined);
  assert.equal(await broken.ready('pi'), false);
});

test('a failure\'s detail keeps the last 40 lines with credentials and private paths masked', async () => {
  const { redactedTail } = await import('../src/harnesses.ts');
  const lines = Array.from({ length: 50 }, (_, at) => `line ${at}`);
  assert.deepEqual(redactedTail(lines.join('\n')).split('\n'), lines.slice(10));
  // Assembled here: a bearer token written out whole in the source would stop the release's secret scan.
  const bearer = ['Bearer', 'eyJhbGciOiJIUzI1NiJ9.payload.sig'].join(' ');
  assert.equal(redactedTail([
    '//registry.npmjs.org/:_authToken=npm_abcdefghijklmnopqrstuvwxyz012345', 'token: abc123', 'password=hunter2',
    'GET https://user:pa55@example.test/x', `Authorization: ${bearer}`, 'npm_abcdefghijklmnopqrstuv in text',
    'at /home/node/.local/lib and /tmp/pf-harness-x/cache',
  ].join('\n'), [['/tmp/pf-harness-x', '<临时目录>'], ['/home/node', '~']]), [
    '//registry.npmjs.org/:_authToken=***', 'token: ***', 'password=***', 'GET https://***@example.test/x',
    'Authorization: Bearer ***', 'npm_*** in text', 'at ~/.local/lib and <临时目录>/cache',
  ].join('\n'));
});

test('an unknown harness id resolves to no executable instead of borrowing another harness', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-unknown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const harnesses = createHarnesses({ workspace: dir }, undefined, undefined, join(dir, 'home'));
  t.after(() => harnesses.close());
  assert.equal(harnesses.executable('antigravity' as never), undefined);
});

test('an internal Antigravity version probe carries the managed switches and ignores account state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-agy-probe-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const log = join(root, 'probe.log');
  await Promise.all([mkdir(join(home, '.local', 'bin'), { recursive: true }), mkdir(workspace)]);
  const bin = join(home, '.local', 'bin', 'agy');
  await writeFile(bin, `#!/bin/sh
printf '%s|%s|%s\\n' "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" "$AGY_CLI_DISABLE_AUTO_UPDATE" "$HOME" >> ${JSON.stringify(log)}
printf 'agy 1.6.1\\n'
`, { mode: 0o755 });
  const restore = restoreEnv(['PF_STATION_AGY']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_AGY;
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: process.env.PATH } });
  t.after(() => harnesses.close());
  assert.equal((await harnesses.antigravity.status()).state, 'ready');
  assert.equal((await readFile(log, 'utf8')).trim(), '1|1|/dev/null');
});

test('Antigravity override, PATH minimum and adapter availability share one effective source', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-agy-effective-'));
  const restore = restoreEnv(['PF_STATION_AGY']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_AGY;
  const workspace = join(root, 'workspace');
  const home = join(root, 'home');
  const pathBin = join(root, 'path-bin');
  const cell = { piBin: '/nonexistent/pi', claudeBin: '/nonexistent/claude', harnessRoot: join(root, 'harness-root'), profile: '' };
  await Promise.all([mkdir(workspace), mkdir(home), mkdir(pathBin)]);
  await writeFile(join(pathBin, 'agy'), '#!/bin/sh\nprintf "1.6.0\\n"\n', { mode: 0o755 });
  const old = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => old.close());
  assert.deepEqual(await old.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。' });
  assert.equal(await old.ready('antigravity'), false);
  const oldAdapter = createAntigravityAdapter(() => old.executable('antigravity'), root, () => old.ready('antigravity'));
  assert.equal(await oldAdapter.available(), false);
  const oldFacts = (await old.statuses(cell)).antigravity;
  assert.deepEqual([oldFacts.found, oldFacts.version, oldFacts.version_error, oldFacts.verified, oldFacts.min_version],
    [true, '1.6.0', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。', undefined, '1.6.1']);
  await assert.rejects(oldAdapter.start({ id: 'old', cwd: workspace, stateDir: join(root, 'old-state'), access: undefined,
    onEvent() {}, onExit() {} }), /not available/);

  const override = join(root, 'override-agy');
  await writeFile(override, '#!/bin/sh\nprintf "1.6.1\\n"\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = override;
  const overridden = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin },
    agyInstaller: { owns: () => false, install: async () => { throw new Error('override must not install'); } } });
  t.after(() => overridden.close());
  assert.match(overridden.executable('antigravity') ?? '', /override-agy$/);
  assert.deepEqual(await overridden.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'ready',
    version: '1.6.1', source: 'external' });
  assert.equal(await overridden.ready('antigravity'), true);
  const adapter = createAntigravityAdapter(() => overridden.executable('antigravity'), root, () => overridden.ready('antigravity'));
  assert.equal(await adapter.available(), true);
  const overrideFacts = (await overridden.statuses(cell)).antigravity;
  assert.deepEqual([overrideFacts.version, overrideFacts.verified, overrideFacts.version_error], ['1.6.1', true, undefined]);
  await overridden.update('antigravity', () => {});
  const updated = await overridden.antigravity.status();
  assert.equal(updated.updateStatus, 'failed');
  assert.match(updated.error ?? '', /PF_STATION_AGY/);
  const lowOverride = join(root, 'override-1.6.0');
  await writeFile(lowOverride, '#!/bin/sh\nprintf "agy 1.6.0\\n"\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = lowOverride;
  const oldOverride = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => oldOverride.close());
  assert.deepEqual(await oldOverride.antigravity.status(), { id: 'antigravity', command: 'agy', state: 'failed',
    source: 'external', error: '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。' });
  assert.equal(await oldOverride.ready('antigravity'), false);
  const oldOverrideAdapter = createAntigravityAdapter(() => oldOverride.executable('antigravity'), root, () => oldOverride.ready('antigravity'));
  assert.equal(await oldOverrideAdapter.available(), false);
  const lowFacts = (await oldOverride.statuses(cell)).antigravity;
  assert.deepEqual([lowFacts.found, lowFacts.version, lowFacts.version_error, lowFacts.verified],
    [true, '1.6.0', '已安装的 Antigravity 1.6.0 低于最低支持版本 1.6.1。', undefined]);
  const broken = join(root, 'broken-agy');
  await writeFile(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  process.env.PF_STATION_AGY = broken;
  const unreadable = createHarnesses({ workspace }, undefined, undefined, home, { env: { PATH: pathBin } });
  t.after(() => unreadable.close());
  assert.equal((await unreadable.antigravity.status()).state, 'failed');
  assert.equal(await unreadable.ready('antigravity'), false);
  const badFacts = (await unreadable.statuses(cell)).antigravity;
  assert.deepEqual([badFacts.found, badFacts.version, badFacts.version_error],
    [true, undefined, 'Antigravity 的命令没有报告受支持的版本。']);
});

test('Antigravity shows its download while it installs, and an update that changes nothing says so', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harness-agy-flow-'));
  const restore = restoreEnv(['PF_STATION_AGY']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_AGY;
  t.mock.method(console, 'error', () => {});
  const [workspace, home] = [join(root, 'workspace'), join(root, 'home')];
  await Promise.all([mkdir(workspace), mkdir(join(home, '.local', 'bin'), { recursive: true })]);
  const env = { PATH: join(root, 'nothing') };
  const without = createHarnesses({ workspace }, undefined, undefined, home, { env });
  t.after(() => without.close());
  await without.initialize('antigravity', () => {});
  assert.deepEqual((await without.snapshot()).harnesses[2],
    { id: 'antigravity', command: 'agy', state: 'failed', error: 'Antigravity 的安装执行器未配置。' });

  const versions: (string | undefined)[] = [];
  let finish!: (error?: Error) => void;
  const harnesses = createHarnesses({ workspace }, undefined, undefined, home, { env, agyInstaller: {
    owns: () => versions.length > 0,
    install: async ({ currentVersion, progress }) => {
      versions.push(currentVersion);
      progress?.(3, 9);
      await new Promise<void>((resolve, reject) => { finish = error => error ? reject(error) : resolve(); });
      await writeFile(join(home, '.local', 'bin', 'agy'), '#!/bin/sh\necho 1.6.1\n', { mode: 0o755 });
      return { version: '1.6.1', changed: currentVersion === undefined };
    } } });
  t.after(() => harnesses.close());
  const row = async () => (await harnesses.snapshot()).harnesses[2];
  const end = async (error?: Error) => {
    const settled = new Promise<void>(resolve => harnesses.onSettled(resolve));
    finish(error);
    await settled;
    return row();
  };
  const base = { id: 'antigravity', command: 'agy' };
  const ready = { ...base, state: 'ready', version: '1.6.1', source: 'managed' };
  await harnesses.initialize('antigravity', () => {});
  const { startedAt, ...installing } = await row();
  assert.deepEqual(installing, { ...base, state: 'installing', progress: { received: 3, total: 9 } });
  assert.equal(typeof startedAt, 'number');
  assert.deepEqual(await end(), ready);
  await harnesses.update('antigravity', () => {});
  const { startedAt: _again, ...updating } = await row();
  assert.deepEqual(updating, { ...base, state: 'installing', version: '1.6.1', updateStatus: 'updating', progress: { received: 3, total: 9 } });
  assert.deepEqual(await end(), { ...ready, updateStatus: 'up-to-date' });
  await harnesses.update('antigravity', () => {});
  assert.deepEqual(await end(new Error('offline')), { ...ready, updateStatus: 'failed', error: '更新时出错：offline' });
  assert.deepEqual(versions, [undefined, '1.6.1', '1.6.1']);
});
