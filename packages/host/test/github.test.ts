// carries: packages/host/src/github.ts
import { PfError } from '@polyforge/kernel';
import assert from 'node:assert/strict';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createGitHub } from '../src/github.ts';
import type { GitHubTimeouts } from '../src/github.ts';
import { ghRelease } from '../../../test/ts/github-fixture.mts';

const fakeGh = fileURLToPath(new URL('../../../apps/station/test/fixtures/gh-fake.sh', import.meta.url));
type Status = Awaited<ReturnType<ReturnType<typeof createGitHub>['read']>>;

async function fixture(t: TestContext, { timeouts = {} }: { timeouts?: Partial<GitHubTimeouts> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-'));
  const home = join(root, 'home');
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(state), mkdir(workspace)]);
  const release = ghRelease(fakeGh);
  const make = () => createGitHub({ state, workspace, home, env: {}, request: release.request, platform: 'linux', arch: 'x64',
    timeouts: { stallMs: 1000, codeWaitMs: 5000, ...timeouts } });
  const service = make();
  const user = { kind: 'user' } as const;
  const signal = new AbortController().signal;
  const github = {
    status: () => service.read(user, { verify, fresh: false }, signal),
    act: (body: Record<string, unknown>, verify: () => void) => service.change(user, { body, verify }, signal),
    get busy() { return service.busy; }, close: service.close,
  };
  t.after(async () => { await github.close(); await rm(root, { recursive: true, force: true }); });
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

test('an Apple silicon Mac installs gh from the macOS zip and signs in', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-mac-'));
  const [home, state] = [join(root, 'home'), join(root, 'state')];
  await Promise.all([mkdir(join(home, '.fake-gh'), { recursive: true }), mkdir(state)]);
  // macOS's tar reads zip archives, GNU tar does not.
  const tar = join(root, 'tar');
  await writeFile(tar, `#!/bin/sh
[ "$1 $3 $5" = '-xf -C --no-same-owner' ] || exit 64
exec python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extract(sys.argv[2], sys.argv[3])' "$2" "$6" "$4"
`, { mode: 0o755 });
  const release = ghRelease(fakeGh, '2.108.0', 'macOS_arm64');
  const service = createGitHub({ state, workspace: join(root, 'workspace'), home, env: {}, request: release.request,
    platform: 'darwin', arch: 'arm64', tar, timeouts: { stallMs: 1000, codeWaitMs: 5000 } });
  t.after(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });
  const signal = new AbortController().signal;
  const status = () => service.read({ kind: 'user' }, { verify, fresh: false }, signal);
  assert.equal((await status()).issue, undefined);
  await writeFile(join(home, '.fake-gh', 'version'), '2.108.0');
  await service.change({ kind: 'user' }, { body: { action: 'login' }, verify }, signal);
  const code = await until(status, now => now.job?.code !== undefined || ended(now), 'a device code');
  assert.equal(code.job?.code, 'ABCD-1234', JSON.stringify(code.job));
  assert.deepEqual(code.gh, { state: 'ready', version: '2.108.0' });
  assert.equal(release.calls.at(-1), 'https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_macOS_arm64.zip');
  assert.deepEqual(scratch(home), []);
});

async function preinstall(home: string) {
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await copyFile(fakeGh, join(home, '.local', 'bin', 'gh'));
  await chmod(join(home, '.local', 'bin', 'gh'), 0o755);
}

async function until(read: () => Promise<Status>, done: (status: Status) => boolean, what = 'the expected state'): Promise<Status> {
  let last: Status | undefined;
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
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

test('a native host bounds gh by registered workspaces, not by its home', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-github-native-'));
  const home = join(root, 'root');
  const state = join(root, 'state');
  await Promise.all([mkdir(home), mkdir(state)]);
  const make = (registeredWorkspaces: () => readonly string[]) => {
    const service = createGitHub({ state, workspace: home, home, registeredWorkspaces, env: {}, platform: 'linux', arch: 'x64' });
    t.after(() => service.close());
    return service.read({ kind: 'user' }, { verify, fresh: false }, new AbortController().signal);
  };
  assert.equal((await make(() => ['/workspace/osp-ws'])).issue, undefined);
  assert.equal((await make(() => [])).issue, undefined);
  const nested = join(home, '.local', 'share', 'nested');
  for (const workspace of [home, nested]) {
    assert.equal((await make(() => [workspace])).issue, `gh 的安装目录 ~/.local 必须在工作空间 ${workspace} 之外。`);
  }
  t.after(() => rm(root, { recursive: true, force: true }));
});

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
  await assert.rejects(github.act({ action: 'login' }, verify), (error: PfError) => error.httpStatus === 409 && error.detail === '正在安装 gh，装好后再登录。');
  const cancelled = await github.act({ action: 'cancel' }, verify);
  assert.equal(cancelled.job?.state, 'cancelled');
  assert.equal(cancelled.job?.error, undefined);
  assert.equal(existsSync(gh), false);
  assert.deepEqual(scratch(home), []);
  await assert.rejects(github.act({ action: 'cancel' }, verify), (error: PfError) => error.httpStatus === 409);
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

  await assert.rejects(github.act({ action: 'setup-git' }, verify), (error: PfError) => error.httpStatus === 502 && /git 推送配置失败/.test(error.detail));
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
  t.after(() => next.close());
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
  await assert.rejects(github.act({ action: 'logout' }, verify), (error: PfError) => {
    assert.equal(error.httpStatus, 502);
    assert.equal(error.detail, '退出登录失败：GitHub 没能吊销这个令牌（failed to revoke GitHub CLI OAuth token: HTTP 404 (Not Found)），此主机上的登录已保留。');
    assert.equal(JSON.parse(error.extra!.text).localOnly, true);
    assert.match(String(JSON.parse(error.extra!.text).detail), /Local credentials were kept/);
    return true;
  });
  const out = await github.act({ action: 'logout', revoke: false }, verify);
  assert.deepEqual(out.account, { state: 'signed-out' });
  await assert.rejects(github.act({ action: 'logout' }, verify), (error: PfError) => error.httpStatus === 409 && error.detail === '还没有登录 GitHub。');
  await assert.rejects(github.act({ action: 'logout', revoke: true }, verify), (error: PfError) => error.httpStatus === 400);
});

test('an outdated gh is reported', async t => {
  const outdated = await fixture(t);
  await preinstall(outdated.home);
  await outdated.ctl('version', '2.80.0');
  assert.deepEqual((await outdated.github.status()).gh, { state: 'outdated', version: '2.80.0', minimum: '2.81.0' });
});
