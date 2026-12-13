// carries: packages/session/src/harnesses.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createHarnesses } from '../src/harnesses.ts';

const piPackage = '@earendil-works/pi-coding-agent';
const checkFailed = (label: string, minimum: string, host = 'registry.npmmirror.com') =>
  `无法从 npm 源 ${host} 查询 ${label} 的最新受支持版本（不低于 ${minimum}），请检查主机网络或换一个 npm 源后重试。`;
const foreignInstall = (id: string) => `~/.local/bin/${id} 不是主机安装的，请按原方式更新，或移走后由主机安装。`;
/** A fixture tarball's bytes, and their SRI as a registry's dist.integrity names them. */
const tarballBytes = (version: string) => Buffer.from(`fixture tarball ${version}`);
const integrityOf = (bytes: Buffer) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;

/**
 * A registry stand-in for `fetch`: `answer(name, origin)` gives the latest tag and the versions a registry lists, or an
 * HTTP status to answer with; each listed version carries a dist as a real one does, its tarball served from the same
 * origin (through `tamper`). `seen` collects `<host> <package>` for each metadata lookup.
 */
function fakeRegistry(answer: (name: string, origin: string) => { latest: string; versions: string[]; engines?: string } | number,
  seen: string[] = [], tamper = (bytes: Buffer, _origin: string) => bytes): typeof fetch {
  return async url => {
    const target = new URL(String(url));
    if (target.pathname.includes('/-/')) {
      return new Response(tamper(tarballBytes(decodeURIComponent(target.pathname.split('/-/')[1])), target.origin));
    }
    const name = decodeURIComponent(target.pathname.split('/').at(-1)!);
    seen.push(`${target.host} ${name}`);
    const answered = answer(name, target.origin);
    if (typeof answered === 'number') return new Response('', { status: answered });
    return Response.json({ name, 'dist-tags': { latest: answered.latest }, versions: Object.fromEntries(answered.versions.map(version =>
      [version, { dist: { tarball: `${target.origin}${target.pathname}/-/${version}`, integrity: integrityOf(tarballBytes(version)) },
        ...(answered.engines ? { engines: { node: answered.engines } } : {}) }])) });
  };
}
const noLookup: typeof fetch = async () => assert.fail('a harness the workstation does not manage is never looked up on npm');

// The harnesses run on the owner's Node, the node and npm PATH finds (harnesses.ts probeNode): this file's own Node and an npm
// stand-in come first on PATH for every case (the installs themselves are fakes).
const ownerBin = await mkdtemp(join(tmpdir(), 'station-harness-node-'));
await symlink(process.execPath, join(ownerBin, 'node'));
await writeFile(join(ownerBin, 'npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${ownerBin}:${process.env.PATH ?? ''}`;
process.once('exit', () => rmSync(ownerBin, { recursive: true, force: true }));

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
  // Claude's own installer puts a versioned binary under ~/.local/share and links ~/.local/bin/claude to it.
  const native = join(home, '.local', 'share', 'claude-2.1.330');
  await writeFile(native, '#!/bin/sh\nprintf "2.1.330 (Claude Code)\\n"\n', { mode: 0o700 });
  await symlink(native, join(home, '.local', 'bin', 'claude'));
  delete process.env.PF_STATION_CLAUDE;
  process.env.PF_STATION_PI = compat;
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a detected harness must not be installed'), noLookup, home);
  t.after(() => harnesses.close());
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'ready', version: '1.4.3' },
    { id: 'claude', state: 'ready', version: '2.1.330' }]);
  await harnesses.initialize('pi', () => {});
  await harnesses.initialize('claude', () => {});
  assert.equal(harnesses.executable('pi'), compat);
  assert.equal(harnesses.executable('claude'), native);
  await harnesses.update('pi', () => {});
  assert.deepEqual((await harnesses.snapshot()).harnesses[0], { id: 'pi', state: 'ready', version: '1.4.3', updateStatus: 'failed',
    error: 'This harness is set by PF_STATION_PI; manage it outside the workstation.' });
  // The official installer's Claude keeps working and is updated its own way, never replaced by npm.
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
  // An operator's own Pi script that no longer reports a supported version, and Claude Code's npm wrapper package
  // (not the native package the workstation links) whose target is gone.
  const pi = '#!/bin/sh\nprintf "broken\\n"\n';
  await writeFile(join(bin, 'pi'), pi, { mode: 0o700 });
  const wrapper = '../lib/node_modules/@anthropic-ai/claude-code/cli.js';
  await symlink(wrapper, join(bin, 'claude'));
  const harnesses = createHarnesses({ workspace }, async () => assert.fail('a foreign command must not be installed over'), noLookup, home);
  t.after(() => harnesses.close());
  assert.deepEqual((await harnesses.snapshot()).harnesses, [{ id: 'pi', state: 'failed', error: 'Pi 的命令没有报告受支持的版本。' },
    { id: 'claude', state: 'failed', error: 'Claude Code 的命令没有报告受支持的版本。' }]);
  for (const id of ['pi', 'claude'] as const) {
    await harnesses.initialize(id, () => {});
    await harnesses.update(id, () => {});
  }
  assert.equal(harnesses.busy, false);
  assert.deepEqual((await harnesses.snapshot()).harnesses, ['pi', 'claude'].map(id => ({ id, state: 'failed', error: foreignInstall(id),
    updateStatus: 'failed' })));
  assert.equal(await readFile(join(bin, 'pi'), 'utf8'), pi);
  assert.equal(await readlink(join(bin, 'claude')), wrapper);
  await assert.rejects(lstat(join(home, '.local', 'lib')), { code: 'ENOENT' });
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
  // A workstation (npm) installation the way npm leaves it: the package's command and the ~/.local/bin link.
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
  // Three lookups on the chosen registry (npmmirror by default); the official registry only for the install's integrity.
  assert.deepEqual(lookups, [...Array(3).fill(`registry.npmmirror.com ${piPackage}`), `registry.npmjs.org ${piPackage}`]);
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
  // npm leaves a command that hangs (a slow first start, say): the version check ends it at its limit (here 1 s, 30 s live).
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

test('installs from the chosen npm registry, checks the tarball against the official one, and says why it refused', { timeout: 30_000 }, async t => {
  const { npmRegistries, registryUrl } = await import('../src/harnesses.ts');
  const root = await mkdtemp(join(tmpdir(), 'station-harness-registry-'));
  const restore = restoreEnv(['PF_STATION_PI', 'PF_STATION_CLAUDE']);
  t.after(async () => { restore(); await rm(root, { recursive: true, force: true }); });
  delete process.env.PF_STATION_PI;
  delete process.env.PF_STATION_CLAUDE;
  t.mock.method(console, 'error', () => {});
  const warned = t.mock.method(console, 'warn', () => {});
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  await mkdir(workspace, { recursive: true });
  await mkdir(state);

  // The choices: the two named ones, or an https address normalized to its root; nothing else.
  assert.equal(registryUrl('npmmirror'), 'https://registry.npmmirror.com/');
  assert.equal(registryUrl('npmjs'), 'https://registry.npmjs.org/');
  assert.equal(registryUrl(' https://NPM.Example.test/repository/npm//?token=x#top '), 'https://npm.example.test/repository/npm/');
  assert.equal(registryUrl('https://npm.example.test'), 'https://npm.example.test/');
  for (const refused of ['http://npm.example.test/', 'https://user:secret@npm.example.test/', 'ftp://x/', 'npm.example.test', '', 7, null]) {
    assert.equal(registryUrl(refused), undefined, String(refused));
  }

  let officialDown = false;
  let officialLists = true;
  let tamper: 'none' | 'mirror' | 'custom' = 'none';
  const seen: string[] = [];
  const request = fakeRegistry((_name, origin) => {
    if (origin === 'https://registry.npmjs.org' && officialDown) throw new TypeError('fetch failed');
    return { latest: '1.7.0', versions: origin === 'https://registry.npmjs.org' && !officialLists ? ['1.6.0'] : ['1.7.0'] };
  }, seen, (bytes, origin) => tamper !== 'none' && origin !== 'https://registry.npmjs.org' ? Buffer.from('tampered') : bytes);
  const installs: { spec: string; registry: string }[] = [];
  let npmTimesOut = false;
  const install = async ({ spec, tarball, registry }: { spec: string; tarball: string; registry: string }, prefix: string) => {
    installs.push({ spec, registry });
    assert.deepEqual(await readFile(tarball), tarballBytes('1.7.0'));
    // execFile's error when its 10 min timeout killed npm.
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

  // By default npmmirror: its metadata and tarball, the official registry's integrity, npm with the mirror for the rest.
  const first = fresh();
  assert.deepEqual((await first.snapshot()).registry, { choice: 'npmmirror', url: npmRegistries.npmmirror });
  assert.deepEqual(await attempt(first), { id: 'pi', state: 'ready', version: '1.7.0' });
  assert.deepEqual(seen.splice(0), [`registry.npmmirror.com ${piPackage}`, `registry.npmjs.org ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: npmRegistries.npmmirror }]);

  // A tarball that is not the official one is refused before npm runs.
  tamper = 'mirror';
  const tampered = await attempt(fresh());
  assert.equal(tampered.error, `${piPackage}@1.7.0 的主包与官方源的校验值不一致，已拒绝安装。`);
  assert.match(tampered.detail ?? '', /^步骤：核对主包\n所选源：https:\/\/registry\.npmmirror\.com\/\n地址：.*\n期望：sha512-.*\n实际：sha512-/);
  assert.deepEqual<typeof installs>(installs, []);
  // A release the official registry does not list is refused too.
  tamper = 'none';
  officialLists = false;
  assert.equal((await attempt(fresh())).error, `官方源 registry.npmjs.org 没有 ${piPackage}@1.7.0 的校验值，已拒绝安装。`);
  assert.deepEqual<typeof installs>(installs, []);
  officialLists = true;

  // The official registry unreachable: the chosen registry's own integrity checks it, and the log says so.
  officialDown = true;
  seen.length = 0;
  assert.equal((await attempt(fresh())).state, 'ready');
  assert.deepEqual(installs.splice(0).map(row => row.registry), [npmRegistries.npmmirror]);
  assert.ok(warned.mock.calls.some(call => /^\[harnesses\] Pi .*未能与官方源核对（fetch failed），按所选源 https:\/\/registry\.npmmirror\.com\/ 的校验值核对。$/
    .test(String(call.arguments[0]))));
  // …and a mismatch then names the chosen registry and that the official check did not happen.
  tamper = 'mirror';
  const unverified = await attempt(fresh());
  assert.equal(unverified.error, `${piPackage}@1.7.0 的主包与所选源的校验值不一致，已拒绝安装。`);
  assert.match(unverified.detail ?? '', /未能与官方源核对（fetch failed）/);
  tamper = 'none';
  officialDown = false;

  // npm killed by its 10 min limit: the reason says so.
  npmTimesOut = true;
  assert.equal((await attempt(fresh())).error, 'npm install 超过 600 秒没有完成，已中止。');
  installs.length = 0;
  npmTimesOut = false;

  // A custom https registry is kept in the state directory, and every later lookup, download and npm run uses it.
  const custom = fresh();
  assert.equal(await custom.setRegistry('http://npm.example.test/', () => {}), '请填写 https 开头的 npm 源地址（不含用户名和密码）。');
  assert.equal(await custom.setRegistry('https://npm.example.test/repo?x=1', () => {}), undefined);
  assert.deepEqual((await custom.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  assert.deepEqual(JSON.parse(await readFile(join(state, 'harness-registry.json'), 'utf8')), { registry: 'https://npm.example.test/repo/' });
  assert.equal(((await lstat(join(state, 'harness-registry.json'))).mode & 0o777), 0o600);
  const reopened = fresh();
  assert.deepEqual((await reopened.snapshot()).registry, { choice: 'custom', url: 'https://npm.example.test/repo/' });
  seen.length = 0;
  assert.equal((await attempt(reopened)).state, 'ready');
  assert.deepEqual(seen, [`npm.example.test ${piPackage}`, `registry.npmjs.org ${piPackage}`]);
  assert.deepEqual(installs.splice(0), [{ spec: `${piPackage}@1.7.0`, registry: 'https://npm.example.test/repo/' }]);
  // An unauthorized choice changes nothing.
  await assert.rejects(reopened.setRegistry('npmjs', () => { throw new Error('signed out'); }), /signed out/);
  assert.deepEqual((await reopened.snapshot()).registry.choice, 'custom');
  assert.equal(await reopened.setRegistry('npmjs', () => {}), undefined);
  assert.deepEqual((await fresh().snapshot()).registry, { choice: 'npmjs', url: npmRegistries.npmjs });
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
