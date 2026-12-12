// The existing hosts over SSH (main/remote-install.ts) against the fake host of remote-install-fixture.ts: connecting
// to them, the loopback tunnel, the host key kept out of results, and the HTTPS front's internal CA.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { tunnelCommand } from '../src/main/remote-install.ts';
import type { RemoteInstallDeps } from '../src/main/remote-install.ts';
import { hostCa } from '../src/main/host-trust.ts';
import { ipLeaf, otherRoot, root as caRoot } from './host-trust-certs.ts';
import { code, sshServer, plan, ca, installer, session, stations, type Server } from './remote-install-fixture.ts';

test('existing hosts: connect reads the key on the server and hands it to addHost or updateHost only', async () => {
  const server = await sshServer();
  const saved = [{ id: 'r-0123456789abcdef', name: '旧名', origin: 'https://saved.example.com' }];
  const { core, calls, events, done } = installer({ saved: () => saved });
  const ids = ['a'.repeat(64), 'b'.repeat(64)];
  const image = `sha256:${'1'.repeat(64)}`;
  const line = (id: string, origin: string, status: string, health: string | null) => [id, `pf-station-${id.slice(0, 24)}`, `/root/${id[0]}/.pf-station`, image,
    status, health, [{ Type: 'bind', Source: `/root/${id[0]}/station`, Destination: '/var/lib/polyforge/station' },
      { Type: 'bind', Source: `/root/${id[0]}-ws`, Destination: '/workspace' }], 0, 0, `PF_STATION_ORIGIN=${origin}`].map(field => JSON.stringify(field)).join('\t');
  writeFileSync(join(server.dir, 'ids'), `${ids.join('\n')}\n`);
  writeFileSync(join(server.dir, 'hosts'), `${line(ids[0], 'https://office.example.com:8443', 'running', 'healthy')}\n${line(ids[1], 'https://saved.example.com', 'exited', null)}\n`);
  writeFileSync(join(server.dir, 'images'), `${image}\n`);
  writeFileSync(join(server.dir, 'tags'), `${JSON.stringify(image)}\t${JSON.stringify(['ghcr.io/silgrid/polyforge-workstation:v0.3.0-dev.21'])}\n`);
  writeFileSync(join(server.dir, 'station-key'), 'station key ✓');
  try {
    let id = await session(core, server);
    const listed = await core.hosts(1, id);
    assert.deepEqual(listed.ok && listed.hosts.map(host => [host.origin, host.state, host.compare, host.savedId]),
      [['https://office.example.com:8443', 'running', 'same', undefined], ['https://saved.example.com', 'stopped', 'same', 'r-0123456789abcdef']]);
    assert.deepEqual(await core.connectExisting(1, id, { container: ids[0], name: '办公室' }), { ok: true, id: 'r-00000000000000aa' });
    // Connected: the session ends in the main process (the window is hidden now).
    assert.equal(code(await core.hosts(1, id)), 'not-found');
    id = await session(core, server);
    assert.deepEqual(calls.add, [{ name: '办公室', origin: 'https://office.example.com:8443', key: 'station key ✓',
      install: { scheme: 'https', host: 'office.example.com', port: 8443, dataDir: '/root/a', workspaceDir: '/root/a-ws' }, ca }]);
    assert.deepEqual(await core.connectExisting(1, id, { container: ids[1], name: 'x' }), { ok: false, code: 'remote-failed', message: '已停止' });
    // Starting it: docker start, its health, then the saved host gets the key and opens.
    assert.deepEqual(await core.startExisting(1, id, { container: ids[1], name: 'x' }), { ok: false, code: 'remote-failed', message: '已停止' });
    assert.match(readFileSync(join(server.dir, 'docker.log'), 'utf8'), new RegExp(`^start ${ids[1]}\n`));
    writeFileSync(join(server.dir, 'hosts'), `${line(ids[1], 'https://saved.example.com', 'running', 'healthy')}\n`);
    assert.deepEqual(await core.startExisting(1, id, { container: ids[1], name: 'x' }), { ok: true, id: 'r-0123456789abcdef' });
    assert.equal(code(await core.hosts(1, id)), 'not-found');
    id = await session(core, server);
    assert.deepEqual(calls.update, [['r-0123456789abcdef', { key: 'station key ✓', ca }, { open: true }]]);
    assert.equal((await core.connectExisting(1, id, { container: 'c'.repeat(64), name: 'x' })).ok, false);
    assert.ok(!JSON.stringify(events).includes('station key'));
    // Resource limits: within the server's totals, docker update at once.
    assert.equal(code(await core.updateResources(1, id, { container: ids[1], cpus: 9, memoryMiB: 4096 })), 'invalid');
    assert.equal(code(await core.updateResources(1, id, { container: ids[1], cpus: 2 })), 'invalid');
    assert.deepEqual(await core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 4096 }), { ok: true });
    assert.match(readFileSync(join(server.dir, 'docker.log'), 'utf8'), new RegExp(`update --cpus 2 --memory 4096m --memory-swap 4096m ${ids[1]}\n$`));
    // Refused by Docker: its last line in the sentence, all of its lines (ANSI stripped) as the detail to copy.
    writeFileSync(join(server.dir, 'update-fail'), 'Error response from daemon: Cannot update container\n\u001b[31mfailed to write memory.max: device or resource busy\u001b[0m\n');
    assert.deepEqual(await core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 2048 }), {
      ok: false, code: 'remote-failed', message: '服务器上的命令执行失败。failed to write memory.max: device or resource busy',
      detail: 'Error response from daemon: Cannot update container\nfailed to write memory.max: device or resource busy',
    });
    rmSync(join(server.dir, 'update-fail'));
    // The connection drops mid-way: whether the limits changed is unknown, and the page says so.
    writeFileSync(join(server.dir, 'update-hang'), '');
    const lost = core.updateResources(1, id, { container: ids[1], cpus: 2, memoryMiB: 2048 });
    // Dropped once docker update runs (before it, updateResources signs in again and reads the host: a drop there is
    // remote-failed, not this case).
    for (const began = Date.now(); !existsSync(join(server.dir, 'update-reached')); await new Promise(resolve => setTimeout(resolve, 20))) {
      assert.ok(Date.now() - began < 20_000, 'docker update never ran');
    }
    server.drop();
    assert.deepEqual(await lost, { ok: false, code: 'disconnected', message: '连接在修改途中断开，不确定新上限是否已生效。请稍后回到这里查看。' });
    rmSync(join(server.dir, 'update-hang'));
    // Upgrading with the kept key: the installer gets the key read from the container.
    const kept = await core.install(1, id, { name: '办公室', plan, key: { kind: 'keep', container: ids[1] } });
    assert.equal(kept.ok, true);
    if (kept.ok) assert.deepEqual(await done(kept.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(readFileSync(join(server.dir, 'installer-key'), 'utf8'), 'station key ✓');
    assert.equal(calls.add.at(-1)!.key, 'station key ✓');
    assert.ok(!JSON.stringify(events).includes('station key'));
  } finally { await server.close(); }
});

// 连接已有主机 › 通过 SSH: the host's origin may not be reachable from this Mac. A loopback origin (the host published on
// the server's own loopback, behind SSH only) gets the tunnel command for this login; another origin asks the server
// whether the host answers there: a closed port (with 对外访问 as the way around it) or a host that does not answer.
test('connecting to a host this Mac cannot reach: a loopback origin gives the tunnel, elsewhere the server tells a closed port from no answer', async () => {
  const loopback = 'a'.repeat(64);
  const office = 'b'.repeat(64);
  const unreachable = async () => ({ ok: false as const, code: 'unreachable' as const, message: 'x' });
  const timeout = async () => ({ ok: false as const, code: 'timeout' as const, message: 'x' });
  const cases: [Record<string, string>, string, Partial<RemoteInstallDeps>, (target: { port: number }) => object][] = [
    [{}, loopback, { addHost: unreachable }, ({ port }) => ({ ok: false, code: 'unreachable',
      message: '主机只在服务器本机可达（http://127.0.0.1:30141）：在这台 Mac 上运行下面的命令打开 SSH 隧道（保持终端开着）后点「重试」；长期使用请在主机的 设置 › 对外访问 打开 Tailscale。',
      fix: `ssh -N -L 30141:127.0.0.1:30141 -p ${port} root@127.0.0.1` })],
    [{ FAKE_PROBE: '401' }, office, { addHost: unreachable }, () => ({ ok: false, code: 'unreachable',
      message: '主机已运行但连不上 https://office.example.com:8443：请放行端口 8443（云服务器含安全组）。也可以在主机的 设置 › 对外访问 打开 Tailscale，经 Tailscale 连接。',
      fix: 'ufw allow 8443/tcp\nfirewall-cmd --add-port=8443/tcp --permanent && firewall-cmd --reload' })],
    [{ FAKE_PROBE: '000' }, office, { addHost: timeout }, () => ({ ok: false, code: 'unreachable',
      message: '主机没有响应。可在服务器上查看容器日志后重试。', fix: `docker logs --tail 100 ${office}` })],
  ];
  for (const [env, container, deps, expected] of cases) {
    const server = await sshServer({ env });
    stations(server, [[loopback, 'http://127.0.0.1:30141'], [office, 'https://office.example.com:8443']]);
    const { core } = installer(deps);
    try {
      const id = await session(core, server);
      assert.deepEqual(await core.connectExisting(1, id, { container, name: '办公室' }), expected(server.target), container);
    } finally { await server.close(); }
  }
});

test('the tunnel to a loopback host: the same port on this Mac, the login\'s port only when not 22, an odd login quoted', () => {
  assert.equal(tunnelCommand({ host: 'office.example.com', port: 22, user: 'root' }, '127.0.0.1', 30141), 'ssh -N -L 30141:127.0.0.1:30141 root@office.example.com');
  assert.equal(tunnelCommand({ host: '[2001:db8::7]', port: 2222, user: 'root' }, '[::1]', 8443), 'ssh -N -L 8443:[::1]:8443 -p 2222 root@2001:db8::7');
  assert.equal(tunnelCommand({ host: 'srv', port: 22, user: 'o\'neil' }, 'localhost', 30141), `ssh -N -L 30141:localhost:30141 'o'\\''neil@srv'`);
});

// The host's key comes back over SSH only: it goes to addHost or updateHost and nowhere else — not in what the page
// gets back (success or any failure), not in an event, not in the console.
test('connecting to an existing host: its key is never in a result, an event or the console', async () => {
  const running = 'a'.repeat(64);
  const http = 'c'.repeat(64);
  const printed: string[] = [];
  const originals = { error: console.error, warn: console.warn, log: console.log, info: console.info };
  for (const name of ['error', 'warn', 'log', 'info'] as const) {
    console[name] = (...args: unknown[]) => { printed.push(args.map(arg => arg instanceof Error ? `${arg.message}\n${arg.stack}` : String(arg)).join(' ')); };
  }
  const results: unknown[] = [];
  const keys: string[] = [];
  try {
    for (const deps of [{}, { addHost: async () => ({ ok: false as const, code: 'unreachable' as const, message: 'x' }) },
      { addHost: async () => ({ ok: false as const, code: 'key-rejected' as const, message: '密钥不对' }) },
      { addHost: async () => { throw new Error('addHost blew up'); } }]) {
      const server = await sshServer({ env: { FAKE_PROBE: '401' } });
      stations(server, [[running, 'https://office.example.com:8443'], [http, 'http://127.0.0.1:30141']]);
      const { core, calls, events } = installer(deps as Partial<RemoteInstallDeps>);
      try {
        const id = await session(core, server);
        results.push(await core.hosts(1, id));
        results.push(await core.connectExisting(1, id, { container: running, name: '办公室' }).catch(error => (error as Error).message));
        const again = await session(core, server);
        results.push(await core.connectExisting(1, again, { container: http, name: '本地' }).catch(error => (error as Error).message));
        results.push(...events);
        keys.push(...calls.add.map(input => input.key));
      } finally { await server.close(); }
    }
  } finally { Object.assign(console, originals); }
  // The key did reach addHost, so its absence below is not for want of reading it.
  assert.ok(keys.length > 0 && keys.every(key => key === 'station key ✓'), JSON.stringify(keys));
  assert.ok(!JSON.stringify(results).includes('station key'), JSON.stringify(results));
  assert.ok(!printed.join('\n').includes('station key'), printed.join('\n'));
});

test('HTTPS: the host\'s internal CA is read from its own Caddy front and goes with it; HTTP reads none; none to read adds nothing', async () => {
  const caScripts = (server: Server) => server.execs.filter(exec => exec.script.includes('/data/caddy/pki/authorities/local/root.crt'));
  // An HTTPS install: the front of the project named after the data directory, after the installer, before the add.
  let server = await sshServer();
  let made = installer();
  try {
    const id = await session(made.core, server);
    const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    assert.deepEqual(await made.done(started.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(made.calls.add[0].ca, ca);
    const project = `pf-station-${createHash('sha256').update(`${server.dir}/home/polyforge/data`).digest('hex').slice(0, 24)}`;
    assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8'), `${project}\n`);
    assert.equal(caScripts(server).length, 1);
    // Read-only: docker exec … cat, never the key beside it.
    assert.ok(!caScripts(server)[0].script.includes('root.key'));
  } finally { await server.close(); }
  // HTTP (only on a loopback host: another is refused before anything runs): no front, nothing read, nothing trusted.
  server = await sshServer({ env: { FAKE_ORIGIN: 'http://localhost:8080' } });
  made = installer();
  try {
    const id = await session(made.core, server);
    const runs = server.execs.length;
    assert.deepEqual(await made.core.install(1, id, { name: '办公室', plan: { ...plan, scheme: 'http', port: 8080 }, key: { kind: 'new', key: 'k-0123456789' } }),
      { ok: false, code: 'invalid', message: '远程主机只能用 HTTPS；HTTP 只用于 localhost、127.0.0.0/8 或 ::1。', field: 'address' });
    assert.equal(server.execs.length, runs);
    const started = await made.core.install(1, id, { name: '办公室', plan: { ...plan, scheme: 'http', host: 'localhost', port: 8080 }, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    assert.deepEqual(await made.done(started.run), { ok: true, id: 'r-00000000000000aa' });
    assert.equal(made.calls.add[0].ca, undefined);
    assert.equal(caScripts(server).length, 0);
  } finally { await server.close(); }
  // An HTTPS install whose front has no CA to read (tried three times): installed, but not added; the page says why.
  for (const missing of [false, ipLeaf.pem] as const) {
    server = await sshServer({ ca: missing });
    made = installer();
    try {
      const id = await session(made.core, server);
      const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
      assert.ok(started.ok, JSON.stringify(started));
      assert.deepEqual(await made.done(started.run), { ok: false, code: 'remote-failed',
        message: '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。',
        fix: 'docker ps --filter label=com.docker.compose.service=caddy' });
      assert.deepEqual(made.calls.add, []);
      assert.equal(caScripts(server).length, 3);
    } finally { await server.close(); }
  }
  // Connecting to an existing HTTPS host: its own project's front; one without a front connects as before, without a CA.
  for (const front of [true, false]) {
    server = await sshServer({ ca: front ? caRoot.pem : false });
    made = installer();
    try {
      stations(server, [['a'.repeat(64), 'https://office.example.com:8443'], ['c'.repeat(64), 'http://lab.example.com:8080']]);
      let id = await session(made.core, server);
      assert.ok((await made.core.hosts(1, id)).ok);
      assert.deepEqual(await made.core.connectExisting(1, id, { container: 'a'.repeat(64), name: '办公室' }), { ok: true, id: 'r-00000000000000aa' });
      assert.equal(made.calls.add[0].ca, front ? ca : undefined);
      if (front) assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8'), `pf-station-${'a'.repeat(24)}\n`);
      id = await session(made.core, server);
      assert.ok((await made.core.hosts(1, id)).ok);
      const reads = caScripts(server).length;
      assert.deepEqual(await made.core.connectExisting(1, id, { container: 'c'.repeat(64), name: '实验室' }), { ok: true, id: 'r-00000000000000aa' });
      assert.equal(made.calls.add[1].ca, undefined);
      assert.equal(caScripts(server).length, reads);
    } finally { await server.close(); }
  }
});

test('listDirectories: refused for a malformed request or a host without a saved SSH target', async () => {
  const office = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://office.example.com:8443' };
  const made = installer({ saved: () => [office] });
  for (const [id, path] of [['office', '.'], [office.id, 'relative'], [office.id, ''], [office.id, '/a\nb']]) {
    assert.equal(code(await made.core.listDirectories(1, id, path)), 'invalid');
  }
  assert.equal(code(await made.core.listDirectories(1, office.id, '/srv')), 'not-found');
  assert.equal(code(await made.core.listDirectories(1, 'r-00000000000000cc', '/srv')), 'not-found');
});

test('fetchHostCa: a saved HTTPS host\'s CA read again over its saved SSH target, then trusted; refusals', async () => {
  const server = await sshServer();
  const office = { id: 'r-00000000000000aa', name: '办公室', origin: 'https://office.example.com:8443' };
  const saved = [office, { id: 'r-00000000000000bb', name: '实验室', origin: 'http://lab.example.com:8080' }];
  const trusted: [string, string][] = [];
  const trustCa: RemoteInstallDeps['trustCa'] = async (id, pem) => { trusted.push([id, pem]); return { ok: true }; };
  const made = installer({ saved: () => saved, trustCa });
  try {
    stations(server, [['a'.repeat(64), office.origin]]);
    // A host installed over SSH has its target saved (an install here); a host added by hand has none.
    const id = await session(made.core, server);
    const started = await made.core.install(1, id, { name: '办公室', plan, key: { kind: 'new', key: 'k-0123456789' } });
    assert.ok(started.ok, JSON.stringify(started));
    await made.done(started.run);
    assert.deepEqual(await made.core.targets(), { [office.id]: server.target });
    // The front's CA changed (its data volume made anew): read again, trusted, its fingerprint said.
    writeFileSync(join(server.dir, 'caddy-root'), otherRoot.pem);
    assert.deepEqual(await made.core.fetchHostCa(1, office.id), { ok: true, fingerprint: hostCa(otherRoot.pem)!.fingerprint });
    assert.deepEqual(trusted, [[office.id, hostCa(otherRoot.pem)!.pem]]);
    assert.equal(readFileSync(join(server.dir, 'caddy-projects'), 'utf8').trim().split('\n').at(-1), `pf-station-${'a'.repeat(24)}`);
    // Refused: not an id, an unknown host, one without a saved target, an HTTP host, a server without the front.
    assert.equal(code(await made.core.fetchHostCa(1, 'office')), 'invalid');
    assert.equal(code(await made.core.fetchHostCa(1, 'r-00000000000000cc')), 'not-found');
    assert.equal(code(await made.core.fetchHostCa(1, 'r-00000000000000bb')), 'not-found');
    const http = installer({ userData: made.userData, saved: () => [{ ...office, origin: 'http://office.example.com:8080' }], trustCa });
    assert.deepEqual(await http.core.fetchHostCa(1, office.id), { ok: false, code: 'invalid', message: '这台主机用 HTTP 访问，没有 HTTPS 证书。' });
    rmSync(join(server.dir, 'caddy-root'));
    assert.deepEqual(await made.core.fetchHostCa(1, office.id), { ok: false, code: 'remote-failed',
      message: '没取回主机的 HTTPS 证书，未添加；确认 Caddy 在运行后重试。',
      fix: 'docker ps --filter label=com.docker.compose.service=caddy' });
    // The host is no longer on the server at its address.
    writeFileSync(join(server.dir, 'caddy-root'), caRoot.pem);
    stations(server, [['a'.repeat(64), 'https://elsewhere.example.com']]);
    assert.equal(code(await made.core.fetchHostCa(1, office.id)), 'remote-failed');
    assert.equal(trusted.length, 1);
    // Without the main process's trustCa: not offered.
    const old = installer({ userData: made.userData, saved: () => saved });
    assert.equal(code(await old.core.fetchHostCa(1, office.id)), 'not-found');
  } finally { await server.close(); }
});
