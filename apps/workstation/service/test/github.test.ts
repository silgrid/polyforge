// carries: apps/workstation/service/github.ts apps/workstation/service/station.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Adapter } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { createGitHub } from '../github.ts';
import type { GitHubTimeouts } from '../github.ts';
import { HttpError } from '../http.ts';
import { createStation } from '../station.ts';
import { later } from './fixtures/teardown.ts';
import { ghRelease } from './github-fixture.ts';

const fakeGh = fileURLToPath(new URL('./fixtures/gh-fake.sh', import.meta.url));
type Status = Awaited<ReturnType<ReturnType<typeof createGitHub>['status']>>;

async function fixture(t: TestContext, { timeouts = {}, stationIssue }: { timeouts?: Partial<GitHubTimeouts>; stationIssue?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(state), mkdir(workspace)]);
  const release = ghRelease(fakeGh);
  const make = () => createGitHub({ state, workspace, home, env: {}, request: release.request, platform: 'linux', arch: 'x64',
    stationIssue, timeouts: { stallMs: 1000, codeWaitMs: 5000, ...timeouts } });
  const github = make();
  later(t, () => rm(root, { recursive: true, force: true }));
  later(t, () => github.close());
  // the fake gh polls for these files and reads them at once (deny, approve): written aside and renamed into place, so
  // it never sees one that exists but is still empty
  const ctl = async (name: string, value = '') => {
    const aside = join(home, `.fake-gh-${name}.tmp`);
    await writeFile(aside, value);
    await rename(aside, join(home, '.fake-gh', name));
  };
  const calls = async () => (await readFile(join(home, '.fake-gh', 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);
  await mkdir(join(home, '.fake-gh'));
  return { root, home, state, github, release, make, ctl, calls, gh: join(home, '.local', 'bin', 'gh') };
}

async function preinstall(home: string) {
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await copyFile(fakeGh, join(home, '.local', 'bin', 'gh'));
  await chmod(join(home, '.local', 'bin', 'gh'), 0o755);
}

async function until(read: () => Promise<Status>, done: (status: Status) => boolean, what = 'the expected state'): Promise<Status> {
  let last: Status | undefined;
  for (let attempt = 0; attempt < 400; attempt++) {
    last = await read();
    if (done(last)) return last;
    await delay(25);
  }
  throw new Error(`GitHub status never reached ${what}: ${JSON.stringify(last)}`);
}

const ended = (status: Status) => status.job !== undefined && status.job.state !== 'running';
const verify = () => {};
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const scratch = (home: string) => readdirSync(join(home, '.local')).filter(name => name.startsWith('.pf-gh-'));

test('installs gh from the official release after checking its checksum', async t => {
  const { github, home, gh, release } = await fixture(t);
  const before = await github.status();
  assert.deepEqual(before.gh, { state: 'missing' });
  assert.equal(before.location, '~/.local/bin/gh');
  assert.equal(before.configDir, '~/.config/gh');
  assert.equal(before.account, undefined);
  const started = await github.act({ action: 'install' }, verify);
  assert.equal(started.job?.kind, 'install');
  assert.equal(started.job?.state, 'running');
  const done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'done', JSON.stringify(done.job));
  assert.deepEqual(done.gh, { state: 'ready', version: '2.106.0' });
  assert.deepEqual(done.account, { state: 'signed-out' });
  assert.deepEqual(done.job?.download, { received: release.size, total: release.size });
  accessSync(gh, constants.X_OK);
  assert.ok(statSync(gh).isFile());
  assert.deepEqual(scratch(home), []);
  assert.deepEqual(release.calls, [
    'https://github.com/cli/cli/releases/latest',
    'https://github.com/cli/cli/releases/download/v2.106.0/gh_2.106.0_checksums.txt',
    'https://github.com/cli/cli/releases/download/v2.106.0/gh_2.106.0_linux_amd64.tar.gz',
  ]);
  // Ready means there is nothing to install.
  const again = await github.act({ action: 'install' }, verify);
  assert.equal(again.job?.id, done.job?.id);
});

test('refuses a tarball whose checksum differs from the release checksums', async t => {
  const { github, home, gh, release } = await fixture(t);
  release.mode.corrupt = true;
  await github.act({ action: 'install' }, verify);
  const done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'failed');
  assert.equal(done.job?.error, 'gh_2.106.0_linux_amd64.tar.gz 与 GitHub 官方校验和不一致，已拒绝安装。');
  assert.match(done.job?.detail ?? '', new RegExp(`期望 sha256：0{64}\\n实际 sha256：${release.sha256}`));
  assert.equal(existsSync(gh), false);
  assert.deepEqual(scratch(home), []);
  assert.deepEqual(done.gh, { state: 'missing' });
});

test('says why a download failed: no network, a stalled transfer, a missing file', async t => {
  const { github, release } = await fixture(t);
  release.mode.offline = true;
  await github.act({ action: 'install' }, verify);
  let done = await until(() => github.status(), ended);
  assert.equal(done.job?.error, '查询 gh 的最新版本失败：主机解析不了 github.com 的地址（DNS）（ENOTFOUND）。请检查主机网络或代理后重试。');

  release.mode.offline = false;
  release.mode.hold = true;
  await github.act({ action: 'install' }, verify);
  done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'failed');
  assert.match(done.job?.error ?? '', /^下载 gh 已有 1 秒没有收到数据，已中止（已下载 0\.0 MB \/ 0\.\d MB）。请检查主机到 github\.com 的网络后重试。$/);

  release.mode.hold = false;
  release.mode.missing = true;
  await github.act({ action: 'install' }, verify);
  done = await until(() => github.status(), ended);
  assert.equal(done.job?.error, '下载 gh 失败：GitHub 返回 HTTP 404。');
});

test('reports download progress while installing and cancels the install', async t => {
  const { github, home, gh, release } = await fixture(t, { timeouts: { stallMs: 60_000 } });
  release.mode.hold = true;
  await github.act({ action: 'install' }, verify);
  const downloading = await until(() => github.status(), status => (status.job?.download?.received ?? 0) > 0, 'a download in progress');
  assert.equal(downloading.job?.step, 'download');
  assert.equal(downloading.job?.version, '2.106.0');
  assert.equal(downloading.job?.download?.total, release.size);
  assert.ok((downloading.job?.elapsedMs ?? -1) >= 0);
  await assert.rejects(github.act({ action: 'login' }, verify), (error: HttpError) => error.status === 409 && error.message === '正在安装 gh，装好后再登录。');
  const cancelled = await github.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.job?.state, 'cancelled');
  assert.equal(cancelled.job?.error, undefined);
  assert.equal(existsSync(gh), false);
  assert.deepEqual(scratch(home), []);
  await assert.rejects(github.act({ action: 'cancel' }, verify), (error: HttpError) => error.status === 409);
});

test('logs in with the device code, then sets up git and reports the account', async t => {
  const { github, home, ctl, calls, state } = await fixture(t);
  await preinstall(home);
  const started = await github.act({ action: 'login' }, verify);
  assert.equal(started.job?.kind, 'login');
  assert.equal(started.job?.step, 'authorize');
  assert.equal(started.job?.code, 'ABCD-1234');
  assert.equal(started.job?.url, 'https://github.com/login/device');
  assert.ok((started.job?.expiresInMs ?? 0) > 14 * 60_000);
  const pid = Number(await readFile(join(home, '.fake-gh', 'login.pid'), 'utf8'));
  assert.ok(alive(pid));
  assert.ok(existsSync(join(state, 'github-login.json')));
  // A second start is the same attempt.
  assert.equal((await github.act({ action: 'login' }, verify)).job?.id, started.job?.id);
  await ctl('approve', 'octocat');
  const done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'done', JSON.stringify(done.job));
  assert.equal(done.job?.code, undefined);
  assert.deepEqual(done.account, { state: 'signed-in', login: 'octocat', scopes: ['gist', 'read:org', 'repo', 'workflow'], gitProtocol: 'https', git: true });
  assert.equal(existsSync(join(state, 'github-login.json')), false);
  assert.match(readFileSync(join(home, '.gitconfig'), 'utf8'), /helper = !.*\/\.local\/bin\/gh auth git-credential/);
  const ran = await calls();
  assert.ok(ran.includes('auth login --hostname github.com --git-protocol https --web --insecure-storage'), ran.join('\n'));
  assert.ok(ran.includes('auth setup-git --hostname github.com'), ran.join('\n'));
});

test('installs gh first when a login starts without it', async t => {
  const { github, ctl, release } = await fixture(t);
  const started = await github.act({ action: 'login' }, verify);
  assert.equal(started.job?.kind, 'login');
  assert.notEqual(started.job?.step, 'authorize');
  const code = await until(() => github.status(), status => status.job?.code !== undefined, 'a device code');
  assert.equal(code.job?.version, '2.106.0');
  assert.deepEqual(code.gh, { state: 'ready', version: '2.106.0' });
  assert.equal(code.job?.download, undefined);
  assert.equal(release.calls.length, 3);
  await ctl('approve', 'octocat');
  const done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'done');
  assert.equal(done.account?.state, 'signed-in');
});

test('reports a refused login and a failed git setup, which a retry fixes', async t => {
  const { github, home, ctl } = await fixture(t);
  await preinstall(home);
  await github.act({ action: 'login' }, verify);
  await ctl('deny', 'error: access_denied: The user has denied your application access.');
  let done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'failed');
  assert.equal(done.job?.error, 'GitHub 登录没有完成（gh 退出码 1）：error: access_denied: The user has denied your application access。');
  assert.match(done.job?.detail ?? '', /命令：gh auth login --hostname github\.com/);
  assert.deepEqual(done.account, { state: 'signed-out' });
  assert.equal(github.busy, false, 'a refused login lets maintenance go');

  await rm(join(home, '.fake-gh', 'deny'));
  await ctl('setup-git-fails');
  await ctl('approve', 'octocat');
  await github.act({ action: 'login' }, verify);
  done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'failed');
  assert.equal(done.job?.error, '已登录 GitHub，但 git 推送配置失败：「gh auth setup-git」失败（退出码 1）：failed to set up git credential helper: fixture。可点「配置 git 推送」重试。');
  assert.deepEqual(done.account, { state: 'signed-in', login: 'octocat', scopes: ['gist', 'read:org', 'repo', 'workflow'], gitProtocol: 'https', git: false });

  await assert.rejects(github.act({ action: 'setup-git' }, verify), (error: HttpError) => error.status === 502 && /git 推送配置失败/.test(error.message));
  await rm(join(home, '.fake-gh', 'setup-git-fails'));
  const fixed = await github.act({ action: 'setup-git' }, verify);
  assert.equal(fixed.account?.state === 'signed-in' && fixed.account.git, true);
});

test('a login that is never authorized times out and leaves no gh running', async t => {
  const { github, home, state } = await fixture(t, { timeouts: { loginMs: 600 } });
  await preinstall(home);
  await github.act({ action: 'login' }, verify);
  const pid = Number(await readFile(join(home, '.fake-gh', 'login.pid'), 'utf8'));
  const done = await until(() => github.status(), ended);
  assert.equal(done.job?.state, 'failed');
  assert.equal(done.job?.error, '登录超过 1 秒没有完成，验证码已过期，已中止。请重新登录。');
  assert.equal(github.busy, false, 'a login that timed out lets maintenance go');
  assert.equal(alive(pid), false);
  assert.equal(existsSync(join(state, 'github-login.json')), false);
});

test('cancels a login and stops its gh', async t => {
  const { github, home } = await fixture(t);
  await preinstall(home);
  const started = await github.act({ action: 'login' }, verify);
  assert.equal(started.job?.code, 'ABCD-1234');
  const pid = Number(await readFile(join(home, '.fake-gh', 'login.pid'), 'utf8'));
  const cancelled = await github.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.job?.state, 'cancelled');
  assert.equal(cancelled.job?.code, undefined);
  assert.equal(github.busy, false, 'a cancelled login lets maintenance go');
  assert.equal(alive(pid), false);
});

test('a station that died during a login has its gh killed at the next start', async t => {
  const { github, home, state, make } = await fixture(t);
  await preinstall(home);
  await github.act({ action: 'login' }, verify);
  const pid = Number(await readFile(join(home, '.fake-gh', 'login.pid'), 'utf8'));
  assert.ok(alive(pid));
  // The next station process reads the record the first one left and ends that gh.
  const next = make();
  later(t, () => next.close());
  for (let attempt = 0; attempt < 100 && alive(pid); attempt++) await delay(20);
  assert.equal(alive(pid), false);
  assert.equal(existsSync(join(state, 'github-login.json')), false);
  const status = await until(() => github.status(), ended);
  assert.equal(status.job?.state, 'failed');
  assert.equal(status.job?.error, 'gh auth login 被信号 SIGKILL 结束。');
});

test('logs out, and offers a local logout when GitHub cannot revoke the token', async t => {
  const { github, home, ctl } = await fixture(t);
  await preinstall(home);
  await mkdir(join(home, '.config', 'gh'), { recursive: true });
  await writeFile(join(home, '.config', 'gh', 'fake-login'), 'octocat');
  assert.equal((await github.status()).account?.state, 'signed-in');
  await ctl('revoke-fails');
  await assert.rejects(github.act({ action: 'logout' }, verify), (error: HttpError) => {
    assert.equal(error.status, 502);
    assert.equal(error.message, '退出登录失败：GitHub 没能吊销这个令牌（failed to revoke GitHub CLI OAuth token: HTTP 404 (Not Found)），此主机上的登录已保留。');
    assert.equal(error.extra.localOnly, true);
    assert.match(String(error.extra.detail), /Local credentials were kept/);
    return true;
  });
  const out = await github.act({ action: 'logout', revoke: false }, verify);
  assert.deepEqual(out.account, { state: 'signed-out' });
  await assert.rejects(github.act({ action: 'logout' }, verify), (error: HttpError) => error.status === 409 && error.message === '还没有登录 GitHub。');
  await assert.rejects(github.act({ action: 'logout', revoke: true }, verify), (error: HttpError) => error.status === 400);
});

test('an outdated gh is reported, and an outdated image refuses installs and logins', async t => {
  const outdated = await fixture(t);
  await preinstall(outdated.home);
  await outdated.ctl('version', '2.80.0');
  assert.deepEqual((await outdated.github.status()).gh, { state: 'outdated', version: '2.80.0', minimum: '2.81.0' });

  const image = await fixture(t, { stationIssue: '需要更新 Mac 应用/主机镜像：HOME（/home/node）不在主机状态目录 /var/lib/polyforge/station 内。' });
  assert.equal((await image.github.status()).issue, '需要更新 Mac 应用/主机镜像：HOME（/home/node）不在主机状态目录 /var/lib/polyforge/station 内。');
  for (const action of ['install', 'login']) {
    await assert.rejects(image.github.act({ action }, verify), (error: HttpError) => error.status === 409 && error.message.startsWith('需要更新'));
  }
  assert.deepEqual(image.release.calls, []);
});

test('the station serves the GitHub routes to a signed-in page only', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-station-'));
  const previousHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  later(t, async () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'home'));
  await mkdir(join(root, 'workspace'));
  const origin = 'https://station.test';
  const password = 'fixture password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: join(root, 'workspace'),
    PF_STATION_STATE: join(root, 'state') });
  const adapter: Adapter = { available: async () => true, start: async () => { throw new Error('Unexpected agent launch'); } };
  const station = createStation(config, { pi: adapter, claude: adapter });
  station.server.listen(0, '127.0.0.1');
  later(t, () => station.close());
  await once(station.server, 'listening');
  const port = (station.server.address() as AddressInfo).port;
  const api = (path: string, cookie = '', data?: object) => new Promise<{ code: number; body: Record<string, unknown>; cookie: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: data ? 'POST' : 'GET', headers: {
      host: config.origin.host, origin, cookie, ...(data && { 'content-type': 'application/json' }),
    } }, res => {
      let raw = '';
      res.setEncoding('utf8').on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] ?? '' }));
    });
    req.on('error', reject).end(data ? JSON.stringify(data) : undefined);
  });
  assert.equal((await api('/api/settings/github')).code, 401);
  const refused = await api('/api/settings/github', '', { action: 'install' });
  assert.equal(refused.code, 401);
  assert.equal(refused.body.outcome, 'refused');
  const { cookie } = await api('/api/web-auth', '', { password });
  const read = await api('/api/settings/github', cookie);
  assert.equal(read.code, 200);
  assert.deepEqual(read.body.gh, { state: 'missing' });
  assert.equal((await api('/api/settings/github?other=1', cookie)).code, 400);
  const unknown = await api('/api/settings/github', cookie, { action: 'nope' });
  assert.equal(unknown.code, 400);
  assert.equal((await api('/api/settings/github', cookie, { action: 'cancel' })).code, 409);
});

// PF_STATION_GITHUB_TEST_REAL=1: the real latest gh from github.com into a temporary HOME — the download, the official
// checksum and the version check; no login.
test('installs the real latest gh release from GitHub', { skip: process.env.PF_STATION_GITHUB_TEST_REAL !== '1', timeout: 35 * 60_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-real-'));
  later(t, () => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await Promise.all([mkdir(home), mkdir(join(root, 'state')), mkdir(join(root, 'workspace'))]);
  const github = createGitHub({ state: join(root, 'state'), workspace: join(root, 'workspace'), home, env: {} });
  later(t, () => github.close());
  await github.act({ action: 'install' }, verify);
  let status = await github.status();
  while (status.job?.state === 'running') {
    await delay(500);
    status = await github.status();
  }
  assert.equal(status.job?.state, 'done', JSON.stringify(status.job));
  assert.equal(status.gh.state, 'ready');
  assert.equal(status.gh.state === 'ready' && status.gh.version, status.job?.version);
  assert.ok((status.job?.download?.received ?? 0) > 5 * 1024 * 1024);
  assert.equal(status.job?.download?.received, status.job?.download?.total);
  assert.deepEqual(status.account, { state: 'signed-out' });
  assert.deepEqual(scratch(home), []);
});
