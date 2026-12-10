// The image upgrade jobs (main/remote-install.ts) against the fake host of remote-install-fixture.ts: one per host,
// owned by the main process, not by the page; and a shared AIHub's upgrade check over its saved SSH login.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SshStore } from '../src/main/ssh-identity.ts';
import { code, sshServer, source, ca, installer, session, stations, delay, office, stationOn, jobInstaller } from './remote-install-fixture.ts';

test('image upgrade job: the newest installer checked by sha256, --upgrade on the host\'s data directory, the key from its container; exit 0, 10 and failures', async () => {
  const container = 'a'.repeat(64);
  const latest = { ...source, version: 'v0.3.0-dev.27' };
  const cases: [Record<string, string>, (result: any) => void][] = [
    [{}, result => assert.deepEqual(result, { ok: true, version: '0.3.0-dev.27' })],
    // Exit 10: the host runs its previous image again; the installer's lines come along to copy.
    [{ FAKE_INSTALL: 'rollback' }, result => {
      assert.deepEqual([result.ok, result.code, result.message], [false, 'rolled-back', '新镜像没起来，已回到上一镜像，数据无损。']);
      assert.match(result.detail, /did not start \(health-timeout\); the host runs the previous image/);
      assert.ok(!result.detail.includes('station key'));
    }],
    [{ FAKE_INSTALL: 'rollback-quiet' }, result => assert.deepEqual([result.code, result.message], ['rolled-back', '新镜像没起来，已回到上一镜像，数据无损。'])],
    [{ FAKE_INSTALL: 'pull' }, result => {
      assert.deepEqual([result.code, result.message], ['install-failed',
        '镜像下载失败：检查服务器能否访问 dl.polyforge.silgrid.ai（代理设 https_proxy）；重试会续传。']);
      assert.match(result.detail, /downloading the host image failed \(http-403\)/);
    }],
    [{ FAKE_DOWNLOAD_FAIL: '1' }, result => {
      assert.deepEqual([result.code, result.message], ['install-failed',
        '服务器连不上下载站 dl.example.com，请检查代理和防火墙后重新检查（代理设 https_proxy）。']);
      assert.match(result.detail, /404/);
    }],
  ];
  for (const [env, check] of cases) {
    const server = await sshServer({ env });
    stationOn(server, container);
    const { core, events, notes, ended } = await jobInstaller(server, { latestInstallerSource: async () => latest });
    try {
      const started = await core.startImageUpgrade(office.id);
      assert.equal(started.ok, true, JSON.stringify(started));
      if (!started.ok) continue;
      assert.deepEqual([started.attached, started.job.host, started.job.phase], [false, office.id, 'connect']);
      const job = await ended();
      check(job.result);
      assert.equal(job.version, '0.3.0-dev.27');
      // The job's notices go to every page; the page events (RemoteInstallEvent) carry none of it.
      assert.deepEqual(events, []);
      assert.ok(!JSON.stringify(notes).includes('station key'));
      assert.equal(core.running, false);
      if (env.FAKE_DOWNLOAD_FAIL) continue;
      assert.deepEqual([...new Set(notes.map(([, note]) => note?.phase))], ['connect', 'download', 'install']);
      assert.ok(job.lines.some(line => line.includes('Downloading the host image')));
      const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
      // The installer's arguments: --upgrade on the data directory the host's mount names (quoted), the key on stdin
      // only after the install marker, the download checked against the envelope's sha256 first.
      assert.deepEqual(readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n'),
        ['--upgrade', '--data-dir', '/srv/pf data', '--key-stdin']);
      assert.deepEqual(run.stdin.map(chunk => [chunk.text, chunk.afterInstall]), [['station key ✓\n', true]]);
      assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), 'station key ✓');
      assert.ok(run.script.includes(`printf '%s  %s\\n' ${latest.sha256} "$dir/installer.tar.gz" | sha256sum -c --quiet`));
      // The outcome stays until dismissed.
      assert.deepEqual(core.imageUpgradeJob(office.id), job);
      assert.equal(core.dismissImageUpgrade(office.id), true);
      assert.equal(core.imageUpgradeJob(office.id), null);
      assert.deepEqual(notes.at(-1), [office.id, null]);
    } finally { await server.close(); }
  }
});

test('image upgrade job: forward only — a host already at or past the channel\'s newest is refused before anything runs', async () => {
  const container = 'a'.repeat(64);
  const latest = { ...source, version: 'v0.3.0-rc.4' };
  for (const tag of ['polyforge-base:0.3.0-rc.4', 'polyforge-base:0.3.0-rc.5.dev.1', 'polyforge-base:0.3.0']) {
    const server = await sshServer({});
    stationOn(server, container, { tag });
    const { core, ended } = await jobInstaller(server, { latestInstallerSource: async () => latest });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.deepEqual([job.result?.ok, job.result && !job.result.ok && job.result.message], [false,
        `更新频道最新的是 v0.3.0-rc.4，不比此主机的 v${tag.split(':')[1]} 新；等频道发布更新的版本再升级。`], tag);
      assert.ok(!server.execs.some(exec => exec.script.includes('install-workstation.sh')), tag);
    } finally { await server.close(); }
  }
});

test('image upgrade job: an HTTP host the installer moved to HTTPS is followed: the front\'s CA read over SSH, the saved host moved to the new address', async () => {
  const container = 'a'.repeat(64);
  const http = { ...office, origin: 'http://office.example.com:8080' };
  const moved = 'https://office.example.com:8080';
  const project = `pf-station-${'a'.repeat(24)}`;
  // Moved, with exit 0 and with exit 10 (the previous image again, still on HTTPS): the saved host follows.
  for (const install of ['move', 'move-rollback']) {
    const server = await sshServer({ env: { FAKE_INSTALL: install } });
    stationOn(server, container, { origin: http.origin });
    const { core, calls, notes, ended } = await jobInstaller(server, { saved: () => [http] });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok ? 'ok' : (job.result as { code: string }).code, install === 'move' ? 'ok' : 'rolled-back');
      assert.deepEqual(job.moved, { origin: moved });
      assert.deepEqual(calls.update, [[office.id, { origin: moved, ca }, { open: false }]]);
      assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8').trim(), project);
      // The page hears of the move before the outcome.
      const movedAt = notes.findIndex(([, note]) => note?.moved && !note.result);
      assert.ok(movedAt >= 0 && movedAt < notes.findIndex(([, note]) => note?.result), JSON.stringify(notes.map(([, note]) => note && [note.moved, note.result?.ok])));
    } finally { await server.close(); }
  }
  // Moved, but the front's CA cannot be read, or the main process refuses the new address: the job says why.
  for (const [options, overrides, error] of [
    [{ ca: false as const }, {}, '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。'],
    [{}, { updateHost: async () => ({ ok: false as const, code: 'unreachable' as const, message: '办公室 当前离线。' }) }, '办公室 当前离线。'],
  ] as const) {
    const server = await sshServer({ env: { FAKE_INSTALL: 'move' }, ...options });
    stationOn(server, container, { origin: http.origin });
    const { core, calls, ended } = await jobInstaller(server, { saved: () => [http], ...overrides });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok, true);
      assert.deepEqual(job.moved, { origin: moved, error });
      if (!('updateHost' in overrides)) assert.deepEqual(calls.update, []);
    } finally { await server.close(); }
  }
  // Not moved (a loopback HTTP install stays HTTP), and an HTTPS host: nothing followed.
  for (const saved of [http, office]) {
    const server = await sshServer();
    stationOn(server, container, { origin: saved.origin });
    const { core, calls, ended } = await jobInstaller(server, { saved: () => [saved] });
    try {
      assert.equal((await core.startImageUpgrade(office.id)).ok, true);
      const job = await ended();
      assert.equal(job.result?.ok, true);
      assert.equal(job.moved, undefined);
      assert.deepEqual(calls.update, []);
      assert.ok(!existsSync(join(server.dir, 'caddy-projects')));
    } finally { await server.close(); }
  }
});

test('a saved HTTP host the installer moved to HTTPS: the SSH login lists it as saved, and connecting moves it with its CA (no new host)', async () => {
  const server = await sshServer();
  const http = { id: 'r-00000000000000aa', name: '办公室', origin: 'http://office.example.com:8080' };
  const made = installer({ saved: () => [http] });
  try {
    stations(server, [['a'.repeat(64), 'https://office.example.com:8080'], ['c'.repeat(64), 'https://office.example.com:9443']]);
    const id = await session(made.core, server);
    const found = await made.core.hosts(1, id);
    assert.ok(found.ok);
    assert.deepEqual(found.hosts.map(host => [host.origin, host.savedId]), [
      ['https://office.example.com:8080', http.id], ['https://office.example.com:9443', undefined]]);
    assert.deepEqual(await made.core.connectExisting(1, id, { container: 'a'.repeat(64), name: '' }), { ok: true, id: http.id });
    assert.deepEqual(made.calls.add, []);
    assert.deepEqual(made.calls.update, [[http.id, { key: 'station key ✓', origin: 'https://office.example.com:8080', ca }, { open: true }]]);
    assert.deepEqual(await made.core.targets(), { [http.id]: server.target });
  } finally { await server.close(); }
});

test('image upgrade job: the page that started it closing or reloading leaves it running; a second start attaches; one installer run', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'hang' } });
  stationOn(server, 'a'.repeat(64));
  const { core, ended } = await jobInstaller(server);
  try {
    const first = await core.startImageUpgrade(office.id);
    assert.equal(first.ok && first.attached, false);
    // A second click before the run is up, and another once it runs: both attach.
    const early = await core.startImageUpgrade(office.id);
    assert.equal(early.ok && early.attached, true);
    for (let tries = 0; core.imageUpgradeJob(office.id)?.phase !== 'install'; tries++) {
      assert.ok(tries < 200, 'the run never reached the installer');
      await delay(50);
    }
    // Settings closed, the window reloaded: the page's sessions and runs end, the job does not.
    core.closeOwner(1);
    await delay(300);
    assert.equal(core.imageUpgradeJob(office.id)?.result, undefined);
    assert.equal(core.running, true);
    const again = await core.startImageUpgrade(office.id);
    assert.ok(again.ok && again.attached && again.job.phase === 'install');
    assert.equal(server.execs.filter(exec => exec.script.includes('install-workstation.sh')).length, 1);
    // A running job is not dismissed.
    assert.equal(core.dismissImageUpgrade(office.id), false);
    // The app quits: Ctrl-C, and the job ends as cancelled.
    await core.cancelAll(5000);
    assert.equal((await ended()).result?.ok, false);
  } finally { await server.close(); }
});

test('image upgrade job refusals: an unknown host, no SSH target, no installer on the channel, an unreadable channel, the host not on the server, a mismatched sha256', async () => {
  const server = await sshServer();
  writeFileSync(join(server.dir, 'ids'), '');
  let latest: () => Promise<typeof source | null> = async () => null;
  const { core, ended, userData } = await jobInstaller(server, { latestInstallerSource: () => latest() });
  const outcome = async () => {
    const started = await core.startImageUpgrade(office.id);
    assert.equal(started.ok, true, JSON.stringify(started));
    const job = await ended();
    assert.equal(core.dismissImageUpgrade(office.id), true);
    return job.result as { ok: boolean; code?: string; message?: string; detail?: string };
  };
  try {
    assert.equal(code(await core.startImageUpgrade('nope')), 'invalid');
    assert.equal(code(await core.startImageUpgrade('r-00000000000000cd')), 'not-found');
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '更新频道暂时没有可用的安装包，请稍后再检查。' });
    latest = async () => { throw new Error('signature'); };
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '读不到更新频道的安装包信息（网络不通或签名校验失败），请稍后重试。' });
    latest = async () => source;
    assert.deepEqual(await outcome(), { ok: false, code: 'remote-failed', message: '找不到这个主机，它可能已被移除。' });
    // The downloaded package does not match the envelope's sha256: the installer never runs.
    stationOn(server, 'c'.repeat(64), { data: '/srv/d' });
    latest = async () => ({ ...source, sha256: '0'.repeat(64) });
    const result = await outcome();
    assert.deepEqual([result.ok, result.code, result.message], [false, 'install-failed',
      '安装包校验不符，已停止，主机未改动。请稍后重试。']);
    assert.match(result.detail ?? '', /FAILED/);
    assert.ok(!existsSync(join(server.dir, 'installer-args')));
    // No SSH target saved for the host (added by hand).
    await new SshStore(userData).forgetTarget(office.id);
    assert.equal(code(await core.startImageUpgrade(office.id)), 'not-found');
  } finally { await server.close(); }
});

test('a shared AIHub\'s SSH login (polyforge#302): a session\'s target saved by AIHub address, then 「检查」 over it with the app key', async () => {
  const server = await sshServer();
  const asked: string[] = [];
  const latest = {
    version: '0.3.0-rc.1', arch: 'amd64' as const, imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}`,
    archive: { url: 'https://dl.example.com/channels/dev/aihub/amd64/polyforge-aihub-0.3.0-rc.1-amd64.tar.zst', file: 'polyforge-aihub-0.3.0-rc.1-amd64.tar.zst', sha256: 'c'.repeat(64), size: 1 },
    deploy: { url: 'https://dl.example.com/channels/dev/aihub/amd64/polyforge-aihub-deploy-0.3.0-rc.1.tar.gz', file: 'polyforge-aihub-deploy-0.3.0-rc.1.tar.gz', sha256: 'd'.repeat(64), size: 1 },
  };
  const made = installer({ aihubSource: async arch => { asked.push(arch); return latest; } });
  try {
    const hub = 'https://Hub.Example.com/';
    // Nothing saved: no login is tried.
    assert.equal(code(await made.core.checkAihubUpgrade(hub)), 'not-found');
    assert.equal(server.execs.length, 0);
    const id = await session(made.core, server);
    // Only the page that opened the session saves its target; an address that is not an AIHub's root is refused.
    assert.equal(code(await made.core.saveAihubTarget(2, id, hub)), 'not-found');
    assert.equal(code(await made.core.saveAihubTarget(1, id, 'https://hub.example.com/api')), 'invalid');
    assert.equal(code(await made.core.saveAihubTarget(1, 'nope', hub)), 'not-found');
    assert.deepEqual(await made.core.saveAihubTarget(1, id, hub), { ok: true, target: server.target });
    assert.deepEqual(await made.core.aihubTargets(), { 'https://hub.example.com': server.target });
    assert.deepEqual(await made.core.targets(), {}, 'a host\'s targets stay apart');
    const check = await made.core.checkAihubUpgrade('https://hub.example.com');
    assert.ok(check.ok && check.arch === 'amd64' && check.latest?.version === '0.3.0-rc.1', JSON.stringify(check));
    assert.deepEqual(asked, ['amd64']);
    assert.ok(server.execs.at(-1)!.script.includes('Config.Entrypoint'), 'the check script ran on the server');
    assert.equal(made.core.aihubUpgradeJob(hub), null);
    await made.core.forgetAihubTarget('https://hub.example.com:443');
    assert.deepEqual(await made.core.aihubTargets(), {});
    assert.equal(code(await made.core.startAihubUpgrade(hub, { kind: 'drill', version: '0.3.0-rc.1' })), 'not-found');
  } finally { await server.close(); }
});
