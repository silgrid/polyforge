// The SSH install's runs (main/remote-install.ts) against the fake host of remote-install-fixture.ts: precheck, the
// Docker install, the installer run, its failures, the built-in AIHub, cancel and installing over an existing host.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { WorkstationInstall } from '../src/shared/client-app-bridge.ts';
import { savedInstall } from '../src/main/remote-install.ts';
import type { RemoteInstallDeps } from '../src/main/remote-install.ts';
import { SSH_DIR } from '../src/main/ssh-identity.ts';
import { code, sshServer, plan, ca, installer, session, stations } from './remote-install-fixture.ts';

test('precheck over SSH: root, facts and checks; another window cannot use the session', async () => {
  const server = await sshServer();
  const user = await sshServer({ env: { FAKE_UID: '1000' } });
  const { core } = installer();
  try {
    const id = await session(core, server);
    const result = await core.precheck(1, id, plan);
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(result.checks.slice(0, 3).map(check => check.id), ['root', 'os', 'docker']);
    assert.deepEqual(result.facts, { system: 'Ubuntu 24.04.1 LTS', cpus: 4, memoryMiB: 16000, docker: '29.1.0', compose: '2.40.3' });
    assert.deepEqual(await core.precheck(2, id, plan), { ok: false, code: 'not-found', message: 'SSH 会话已结束，请重新登录。' });
    assert.equal(code(await core.precheck(1, id, { ...plan, dataDir: 'relative' })), 'invalid');
    const other = await session(core, user, 3);
    const notRoot = await core.precheck(3, other, plan);
    assert.deepEqual(notRoot.ok && notRoot.checks, [{ id: 'root', status: 'fail', message: '第一期需要用 root 登录部署。' }]);
    await core.close(1, id);
    assert.equal(code(await core.precheck(1, id, plan)), 'not-found');
  } finally {
    await server.close();
    await user.close();
  }
});

test('Docker installs only where precheck found none and offered it, writing daemon.json first', async () => {
  const server = await sshServer({ docker: false });
  const { core, events, done } = installer();
  try {
    const id = await session(core, server);
    const options = { dataRoot: '/data/docker', logMaxSize: '10m', logMaxFile: 3 };
    assert.equal(code(await core.installDocker(1, id, options)), 'docker-unsupported');
    const before = await core.precheck(1, id, plan);
    assert.deepEqual(before.ok && [before.dockerInstall, before.checks.find(check => check.id === 'docker')?.action], [{ auto: true }, 'install-docker']);
    assert.equal(code(await core.installDocker(1, id, { ...options, dataRoot: 'docker' })), 'invalid');
    const started = await core.installDocker(1, id, options);
    assert.equal(started.ok, true);
    if (!started.ok) return;
    assert.equal(code(await core.precheck(1, id, plan)), 'busy');
    assert.deepEqual(await done(started.run), { ok: true });
    const mine = events.filter(event => event.run === started.run);
    assert.deepEqual(mine.filter(event => event.type === 'phase').map(event => event.type === 'phase' && event.phase), ['config', 'download', 'install', 'start', 'verify']);
    assert.ok(mine.every(event => event.kind === 'docker'));
    const logged = mine.flatMap(event => event.type === 'log' ? event.lines : []);
    assert.ok(logged.includes('# Executing docker install script'));
    assert.ok(logged.includes('systemctl enable --now docker'));
    assert.ok(!logged.some(line => line.startsWith('@pf')));
    assert.equal(readFileSync(join(server.dir, 'etc-docker', 'daemon.json'), 'utf8'),
      '{\n  "data-root": "/data/docker",\n  "log-driver": "json-file",\n  "log-opts": {\n    "max-size": "10m",\n    "max-file": "3"\n  }\n}\n');
    // Docker is there now: never again.
    assert.equal(code(await core.installDocker(1, id, options)), 'docker-present');
    const after = await core.precheck(1, id, plan);
    assert.deepEqual(after.ok && after.dockerInstall, undefined);
  } finally { await server.close(); }
});

test('install: the key goes in only after the install marker, logs stream masked, then the host is added without limits', async () => {
  const server = await sshServer();
  const { core, events, calls, done, userData } = installer();
  try {
    const id = await session(core, server);
    const key = 'the-new-host-key-0123456789abcdefghijklmnop';
    const wanted = { ...plan, cpus: 2, memoryMiB: 4096 };
    assert.equal(code(await core.install(1, id, { name: '办公室', plan: { ...wanted, cpus: 99 }, key: { kind: 'new', key } })), 'invalid');
    const started = await core.install(1, id, { name: '办公室', plan: wanted, key: { kind: 'new', key } });
    assert.equal(started.ok, true, JSON.stringify(started));
    if (!started.ok) return;
    assert.deepEqual(await done(started.run), { ok: true, id: 'r-00000000000000aa' });
    const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
    // Nothing on stdin before the installer's turn, then the key and a newline, once.
    assert.deepEqual(run.stdin.map(chunk => [chunk.text, chunk.afterInstall]), [[`${key}\n`, true]]);
    assert.ok(!run.script.includes(key));
    assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), key);
    assert.deepEqual(readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n'), ['--scheme', 'https', '--host', 'office.example.com',
      '--port', '8443', '--data-dir', `${server.dir}/home/polyforge/data`, '--workspace-dir', `${server.dir}/home/polyforge/workspace`,
      '--cpus', '2', '--memory', '4096', '--aihub-owner', 'Zoë Owner', '--key-stdin']);
    const mine = events.filter(event => event.run === started.run);
    assert.deepEqual(mine.filter(event => event.type === 'phase').map(event => event.type === 'phase' && event.phase), ['download', 'install', 'verify', 'open']);
    const logs = mine.flatMap(event => event.type === 'log' ? event.lines.map(line => `${event.stream}:${line}`) : []);
    assert.ok(logs.includes('out:Downloading the host image polyforge-base-0.3.0-dev.21-amd64.tar.zst …'), logs.join('\n'));
    assert.ok(logs.includes('err:a careless line with •••• in it'));
    assert.ok(!JSON.stringify(events).includes(key));
    // remote-workstations.json keeps exactly the five install fields: the limits live in Compose.
    assert.deepEqual(calls.add, [{ name: '办公室', origin: 'https://office.example.com:8443', key, install: plan, ca }]);
    assert.deepEqual(Object.keys(calls.add[0].install!).sort(), ['dataDir', 'host', 'port', 'scheme', 'workspaceDir']);
    assert.deepEqual(savedInstall(wanted), plan satisfies WorkstationInstall);
    assert.deepEqual(await core.targets(), { 'r-00000000000000aa': server.target });
    // The new host's window hid this one: the session ended with the run, and the page's close is a no-op.
    assert.equal(code(await core.precheck(1, id, plan)), 'not-found');
    await core.close(1, id);
    assert.ok(existsSync(join(userData, SSH_DIR, 'targets.json')));
    await core.forget('r-00000000000000aa');
    assert.deepEqual(await core.targets(), {});
  } finally { await server.close(); }
});

test('install failures: the installer\'s sentence, the download, an origin that differs, a Mac that cannot reach the host', async () => {
  const cases: [Record<string, string>, Partial<RemoteInstallDeps>, object][] = [
    // Exit 10: the upgrade went back to the previous image; the host still runs it. Said so even without the last line.
    [{ FAKE_INSTALL: 'rollback' }, {}, { ok: false, code: 'install-failed', message: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。' }],
    [{ FAKE_INSTALL: 'rollback-quiet' }, {}, { ok: false, code: 'install-failed', message: '新镜像没起来，已回到上一镜像，数据无损，可直接连接。' }],
    [{ FAKE_INSTALL: 'pull' }, {}, { ok: false, code: 'install-failed', message: '镜像下载失败：检查服务器能否访问 dl.polyforge.silgrid.ai（代理设 https_proxy）；重试会续传。' }],
    [{ FAKE_DOWNLOAD_FAIL: '1' }, {}, { ok: false, code: 'install-failed',
      message: '服务器连不上下载站 dl.example.com，请检查代理和防火墙后重新检查（代理设 https_proxy）。' }],
    [{ FAKE_ORIGIN: 'https://elsewhere.example.com:8443' }, {}, { ok: false, code: 'install-failed',
      message: '安装器报告的地址 https://elsewhere.example.com:8443 与填写的 https://office.example.com:8443 不一致，未添加。' }],
    [{ FAKE_PROBE: '401' }, { addHost: async () => ({ ok: false, code: 'unreachable', message: 'x' }) }, { ok: false, code: 'unreachable',
      message: '主机已运行但连不上 https://office.example.com:8443：请放行端口 8443（云服务器含安全组）。',
      fix: 'ufw allow 8443/tcp\nfirewall-cmd --add-port=8443/tcp --permanent && firewall-cmd --reload' }],
    [{ FAKE_PROBE: '000' }, { addHost: async () => ({ ok: false, code: 'timeout', message: 'x' }) }, { ok: false, code: 'unreachable',
      message: '主机没有响应。可在服务器上查看容器日志后重试。' }],
    [{}, { addHost: async () => ({ ok: false, code: 'tls', message: '无法验证 办公室 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。' }) },
      { ok: false, code: 'tls', message: '无法验证 办公室 的 HTTPS 证书，请先在这台 Mac 的系统中信任它的证书。' }],
  ];
  for (const [env, deps, expected] of cases) {
    const server = await sshServer({ env });
    const { core, done } = installer(deps);
    try {
      const id = await session(core, server);
      const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
      assert.equal(started.ok, true);
      if (started.ok) assert.deepEqual(await done(started.run), expected, JSON.stringify(env));
    } finally { await server.close(); }
  }
});

test('the built-in AIHub: --aihub for aihub: true only, the Mac account as --aihub-owner, a failed start adds without opening', async () => {
  const server = await sshServer({ env: { FAKE_AIHUB: 'failed aihub-busy' } });
  const owners: (() => Promise<string | undefined>)[] = [async () => `Zoë O'Brien $HOME`, async () => 'a\nb', async () => undefined,
    async () => { throw new Error('no id'); }];
  let next = 0;
  const { core, events, calls, done } = installer({ aihubOwner: () => owners[next++]() });
  const args = () => readFileSync(join(server.dir, 'installer-args'), 'utf8').trim().split('\n');
  try {
    // A failed start is a line in the log; the host is added all the same, with the five install fields only, but
    // not opened: the dialog says why and opens it on request.
    let id = await session(core, server);
    let started = await core.install(1, id, { name: '办公室', plan: { ...plan, aihub: true }, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    const run = started.run;
    assert.deepEqual(await done(run), { ok: true, id: 'r-00000000000000aa' });
    assert.deepEqual(args().slice(-5), [`${server.dir}/home/polyforge/workspace`, '--aihub', '--aihub-owner', `Zoë O'Brien $HOME`, '--key-stdin']);
    const logs = events.filter(event => event.run === run && event.type === 'log').flatMap(event => event.type === 'log' ? event.lines : []);
    assert.ok(logs.includes('AIHub: failed aihub-busy'), logs.join('\n'));
    assert.deepEqual(calls.add.at(-1)!.install, plan);
    assert.deepEqual(calls.opens, [false]);
    // Only exactly true starts it (an old page sends nothing); a name the installer refuses, none or a failure to
    // read one leaves --aihub-owner out.
    for (const aihub of ['yes', false, undefined]) {
      id = await session(core, server);
      started = await core.install(1, id, { name: '办公室', plan: { ...plan, aihub }, key: { kind: 'new', key: 'k-0123456789' } });
      assert.ok(started.ok, JSON.stringify(started));
      await done(started.run);
      assert.deepEqual(args().slice(-3), ['--workspace-dir', `${server.dir}/home/polyforge/workspace`, '--key-stdin'], String(aihub));
    }
    // Without --aihub there is no AIHub line: the new host opens as before.
    assert.deepEqual(calls.opens, [false, true, true, true]);
    // A host this Mac already lists gets the key without being opened either.
    const known = installer({ saved: () => [{ id: 'r-0123456789abcdef', name: '办公室', origin: 'https://office.example.com:8443' }] });
    const again = await known.core.install(1, await session(known.core, server), { name: '办公室', plan: { ...plan, aihub: true },
      key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(again.ok, JSON.stringify(again));
    assert.deepEqual(await known.done(again.run), { ok: true, id: 'r-0123456789abcdef' });
    assert.deepEqual(known.calls.update, [['r-0123456789abcdef', { key: 'k-0123456789', ca }, { open: false }]]);
  } finally { await server.close(); }
});

test('cancel sends Ctrl-C to the run\'s process group; a dropped connection ends the run as disconnected', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'hang' } });
  const { core, events, done } = installer();
  try {
    const id = await session(core, server);
    const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(started.ok, true);
    if (!started.ok) return;
    while (!events.some(event => event.run === started.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await core.cancel(2, started.run);
    assert.equal(events.some(event => event.run === started.run && event.type === 'done'), false);
    const began = Date.now();
    await core.cancel(1, started.run);
    assert.ok(Date.now() - began < 10_000);
    assert.deepEqual(await done(started.run), { ok: false, code: 'cancelled', message: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。' });
    const run = server.execs.find(exec => exec.script.includes('install-workstation.sh'))!;
    assert.ok(server.execs.some(exec => exec.script === `kill -INT -${run.pgid}\n`));
    // The session is free again; this time the connection drops.
    const again = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(again.ok, true);
    if (!again.ok) return;
    while (!events.some(event => event.run === again.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    server.drop();
    assert.equal(code(await done(again.run) as { code: string }), 'disconnected');
  } finally { await server.close(); }
});

test('a cancelled install removes the Compose project it created, never one there before or a directory', async () => {
  const server = await sshServer({ env: { FAKE_INSTALL: 'compose' } });
  const { core, events, done } = installer();
  const objects = join(server.dir, 'objects');
  const data = join(server.dir, 'home', 'polyforge', 'data');
  const created = `pf-station-${createHash('sha256').update(data).digest('hex').slice(0, 24)}`;
  // Another host on the same server: its project, network and volume stay whatever happens.
  const other = `pf-station-${'a'.repeat(24)}`;
  const others = `container ${other} old-station\nnetwork ${other} old-net\nvolume ${other} old-vol\n`;
  writeFileSync(objects, others);
  const cancelled = { ok: false, code: 'cancelled', message: '已取消。已开始的步骤可能留在服务器上，之后可以重新运行。' };
  const cancelWhileStarting = async () => {
    const started = await core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.equal(started.ok, true, JSON.stringify(started));
    if (!started.ok) throw new Error('not started');
    while (!events.some(event => event.run === started.run && event.type === 'log' && event.lines.some(line => line.startsWith('Starting the host')))) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await core.cancel(1, started.run);
    assert.deepEqual(await done(started.run), cancelled);
    return events.filter(event => event.run === started.run).flatMap(event => event.type === 'log' ? event.lines.map(line => `${event.stream}:${line}`) : []);
  };
  const removals = () => existsSync(join(server.dir, 'docker.log'))
    ? readFileSync(join(server.dir, 'docker.log'), 'utf8').split('\n').filter(line => line.startsWith('rm ')) : [];
  const id = await session(core, server);
  try {
    // The project was not there: Compose's containers, network and volume go; the data directory and the other host stay.
    const logs = await cancelWhileStarting();
    assert.equal(readFileSync(objects, 'utf8'), others);
    assert.deepEqual(removals(), ['rm container new-station', 'rm container new-caddy', 'rm network new-net', 'rm volume new-vol']);
    assert.ok(logs.includes(`out:Removed what the cancelled install had created in Docker (Compose project ${created}); the directories were kept.`),
      logs.join('\n'));
    assert.ok(existsSync(join(data, 'station')));
    // It was looked up before the installer ran, over the run's own connection.
    const order = server.execs.map(exec => exec.script.includes('install-workstation.sh') ? 'install'
      : exec.script.includes('@pf\\tabsent') ? 'project' : exec.script.includes('rm --force') ? 'cleanup' : undefined).filter(Boolean);
    assert.deepEqual(order, ['project', 'install', 'cleanup']);

    // A reinstall over the same data directory: the project is there before (here a stopped station), so the cancel
    // leaves everything, what this run added included.
    writeFileSync(objects, `${others}container ${created} kept-station\n`);
    const again = await cancelWhileStarting();
    assert.deepEqual(removals().length, 4);
    assert.equal(readFileSync(objects, 'utf8').split('\n').filter(line => line.includes(created)).length, 5);
    assert.ok(!again.some(line => line.includes('Removed what')) && !again.some(line => line.startsWith('err:Could not remove')));
    assert.equal(server.execs.filter(exec => exec.script.includes('rm --force')).length, 1);
  } finally { await server.close(); }
});

test('installing over the host already in the data directory takes a confirmed replace or that host\'s own key; anything else stops before the installer', async () => {
  const server = await sshServer();
  const data = join(server.dir, 'home', 'polyforge', 'data');
  // A station of the plan's project (pf-station-<hash of its data directory>), and another host.
  const there = `${createHash('sha256').update(data).digest('hex').slice(0, 24)}${'f'.repeat(40)}`;
  const other = 'b'.repeat(64);
  stations(server, [[there, 'https://office.example.com:8443'], [other, 'https://lab.example.com:9443']]);
  const { core, done } = installer();
  try {
    let id = await session(core, server);
    const fresh = { kind: 'new', key: 'k-0123456789' } as const;
    assert.deepEqual(await core.install(1, id, { name: '实验室', plan, key: fresh }),
      { ok: false, code: 'invalid', message: '这个数据目录里已有一台主机：在预检里选「重装」并勾选确认后才能安装，或者直接连接它。' });
    assert.equal(code(await core.install(1, id, { name: '实验室', plan, key: fresh, replace: other })), 'invalid');
    assert.equal(code(await core.install(1, id, { name: '实验室', plan, key: { kind: 'keep', container: other } })), 'invalid');
    assert.ok(!server.execs.some(exec => exec.script.includes('install-workstation.sh')));
    const replaced = await core.install(1, id, { name: '实验室', plan, key: fresh, replace: there });
    assert.equal(replaced.ok, true, JSON.stringify(replaced));
    if (replaced.ok) await done(replaced.run);
    id = await session(core, server);
    const kept = await core.install(1, id, { name: '实验室', plan, key: { kind: 'keep', container: there } });
    assert.equal(kept.ok, true, JSON.stringify(kept));
    if (kept.ok) await done(kept.run);
    assert.equal(server.execs.filter(exec => exec.script.includes('install-workstation.sh')).length, 2);
  } finally { await server.close(); }
});
