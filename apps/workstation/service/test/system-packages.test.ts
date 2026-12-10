// carries: apps/workstation/service/system-packages.ts
// 开发环境 › 系统软件包 against fake apt-get, dpkg and dpkg-query (shell scripts that keep what they did in their
// directory): a root host installs and records, a rebuilt container lists what is missing and the start reinstalls it
// once in the background, an offline update fails with the page's sentence, names are checked, a host not running as
// root or not inside the host container installs nothing; what a terminal or an agent installed with apt (the
// container's apt history, the host's own jobs left out) and the list lacks is offered, and 加入清单 records it.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../http.ts';
import { createSystemPackages, defaultAptPackages, listFile, readMirrorChoice } from '../system-packages.ts';
import type { SystemPackagesView } from '../system-packages.ts';

const linux = { skip: process.platform !== 'linux' && 'needs Linux (unix sockets, sh)', timeout: 30_000 };
const verify = () => {};

/** Fake apt-get, dpkg and dpkg-query in `dir`; they read and write files there (installed, offline, stall, unknown, calls). */
function fakeTools(dir: string) {
  const at = (name: string) => join(dir, name);
  writeFileSync(at('installed'), '');
  writeFileSync(at('calls'), '');
  writeFileSync(at('apt-get'), `#!/bin/sh
D='${dir}'
printf 'apt-get %s\\n' "$*" >> "$D/calls"
for a in "$@"; do case "$a" in Dir::Etc::SourceList=*) cp "\${a#Dir::Etc::SourceList=}" "$D/sources.list";; esac; done
printf 'env %s\\n' "$(env | cut -d= -f1 | sort | tr '\\n' ' ')" >> "$D/calls"
case " $* " in
  *" update "*)
    if [ -e "$D/stall" ]; then sleep 30; fi
    if [ -e "$D/offline" ]; then
      echo "E: Failed to fetch https://mirrors.ustc.edu.cn/ubuntu/dists/noble/InRelease  Temporary failure resolving 'mirrors.ustc.edu.cn'" >&2
      exit 100
    fi
    echo 'Fetched 1024 B in 0s'; exit 0;;
esac
seen=0
for a in "$@"; do
  if [ "$seen" = 1 ]; then
    if grep -qx "$a" "$D/unknown" 2>/dev/null; then echo "E: Unable to locate package $a" >&2; exit 100; fi
  elif [ "$a" = -- ]; then seen=1; fi
done
while [ -e "$D/hold-install" ]; do sleep 0.02; done
seen=0
for a in "$@"; do
  if [ "$seen" = 1 ]; then echo "$a" >> "$D/installed"; echo "Setting up $a (1.0) ..."; elif [ "$a" = -- ]; then seen=1; fi
done
exit 0
`);
  writeFileSync(at('dpkg'), `#!/bin/sh\nprintf 'dpkg %s\\n' "$*" >> '${dir}/calls'\nexit 0\n`);
  writeFileSync(at('dpkg-query'), `#!/bin/sh
D='${dir}'
if rm "$D/hold-query" 2>/dev/null; then while [ ! -e "$D/release-query" ]; do sleep 0.02; done; fi
missing=0
shift; shift
for name in "$@"; do
  if grep -qx "$name" "$D/installed" "$D/image" "$D/defaults" 2>/dev/null; then printf '%s|ii |1.0\\n' "$name"
  else echo "dpkg-query: no packages found matching $name" >&2; missing=1; fi
done
exit $missing
`);
  // apt-mark showmanual: the names a fixture's `manual` file lists (what apt marked as asked for, not as a dependency).
  writeFileSync(at('apt-mark'), `#!/bin/sh\n[ "$1" = showmanual ] || exit 2\ncat '${dir}/manual' 2>/dev/null\nexit 0\n`);
  for (const name of ['apt-get', 'dpkg', 'dpkg-query', 'apt-mark']) chmodSync(at(name), 0o755);
  return {
    bin: { aptGet: at('apt-get'), dpkg: at('dpkg'), dpkgQuery: at('dpkg-query'), aptMark: at('apt-mark') },
    calls: () => readFileSync(at('calls'), 'utf8').split('\n').filter(Boolean),
    installed: () => readFileSync(at('installed'), 'utf8').split('\n').filter(Boolean),
    sources: () => readFileSync(at('sources.list'), 'utf8'),
    set: (name: 'offline' | 'stall' | 'unknown' | 'image' | 'manual' | 'defaults' | 'hold-install' | 'hold-query' | 'release-query',
      content = '') => writeFileSync(at(name), content),
    clear: (name: 'offline' | 'stall' | 'hold-install') => rm(at(name), { force: true }),
    wipe: () => writeFileSync(at('installed'), ''),
  };
}

/**
 * `defaults`: whether the image already has the default list's apt part (as a host past its first start), so a case
 * about the owner's list sees only that; `workspaces` the enabled workspaces, `gh` gh's installer.
 */
async function fixture(t: TestContext, { uid = 0, supervised = true, list, arch = 'x64', ubuntu = true, mirror, defaults = true, workspaces, gh }:
  { uid?: number; supervised?: boolean; list?: object; arch?: string; ubuntu?: boolean; mirror?: 'official' | 'china'; defaults?: boolean;
    workspaces?: () => string[]; gh?: { ensureGh: () => Promise<{ ready: boolean; error?: string }> } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-system-packages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const tools = join(root, 'tools');
  await mkdir(join(state, 'components'), { recursive: true });
  await mkdir(tools);
  const bootstrap = join(root, 'bundle.mjs');
  await writeFile(bootstrap, '');
  if (supervised) {
    const server = createServer();
    server.listen(join(state, 'components', 'control.sock'));
    await once(server, 'listening');
    t.after(() => new Promise<void>(done => server.close(() => done())));
  }
  const osRelease = join(root, 'os-release');
  await writeFile(osRelease, ubuntu ? 'NAME="Ubuntu"\nID=ubuntu\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n' : 'ID=alpine\n');
  const keyring = join(root, 'ubuntu-archive-keyring.gpg');
  await writeFile(keyring, '');
  if (list) await writeFile(join(state, listFile), `${JSON.stringify(list)}\n`);
  if (mirror) await writeFile(join(state, 'host-env.json'), `${JSON.stringify({ mirror })}\n`);
  const fake = fakeTools(tools);
  if (defaults) fake.set('defaults', defaultAptPackages.noble!.join('\n'));
  const aptLog = join(root, 'apt-log');
  mkdirSync(aptLog);
  const packages = createSystemPackages({ state, bootstrap, uid, platform: 'linux', arch, osRelease, keyring, bin: fake.bin, aptLog,
    env: { PATH: '/usr/bin:/bin', HOME: '/root', HTTPS_PROXY: 'http://proxy.test:3128', PF_STATION_PASSWORD: 'secret',
      ANTHROPIC_API_KEY: 'sk-test' }, tmp: root, ...(workspaces ? { workspaces } : {}), ...(gh ? { gh } : {}) });
  t.after(() => packages.close());
  return { root, state, fake, packages, aptLog };
}

async function until(read: () => Promise<SystemPackagesView>, done: (view: SystemPackagesView) => boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const view = await read();
    if (done(view)) return view;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(view)}`);
    await delay(25);
  }
}

async function refused(promise: Promise<unknown>): Promise<HttpError> {
  try { await promise; } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error;
  }
  throw new Error('not refused');
}

/** The view's rows other than the default list's, in the shape of the owner's list. */
const listed = (view: SystemPackagesView) => view.packages.filter(row => row.source !== 'default')
  .map(({ source: _source, repos: _repos, ...row }) => row);
const settled = (view: SystemPackagesView) => view.job !== undefined && view.job.state !== 'running';
const savedList = (state: string) => JSON.parse(readFileSync(join(state, listFile), 'utf8'));

// A view reads the list, then asks dpkg; a job that ends in between must not show as done beside the rows from before it.
test('a job that ends while a view asks dpkg shows as done only in a view that reads the list after it', linux, async t => {
  const { fake, packages } = await fixture(t);
  fake.set('hold-install');
  await packages.act({ action: 'install', names: ['gfortran'] }, verify);
  // the next dpkg-query, this view's, waits until the job has ended
  fake.set('hold-query');
  const during = packages.view();
  await fake.clear('hold-install');
  const done = await until(() => packages.view(), settled);
  assert.equal(done.job?.state, 'done', JSON.stringify(done.job));
  assert.deepEqual(listed(done), [{ name: 'gfortran', installed: true, version: '1.0' }]);
  fake.set('release-query');
  const early = await during;
  assert.equal(early.job?.state, 'running', JSON.stringify(early.job));
  assert.deepEqual(listed(early), []);
});

test('a root host installs the names a page gives with apt-get, then records the names (not their dependencies)', linux, async t => {
  const { state, fake, packages } = await fixture(t);
  const empty = await packages.view();
  assert.deepEqual([empty.support, empty.auto, empty.mirror, listed(empty), empty.missing, empty.job],
    ['ok', true, 'china', [], [], undefined]);
  const started = await packages.act({ action: 'install', names: ['gfortran', 'libssl-dev'] }, verify);
  assert.deepEqual([started.job?.state, started.job?.action, started.job?.trigger, started.job?.names],
    ['running', 'install', 'page', ['gfortran', 'libssl-dev']]);
  const done = await until(() => packages.view(), settled);
  assert.equal(done.job?.state, 'done', JSON.stringify(done.job));
  assert.deepEqual(listed(done), [{ name: 'gfortran', installed: true, version: '1.0' },
    { name: 'libssl-dev', installed: true, version: '1.0' }]);
  assert.deepEqual(done.missing, []);
  assert.ok(done.job?.log.includes('Setting up libssl-dev (1.0) ...'), JSON.stringify(done.job?.log));
  assert.deepEqual(savedList(state), { schema: 1, auto: true, packages: ['gfortran', 'libssl-dev'] });
  // dpkg repairs an interrupted run first, then apt-get update fails on any fetch error, then install after `--`.
  const calls = fake.calls().filter(line => !line.startsWith('env '));
  assert.equal(calls[0], 'dpkg --configure -a');
  assert.match(calls[1], /^apt-get -o Dir::Etc::SourceList=\S+ -o Dir::Etc::SourceParts=\S+ update --error-on=any$/);
  assert.match(calls[2], /^apt-get -o Dir::Etc::SourceList=\S+ -o Dir::Etc::SourceParts=\S+ install -y --no-install-recommends -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold -- gfortran libssl-dev$/);
  assert.equal(calls.length, 3);
  // The sources the station writes: 国内镜像 (host-env.json's default) for amd64, three suites, Ubuntu's keyring.
  const sources = fake.sources();
  for (const suite of ['noble', 'noble-updates', 'noble-security']) {
    assert.match(sources, new RegExp(`^deb \\[signed-by=\\S+ubuntu-archive-keyring\\.gpg\\] https://mirrors\\.ustc\\.edu\\.cn/ubuntu ${suite} main restricted universe multiverse$`, 'm'));
  }
  // apt-get gets a fixed environment and the proxy; no service secret.
  const env = fake.calls().find(line => line.startsWith('env '))!;
  assert.match(env, /\bDEBIAN_FRONTEND\b/);
  assert.match(env, /\bHTTPS_PROXY\b/);
  assert.doesNotMatch(env, /PF_STATION_PASSWORD|ANTHROPIC_API_KEY/);
  // The sources list was a scratch file: gone after the job.
  assert.equal(existsSync(calls[1].split(' ')[2].slice('Dir::Etc::SourceList='.length)), false);
  // A name already on the list is not listed twice.
  await packages.act({ action: 'install', names: ['libssl-dev', 'pkg-config'] }, verify);
  await until(() => packages.view(), view => settled(view) && view.job?.names.includes('pkg-config') === true);
  assert.deepEqual(savedList(state).packages, ['gfortran', 'libssl-dev', 'pkg-config']);
  assert.equal(packages.busy, false);
});

test('official sources: archive and security for amd64, ports for arm64', linux, async t => {
  const amd = await fixture(t, { mirror: 'official' });
  await amd.packages.act({ action: 'install', names: ['make'] }, verify);
  await until(() => amd.packages.view(), settled);
  assert.match(amd.fake.sources(), /^deb \[signed-by=\S+\] http:\/\/archive\.ubuntu\.com\/ubuntu noble main restricted universe multiverse$/m);
  assert.match(amd.fake.sources(), /^deb \[signed-by=\S+\] http:\/\/archive\.ubuntu\.com\/ubuntu noble-updates main/m);
  assert.match(amd.fake.sources(), /^deb \[signed-by=\S+\] http:\/\/security\.ubuntu\.com\/ubuntu noble-security main/m);
  const arm = await fixture(t, { mirror: 'official', arch: 'arm64' });
  await arm.packages.act({ action: 'install', names: ['make'] }, verify);
  await until(() => arm.packages.view(), settled);
  assert.equal(arm.fake.sources().match(/http:\/\/ports\.ubuntu\.com\/ubuntu-ports noble/g)?.length, 3);
  const armChina = await fixture(t, { arch: 'arm64' });
  await armChina.packages.act({ action: 'install', names: ['make'] }, verify);
  await until(() => armChina.packages.view(), settled);
  assert.equal(armChina.fake.sources().match(/https:\/\/mirrors\.ustc\.edu\.cn\/ubuntu-ports noble/g)?.length, 3);
});

test('下载源: {action:mirror} keeps the choice in host-env.json (0600, atomically), the next job\'s sources follow it; a bad value is refused', linux, async t => {
  const { state, fake, packages } = await fixture(t);
  assert.equal((await packages.view()).mirror, 'china');
  const chosen = await packages.act({ action: 'mirror', mirror: 'official' }, verify);
  assert.equal(chosen.mirror, 'official');
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'host-env.json'), 'utf8')), { mirror: 'official' });
  assert.equal(statSync(join(state, 'host-env.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(state).filter(name => name.startsWith('host-env.json.')), []);
  await packages.act({ action: 'install', names: ['make'] }, verify);
  await until(() => packages.view(), settled);
  assert.match(fake.sources(), /http:\/\/archive\.ubuntu\.com\/ubuntu noble /);
  assert.equal((await refused(packages.act({ action: 'mirror', mirror: 'elsewhere' }, verify))).status, 400);
  assert.equal((await refused(packages.act({ action: 'mirror' }, verify))).status, 400);
  assert.equal((await packages.act({ action: 'mirror', mirror: 'china' }, verify)).mirror, 'china');
  assert.equal(readMirrorChoice(state), 'china');
});

test('a rebuilt container lists what is missing; the start reinstalls it once in the background, and 全部重装 does the same', linux, async t => {
  const { state, fake, packages } = await fixture(t, { list: { schema: 1, auto: true, packages: ['gfortran', 'jq'] } });
  fake.set('image', 'jq\n');
  const before = await packages.view();
  assert.deepEqual(before.missing, ['gfortran']);
  assert.deepEqual(listed(before).map(row => [row.name, row.installed]), [['gfortran', false], ['jq', true]]);
  packages.startup();
  const reinstalled = await until(() => packages.view(), settled);
  assert.deepEqual([reinstalled.job?.state, reinstalled.job?.action, reinstalled.job?.trigger, reinstalled.job?.names],
    ['done', 'reinstall', 'start', ['gfortran']]);
  assert.deepEqual(reinstalled.missing, []);
  assert.equal(reinstalled.startup?.state, 'done');
  // Once per station: a second call does nothing.
  const installs = fake.calls().filter(line => / install /.test(line)).length;
  packages.startup();
  await delay(100);
  assert.equal(fake.calls().filter(line => / install /.test(line)).length, installs);
  // The list keeps what the page asked for; a reinstall adds nothing.
  assert.deepEqual(savedList(state).packages, ['gfortran', 'jq']);
  // 全部重装 after another rebuild; with nothing missing it runs nothing.
  fake.wipe();
  const again = await packages.act({ action: 'reinstall' }, verify);
  assert.deepEqual([again.job?.trigger, again.job?.names], ['page', ['gfortran']]);
  await until(() => packages.view(), view => settled(view) && view.missing.length === 0);
  const count = fake.calls().length;
  const nothing = await packages.act({ action: 'reinstall' }, verify);
  assert.equal(nothing.job?.trigger, 'page');
  assert.equal(fake.calls().length, count);
});

test('station starts before the supervisor opens control.sock: waits, installs once and reports completion', linux, async t => {
  const { state, fake, packages } = await fixture(t, { supervised: false,
    list: { schema: 1, auto: true, packages: ['jq'] } });
  packages.startup();
  const waiting = await packages.view();
  assert.deepEqual([waiting.support, waiting.startup?.state, waiting.startup?.reason, waiting.job],
    ['unsupported', 'waiting', 'supervisor-pending', undefined]);
  assert.equal(fake.calls().length, 0);
  packages.startup();
  await delay(1100);
  assert.equal(fake.calls().length, 0);
  const server = createServer();
  server.listen(join(state, 'components', 'control.sock'));
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const done = await until(() => packages.view(), view => view.startup?.state === 'done');
  assert.deepEqual([done.support, done.job?.trigger, done.job?.state, done.missing], ['ok', 'start', 'done', []]);
  packages.startup();
  await delay(1100);
  assert.equal(fake.calls().filter(line => / install /.test(line)).length, 1);
});

test('startup reports why no automatic install ran and does not install on unsupported hosts', linux, async t => {
  for (const options of [
    { list: { auto: false, packages: ['jq'] }, reason: 'auto-off' },
    // On Ubuntu the default list is never empty: an empty owner's list with the defaults present is all installed.
    { list: { auto: true, packages: [] }, reason: 'already-installed' },
    { list: { auto: true, packages: [] }, ubuntu: false, reason: 'empty-list' },
    { list: { auto: true, packages: ['jq'] }, uid: 1000, reason: 'not-root' },
    { list: { auto: true, packages: ['jq'] }, ubuntu: false, reason: 'not-ubuntu' },
  ]) {
    const { packages, fake } = await fixture(t, options);
    packages.startup();
    const view = await until(() => packages.view(), value => value.startup?.state === 'skipped');
    assert.equal(view.startup?.reason, options.reason);
    assert.equal(view.startup?.message !== undefined, true);
    assert.equal(fake.calls().some(line => / install /.test(line)), false);
  }
  const absent = await fixture(t, { supervised: false, list: { auto: true, packages: ['jq'] } });
  await rm(join(absent.root, 'bundle.mjs'));
  absent.packages.startup();
  assert.equal((await until(() => absent.packages.view(), view => view.startup?.state === 'skipped')).startup?.reason, 'not-supervised');
});

test('the start does nothing with the switch off, an empty list or nothing missing', linux, async t => {
  const off = await fixture(t, { list: { schema: 1, auto: false, packages: ['jq'] } });
  off.packages.startup();
  const empty = await fixture(t);
  empty.packages.startup();
  const present = await fixture(t, { list: { schema: 1, auto: true, packages: ['jq'] } });
  present.fake.set('image', 'jq\n');
  present.packages.startup();
  await delay(200);
  for (const run of [off, empty, present]) {
    assert.deepEqual(run.fake.calls().filter(line => !line.startsWith('env ') && !line.startsWith('dpkg-query')), []);
    assert.equal((await run.packages.view()).job, undefined);
  }
  assert.equal((await off.packages.view()).auto, false);
});

test('startup skips an unreadable dpkg verdict rather than treating every package as missing', linux, async t => {
  const { root, fake, packages } = await fixture(t, { list: { auto: true, packages: ['jq'] } });
  await rm(join(root, 'tools', 'dpkg-query'));
  packages.startup();
  const view = await until(() => packages.view(), value => value.startup?.state === 'skipped');
  assert.equal(view.startup?.reason, 'query-failed');
  assert.equal(view.job, undefined);
  assert.equal(fake.calls().some(line => / install /.test(line)), false);
});

test('offline: the update fails (--error-on=any) with the page\'s sentence, nothing is installed and the start does not retry', linux, async t => {
  const { fake, packages } = await fixture(t, { list: { schema: 1, auto: true, packages: ['gfortran'] } });
  fake.set('offline');
  packages.startup();
  const failed = await until(() => packages.view(), settled);
  assert.equal(failed.job?.state, 'failed');
  assert.equal((await until(() => packages.view(), view => view.startup?.state === 'failed')).startup?.state, 'failed');
  assert.equal(failed.job?.step, 'update');
  assert.equal(failed.job?.error, '主机解析不了 mirrors.ustc.edu.cn 的地址（DNS），没能更新 Ubuntu 软件源。请检查主机网络或代理后重试。');
  assert.match(failed.job?.detail ?? '', /Temporary failure resolving 'mirrors\.ustc\.edu\.cn'/);
  assert.deepEqual(failed.missing, ['gfortran']);
  assert.equal(fake.calls().filter(line => / update /.test(line)).length, 1);
  assert.equal(fake.calls().some(line => / install /.test(line)), false);
  packages.startup();
  await delay(100);
  assert.equal(fake.calls().filter(line => / update /.test(line)).length, 1);
  // The last job's failure stays until the next job.
  await delay(50);
  assert.equal((await packages.view()).job?.state, 'failed');
});

test('names: options, versions, paths, capitals, an empty or too long list and extra keys are 400; an unknown package is the page\'s sentence', linux, async t => {
  const { state, fake, packages } = await fixture(t);
  for (const names of [['--version'], ['-y'], ['gcc=13'], ['gcc/noble'], ['./x.deb'], ['Gcc'], ['g'], [], ['a'.repeat(65)],
    Array.from({ length: 33 }, (_, i) => `p${i}x`), 'gcc', [1]]) {
    const refusal = await refused(packages.act({ action: 'install', names }, verify));
    assert.equal(refusal.status, 400, JSON.stringify(names));
  }
  assert.equal((await refused(packages.act({ action: 'install', names: ['gcc'], extra: 1 }, verify))).status, 400);
  assert.equal((await refused(packages.act({ action: 'nope' }, verify))).status, 400);
  assert.equal((await refused(packages.act({ action: 'auto', on: 'yes' }, verify))).status, 400);
  assert.deepEqual(fake.calls(), []);
  fake.set('unknown', 'nosuch-pkg\n');
  await packages.act({ action: 'install', names: ['make', 'nosuch-pkg'] }, verify);
  const failed = await until(() => packages.view(), settled);
  assert.deepEqual([failed.job?.state, failed.job?.step, failed.job?.error], ['failed', 'install', 'Ubuntu 软件源里没有 nosuch-pkg。']);
  assert.equal(existsSync(join(state, listFile)), false);
});

test('a host that does not run as root lists its packages but installs nothing, and says how to switch', linux, async t => {
  const { fake, packages } = await fixture(t, { uid: 1000, list: { schema: 1, auto: true, packages: ['jq'] } });
  const view = await packages.view();
  assert.deepEqual([view.support, view.reason, view.missing], ['not-root', 'not-root', ['jq']]);
  assert.match(view.message ?? '', /^装系统软件包需要以 root 运行的主机。/);
  assert.match(view.message ?? '', /--upgrade/);
  for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.ok(!view.message?.includes(word), word);
  for (const input of [{ action: 'install', names: ['jq'] }, { action: 'reinstall' }]) {
    const refusal = await refused(packages.act(input, verify));
    assert.deepEqual([refusal.status, refusal.extra.code], [409, 'not-root']);
  }
  packages.startup();
  await delay(100);
  assert.deepEqual(fake.calls().filter(line => !line.startsWith('dpkg-query')), []);
  // The list itself may still be edited.
  const forgot = await packages.act({ action: 'forget', name: 'jq' }, verify);
  assert.deepEqual(listed(forgot), []);
});

test('outside the host container, or on a system that is not Ubuntu, nothing is run', linux, async t => {
  const outside = await fixture(t, { supervised: false });
  const view = await outside.packages.view();
  assert.deepEqual([view.support, view.reason], ['unsupported', 'not-supervised']);
  assert.equal((await refused(outside.packages.act({ action: 'install', names: ['jq'] }, verify))).extra.code, 'not-supervised');
  const alpine = await fixture(t, { ubuntu: false });
  assert.deepEqual([(await alpine.packages.view()).support, (await alpine.packages.view()).reason], ['unsupported', 'not-ubuntu']);
  for (const run of [outside, alpine]) assert.deepEqual(run.fake.calls(), []);
});

test('cancel stops apt-get; one job at a time; forget and the switch edit the list', linux, async t => {
  const { state, fake, packages } = await fixture(t, { list: { schema: 1, auto: true, packages: ['jq', 'make'] } });
  fake.set('stall');
  await packages.act({ action: 'install', names: ['curl'] }, verify);
  await until(() => packages.view(), view => view.job?.step === 'update');
  assert.equal(packages.busy, true);
  assert.deepEqual((await refused(packages.act({ action: 'reinstall' }, verify))).extra.code, 'operation-in-progress');
  assert.deepEqual((await refused(packages.act({ action: 'forget', name: 'jq' }, verify))).extra.code, 'operation-in-progress');
  const cancelled = await packages.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.job?.state, 'cancelled');
  assert.equal(packages.busy, false);
  assert.deepEqual(savedList(state).packages, ['jq', 'make']);
  assert.deepEqual((await refused(packages.act({ action: 'cancel' }, verify))).extra.code, 'no-job');
  await fake.clear('stall');
  const forgot = await packages.act({ action: 'forget', name: 'jq' }, verify);
  assert.deepEqual(listed(forgot).map(row => row.name), ['make']);
  const off = await packages.act({ action: 'auto', on: false }, verify);
  assert.equal(off.auto, false);
  assert.deepEqual(savedList(state), { schema: 1, auto: false, packages: ['make'] });
  assert.equal((await refused(packages.act({ action: 'forget', name: 'nope' }, verify))).extra.code, 'not-listed');
});

test('an unreadable list counts as empty with the switch on, and is replaced by the next write', linux, async t => {
  const { state, packages } = await fixture(t);
  await writeFile(join(state, listFile), '{not json');
  const view = await packages.view();
  assert.deepEqual([listed(view), view.auto], [[], true]);
  await writeFile(join(state, listFile), JSON.stringify({ schema: 1, auto: true, packages: ['ok-name', '--bad', 'BAD', 7] }));
  assert.deepEqual(listed(await packages.view()).map(row => row.name), ['ok-name']);
  await packages.act({ action: 'auto', on: false }, verify);
  assert.deepEqual(savedList(state), { schema: 1, auto: false, packages: ['ok-name'] });
});

test('重建环境 asks dpkg about any names, and installs through the same job, resolved at its end, the list gaining them', linux, async t => {
  const { state, fake, packages } = await fixture(t, { list: { schema: 1, auto: true, packages: ['make'] } });
  fake.set('image', 'jq\n');
  const asked = await packages.inspect(['jq', 'zstd']);
  assert.equal(asked.support, 'ok');
  assert.deepEqual(asked.rows, [{ name: 'jq', installed: true, version: '1.0' }, { name: 'zstd', installed: false }]);
  const job = await packages.install(['zstd', 'rsync']);
  assert.equal(job.state, 'done', JSON.stringify(job));
  assert.deepEqual(job.names, ['zstd', 'rsync']);
  assert.deepEqual(savedList(state).packages, ['make', 'zstd', 'rsync']);
  // A failed install resolves with the page's sentence; a busy station is refused as the page is.
  fake.set('unknown', 'nosuch\n');
  const failed = await packages.install(['nosuch']);
  assert.deepEqual([failed.state, failed.error], ['failed', 'Ubuntu 软件源里没有 nosuch。']);
  fake.set('stall');
  await packages.act({ action: 'install', names: ['curl'] }, verify);
  const busy = await refused(packages.install(['wget']));
  assert.equal(busy.status, 409);
  await packages.act({ action: 'cancel' }, verify);
  // The rebuild's cancel stops the job its install started, as the page's 取消 would.
  fake.set('stall');
  const cancel = new AbortController();
  const held = packages.install(['tmux'], cancel.signal);
  await delay(200);
  cancel.abort();
  assert.equal((await held).state, 'cancelled');
  // A host that does not install says why, with the same sentence.
  const user = await fixture(t, { uid: 1000 });
  const notRoot = await user.packages.inspect(['jq']);
  assert.equal(notRoot.support, 'not-root');
  assert.match(notRoot.message ?? '', /root/);
  assert.equal((await refused(user.packages.install(['jq']))).status, 409);
});

/** One entry of apt's history.log. */
const entry = (commandline: string, lines: string) =>
  `\nStart-Date: 2026-12-06  10:00:00\nCommandline: ${commandline}\nRequested-By: someone (1000)\n${lines}\nEnd-Date: 2026-12-06  10:00:05\n`;

test('what a terminal or an agent installed with apt and the list lacks is offered; 加入清单 records it without apt', linux, async t => {
  const { fake, packages, aptLog, state } = await fixture(t, { list: { schema: 1, auto: true, packages: ['jq'] } });
  // The image's own installs left no history (its build removes /var/log/apt); everything here came after.
  writeFileSync(join(aptLog, 'history.log.1.gz'), gzipSync(entry('apt install net-tools redis-server',
    'Install: net-tools:amd64 (2.10-0.1ubuntu4.4), redis-server:amd64 (5:7.0.15-1), liblzf1:amd64 (3.6-4, automatic)') +
    entry('apt-get install -y gone', 'Install: gone:amd64 (1.0)')));
  writeFileSync(join(aptLog, 'history.log'),
    entry('apt-get -o Dir::Etc::SourceList=/tmp/pf-apt-RZARM0/sources.list -o Dir::Etc::SourceParts=/tmp/pf-apt-RZARM0/none install -y --no-install-recommends -- jq zstd',
      'Install: jq:amd64 (1.7.1), zstd:amd64 (1.5.5)') +
    entry('apt-get remove -y gone', 'Remove: gone:amd64 (1.0)') +
    entry('apt purge -y redis-server', 'Purge: redis-server:amd64 (5:7.0.15-1)') +
    entry('apt-get install -y --no-install-recommends shellcheck jq', 'Install: shellcheck:amd64 (0.9.0-1)\nUpgrade: jq:amd64 (1.7, 1.7.1)') +
    entry('apt install manual-gone', 'Install: manual-gone:amd64 (1.0)'));
  // still asked for: net-tools, shellcheck, jq (the list's), zstd (forgotten from the list, the host's own install).
  fake.set('manual', 'net-tools\nshellcheck\njq\nzstd\ncoreutils\n');
  const view = await packages.view();
  assert.deepEqual(view.unlisted, ['net-tools', 'shellcheck']);
  const adopted = await packages.act({ action: 'adopt', names: ['shellcheck'] }, verify);
  assert.deepEqual(listed(adopted).map(row => row.name), ['jq', 'shellcheck']);
  assert.deepEqual(adopted.unlisted, ['net-tools']);
  assert.deepEqual(JSON.parse(readFileSync(join(state, listFile), 'utf8')), { schema: 1, auto: true, packages: ['jq', 'shellcheck'] });
  assert.equal(fake.calls().filter(call => call.startsWith('apt-get')).length, 0);
  // Only what is offered: a name the history does not show, or one already listed, is refused; no name is a 400.
  assert.deepEqual((await refused(packages.act({ action: 'adopt', names: ['coreutils'] }, verify))).extra.code, 'not-unlisted');
  assert.deepEqual((await refused(packages.act({ action: 'adopt', names: ['jq'] }, verify))).extra.code, 'not-unlisted');
  assert.equal((await refused(packages.act({ action: 'adopt', names: [] }, verify))).status, 400);
  assert.equal((await refused(packages.act({ action: 'adopt', names: ['-x'] }, verify))).status, 400);
  const last = await packages.act({ action: 'adopt', names: ['net-tools'] }, verify);
  assert.equal(last.unlisted, undefined);
});

test('a host that does not run as root is offered nothing (it could not reinstall), and no history is no offer', linux, async t => {
  const plain = await fixture(t, { uid: 1000 });
  writeFileSync(join(plain.aptLog, 'history.log'), entry('apt install net-tools', 'Install: net-tools:amd64 (2.10)'));
  plain.fake.set('manual', 'net-tools\n');
  assert.equal((await plain.packages.view()).unlisted, undefined);
  assert.deepEqual((await refused(plain.packages.act({ action: 'adopt', names: ['net-tools'] }, verify))).extra.code, 'not-root');
  const empty = await fixture(t);
  empty.fake.set('manual', 'net-tools\n');
  assert.equal((await empty.packages.view()).unlisted, undefined);
});

test('the default list, the owner\'s list and the repositories\' declarations install together after the start; each row says where it comes from', linux, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-system-packages-ws-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(join(workspace, '.repo', 'app', '.polyforge'), { recursive: true });
  await writeFile(join(workspace, '.repo', 'app', '.polyforge', 'environment.json'),
    JSON.stringify({ format: 'pf-environment/1', systemPackages: ['protobuf-compiler', 'jq'] }));
  await mkdir(join(workspace, '.repo', 'broken', '.polyforge'), { recursive: true });
  await writeFile(join(workspace, '.repo', 'broken', '.polyforge', 'environment.json'), '{ not json');
  await mkdir(join(workspace, '.repo', 'plain'), { recursive: true });
  const ensured: string[] = [];
  const { packages, fake, state } = await fixture(t, { defaults: false, list: { auto: true, packages: ['jq'] }, workspaces: () => [workspace],
    gh: { ensureGh: async () => { ensured.push('gh'); return { ready: true }; } } });
  const before = await packages.view();
  const defaults = defaultAptPackages.noble!;
  assert.deepEqual(before.packages.map(row => [row.name, row.source, row.repos]), [...defaults.map(name => [name, 'default', undefined]),
    ['jq', 'list', ['work/app']], ['protobuf-compiler', 'repo', ['work/app']]]);
  assert.deepEqual(before.declared, [{ repo: 'work/app', names: ['protobuf-compiler', 'jq'] },
    { repo: 'work/broken', error: '.polyforge/environment.json 不是有效的 JSON。' }]);
  // Until the default list is there the engine waits: 「组件未装好」, with what is missing.
  assert.equal(before.components?.missing.join(' '), defaults.join(' '));
  assert.equal(await packages.components(), `组件未装好：缺 ${defaults.join('、')}（去健康检查安装）。`);
  let ended = 0;
  packages.onSettled(() => { ended += 1; });
  packages.startup();
  const done = await until(() => packages.view(), view => settled(view) && view.gh !== undefined);
  assert.deepEqual([done.job?.trigger, done.job?.state, done.missing, done.components, done.gh], ['start', 'done', [], undefined, { ready: true }]);
  // One apt job for the whole union, the owner's list unchanged (nothing written for a reinstall).
  const install = fake.calls().filter(line => / install /.test(line));
  assert.equal(install.length, 1);
  assert.match(install[0]!, new RegExp(`-- ${[...defaults, 'jq', 'protobuf-compiler'].join(' ')}$`));
  assert.deepEqual(savedList(state).packages, ['jq']);
  assert.equal(await packages.components(), undefined);
  assert.deepEqual([ended, ensured], [1, ['gh']]);
});

test('offline first start: the defaults cannot be installed, the engine is told 「组件未装好」 with the failure, and 全部重装 retries', linux, async t => {
  const { packages, fake } = await fixture(t, { defaults: false, list: { auto: true, packages: [] },
    gh: { ensureGh: async () => ({ ready: false, error: 'gh 没有装好。' }) } });
  t.mock.method(console, 'error', () => {});
  fake.set('offline');
  packages.startup();
  const failed = await until(() => packages.view(), view => settled(view) && view.gh !== undefined);
  assert.equal(failed.job?.state, 'failed');
  assert.match(await packages.components() ?? '', /^组件未装好：缺 git、.*（安装失败：主机解析不了 mirrors\.ustc\.edu\.cn 的地址（DNS）.*，去健康检查重试）。$/);
  assert.deepEqual(failed.gh, { ready: false, error: 'gh 没有装好。' });
  await fake.clear('offline');
  await packages.act({ action: 'reinstall' }, verify);
  const retried = await until(() => packages.view(), view => settled(view) && view.job?.trigger === 'page');
  assert.deepEqual([retried.job?.state, retried.missing, retried.components], ['done', [], undefined]);
  assert.equal(await packages.components(), undefined);
});

test('the gate holds before the launcher opens its control socket, and never where this station installs nothing', linux, async t => {
  const early = await fixture(t, { defaults: false, supervised: false });
  assert.match(await early.packages.components() ?? '', /^组件未装好：缺 git、/);
  const user = await fixture(t, { defaults: false, uid: 1000 });
  assert.equal(await user.packages.components(), undefined);
  const outside = await fixture(t, { defaults: false, supervised: false });
  await rm(join(outside.root, 'bundle.mjs'));
  assert.equal(await outside.packages.components(), undefined);
});
