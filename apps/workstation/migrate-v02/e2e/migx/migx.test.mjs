// carries: workstation/service/migrations.ts, workstation/service/migration-ssh.ts, workstation/service/migration-samehost.ts, workstation/service/migration-scripts.ts, workstation/service/import-v02-upload.ts, workstation/service/station.ts
// 数据迁移 between two "machines" in throwaway containers (lanes/D29/MIGX-DESIGN/design.md §2–§5, §7), against the real
// station: each target host B is the service started from this tree (src.ts) in a container, with the host login, the
// same-origin rule and admitted writes, a real Pi on a local model stand-in for the import conversation. run.sh builds
// the images (images/) and runs this file; skipped unless PF_MIGX_PREFIX is set. Two tests:
//   across machines  a source machine (sshd) and B on one internal network: password login and a wrong password, the
//                    package search, kill -9 of B mid-transfer and the resume from the .part, 导入 and the conversation
//                    opened, the package already in place, a 15 s network drop, cancel (the .part and the key line gone),
//                    the one-line command and the key refused after the login (409 auth-failed → needs-auth), IPv6
//   one machine      a Docker-in-Docker machine (its /var/lib/docker a named volume) with the old container and B
//                    (bind-mounted workspace, uid 1000): the direct write (docker cp → mv → sha256 → chown), 导入 and the
//                    conversation, kill -9 of B mid-copy and the redo, cancel mid-copy; a B on a named volume falls back
//                    to the stream
// Every container, network and volume is named PF_MIGX_PREFIX… and labelled org.polyforge.e2e=migx; each test removes
// what it made by name. Environment: PF_MIGX_PREFIX, PF_MIGX_SSHD_IMAGE, PF_MIGX_DIND_IMAGE, PF_MIGX_PI (Pi's package
// directory), PF_MIGX_ONLY (cross|machine, optional).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const P = process.env.PF_MIGX_PREFIX;
const SSHD = process.env.PF_MIGX_SSHD_IMAGE ?? `${P}sshd:1`;
const DIND = process.env.PF_MIGX_DIND_IMAGE ?? `${P}dind:1`;
const ONLY = process.env.PF_MIGX_ONLY;
const skip = !P ? 'needs PF_MIGX_PREFIX (run.sh)' : !process.env.PF_MIGX_PI ? 'needs PF_MIGX_PI (Pi\'s package directory)' : false;
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', '..', '..', '..');
const label = ['--label', 'org.polyforge.e2e=migx'];
const NET = `${P}net`;
const subnet4 = '10.213.58';
const subnet6 = 'fd00:4d49:4758:';

const docker = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: 'pipe' }).trim();
const quiet = args => { try { docker(args); } catch { /* already gone */ } };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const tag = id => new RegExp(`pf-migx:${id}:`);

/** An export package: manifest.json first, then `size` random bytes, gzipped (migrations-fixture.ts writePackage). */
function makePackage(dir, size, name) {
  const header = (file, length) => {
    const block = Buffer.alloc(512);
    block.write(file, 0); block.write('0000644\0', 100); block.write('0000000\0', 108); block.write('0000000\0', 116);
    block.write(`${length.toString(8).padStart(11, '0')}\0`, 124); block.write('00000000000\0', 136); block.write('        ', 148);
    block.write('0', 156); block.write('ustar\0', 257); block.write('00', 263);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    return block;
  };
  const manifest = Buffer.from(JSON.stringify({ format: 'pf-v02-export/1', exportId: 'migx', createdAt: '2026-12-04T01:02:03Z',
    source: { environment: 'v0.2-workstation', workspace: '/workspace/demo' }, totals: { entries: 1, bytes: size }, entries: [{ path: 'files/a', size }] }));
  const pad = n => Buffer.alloc((512 - n % 512) % 512);
  const bytes = gzipSync(Buffer.concat([header('manifest.json', manifest.length), manifest, pad(manifest.length),
    header('files/a', size), randomBytes(size), pad(size), Buffer.alloc(1024)]), { level: 1 });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
  writeFileSync(join(dir, `${name}.sha256`), `${sha(bytes)}  ${name}\n`);
  return { path: join(dir, name), name, size: bytes.length, digest: sha(bytes) };
}

/**
 * What a target host's container runs (start-b.sh): Pi's settings for the model stand-in, the one workspace w1
 * registered, the stand-in on 127.0.0.1:8080, then the station from this tree's source.
 */
const startScript = `#!/bin/sh
set -e
export PATH=/srv/b/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mkdir -p "$HOME/.pi/agent" "$PF_STATION_STATE" "$PF_STATION_WORKSPACE/w1"
printf '%s' '{"providers":{"fixture":{"baseUrl":"http://127.0.0.1:8080/v1","api":"openai-completions","apiKey":"fixture-key","models":[{"id":"mige-model"}]}}}' > "$HOME/.pi/agent/models.json"
printf '%s' '{"defaultProvider":"fixture","defaultModel":"mige-model","defaultThinkingLevel":"off","retry":{"enabled":false}}' > "$HOME/.pi/agent/settings.json"
[ -f "$PF_STATION_STATE/workspaces.json" ] || printf '{"version":1,"workspaces":[{"path":"%s/w1","name":"w1","addedAt":"2026-12-04T00:00:00.000Z"}]}\\n' "$PF_STATION_WORKSPACE" > "$PF_STATION_STATE/workspaces.json"
node /srv/b/models.mjs --port 8080 --host 127.0.0.1 --log "$HOME/models.jsonl" &
exec node --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /srv/b/repo/apps/workstation/service/src.ts
`;

/** B's files, copied into a container at /srv/b: node, the service and what it imports, Pi, the model stand-in. */
function stagePayload(dir) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  cpSync(process.execPath, join(dir, 'bin', 'node'));
  for (const rel of ['package.json', 'tsconfig.base.json']) cpSync(join(repo, rel), join(dir, 'repo', rel));
  for (const rel of ['apps/workstation/service', 'apps/client/src/shared']) {
    cpSync(join(repo, rel), join(dir, 'repo', rel), { recursive: true, filter: source => !source.includes('node_modules') });
  }
  cpSync(process.env.PF_MIGX_PI, join(dir, 'pi'), { recursive: true, verbatimSymlinks: true });
  cpSync(join(here, '..', 'models.mjs'), join(dir, 'models.mjs'));
  writeFileSync(join(dir, 'start-b.sh'), startScript);
  chmodSync(join(dir, 'start-b.sh'), 0o755);
  return dir;
}

/** The environment of a target host's station (B), reached at `origin`. */
function stationEnv(origin, password, port = 30141) {
  return ['-e', `PF_STATION_PASSWORD=${password}`, '-e', `PF_STATION_ORIGIN=${origin}`, '-e', 'PF_STATION_HOST=0.0.0.0',
    '-e', `PF_STATION_PORT=${port}`, '-e', 'PF_STATION_WORKSPACE=/workspace', '-e', 'HOME=/tmp/h', '-e', 'PF_STATION_STATE=/tmp/h/state',
    '-e', 'PF_STATION_PI=/srv/b/pi/dist/bundle/cli.js', '-e', 'PF_STATION_PF=/srv/b/bin/no-pf'];
}

/** A target host's station over HTTP: the host login (again after a restart), same origin, JSON. */
class Station {
  constructor(origin, password) {
    this.origin = origin;
    this.password = password;
    this.cookie = '';
  }

  async up(seconds = 90) {
    for (const end = Date.now() + seconds * 1000; ;) {
      try { if ((await fetch(`${this.origin}/api/web-auth`)).ok) break; } catch { /* not yet */ }
      if (Date.now() > end) throw new Error(`${this.origin} never served`);
      await delay(250);
    }
    await this.login();
  }

  async login() {
    const res = await fetch(`${this.origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin: this.origin },
      body: JSON.stringify({ password: this.password }) });
    assert.equal(res.status, 200, `login to ${this.origin}`);
    this.cookie = res.headers.get('set-cookie').split(';')[0];
  }

  async call(method, path, body, again = true) {
    let res;
    try {
      res = await fetch(`${this.origin}${path}`, { method, headers: { cookie: this.cookie, origin: this.origin,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (error) { return { status: 0, body: { error: String(error) } }; }
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = { text }; }
    if (res.status === 401 && again && parsed.code === undefined) { await this.login(); return this.call(method, path, body, false); }
    return { status: res.status, body: parsed };
  }

  async ok(method, path, body) {
    const answer = await this.call(method, path, body);
    assert.equal(answer.status, 200, `${method} ${path}: ${JSON.stringify(answer.body).slice(0, 600)}`);
    return answer.body;
  }

  async job(id) { return (await this.ok('GET', `/api/migrations/${id}`)).job; }

  async until(id, done, ms = 180_000) {
    let job = {};
    for (const end = Date.now() + ms; Date.now() < end;) {
      const answer = await this.call('GET', `/api/migrations/${id}`);
      if (answer.status === 200) {
        job = answer.body.job;
        if (done(job)) return job;
      }
      await delay(100);
    }
    assert.fail(`job ${id} never reached the expected state: ${JSON.stringify(job).slice(0, 800)}`);
  }

  /** 导入 on an importable job; the conversation it opened is listed and opens, and the stand-in answered it. */
  async importAndOpen(id, digest) {
    const done = await this.ok('POST', `/api/migrations/${id}/import`);
    assert.equal(done.job.status, 'imported');
    assert.equal(done.job.import.importId, digest);
    assert.equal(done.session.harness, 'pi', JSON.stringify(done.session));
    assert.equal(done.job.import.sessionId, done.session.id);
    const listed = (await this.ok('GET', '/api/sessions')).sessions.find(row => row.id === done.session.id);
    assert.equal(listed?.name, `导入 v0.2 数据 · ${digest.slice(0, 8)}`);
    assert.equal(listed.cwd, '/workspace/w1');
    let context = [];
    for (const end = Date.now() + 120_000; Date.now() < end;) {
      const opened = await this.call('GET', `/api/sessions/${done.session.id}?tail=200`);
      assert.equal(opened.status, 200, JSON.stringify(opened.body).slice(0, 400));
      context = opened.body.context ?? [];
      if (JSON.stringify(context).includes('答')) break;
      await delay(500);
    }
    assert.match(JSON.stringify(context), /答/, 'the import conversation got the stand-in\'s answer');
    return done;
  }
}

const sshSource = (host, port = 22) => ({ kind: 'ssh', host, port, user: 'root', label: `root@${host.includes(':') ? `[${host}]` : host}` });

test('across machines: password, kill -9 of B and the resume, 导入, already in place, a 15 s drop, cancel, the one-line command and a refused key, IPv6',
  { skip: skip || (ONLY && ONLY !== 'cross' && `PF_MIGX_ONLY=${ONLY}`), timeout: 900_000 }, async t => {
    const work = mkdtempSync(join(tmpdir(), 'migx-e2e-cross-'));
    const src = `${P}oldbox`;
    const hostb = `${P}hostb`;
    const ip = `${subnet4}.10`;
    const ip6 = `${subnet6}:10`;
    const bip = `${subnet4}.20`;
    t.after(() => {
      quiet(['rm', '-f', src, hostb]);
      quiet(['network', 'rm', NET]);
      rmSync(work, { recursive: true, force: true });
    });
    docker(['network', 'create', ...label, '--internal', '--ipv6', '--subnet', `${subnet4}.0/24`, '--subnet', `${subnet6}:/64`, NET]);
    docker(['run', '-d', ...label, '--name', src, '--hostname', 'oldbox', '--network', NET, '--ip', ip, '--ip6', ip6, SSHD]);
    docker(['exec', '-i', src, 'chpasswd'], 'root:pw-migx-e2e\n');
    // A throttle in front of tail on the source (/etc/pf-migx-throttle: ms per MiB), so a transfer lasts long enough to break.
    docker(['exec', '-i', src, 'sh', '-c', 'cat > /usr/local/bin/tail && chmod 755 /usr/local/bin/tail'], ['#!/bin/sh',
      'ms=$(cat /etc/pf-migx-throttle 2>/dev/null)', '[ -n "$ms" ] || exec /usr/bin/tail "$@"',
      `/usr/bin/tail "$@" | perl -e 'my $ms = shift; $| = 1; while (read(STDIN, my $b, 1048576)) { print $b; select(undef, undef, undef, $ms / 1000) }' "$ms"`, ''].join('\n'));
    const throttle = ms => docker(['exec', src, 'sh', '-c', ms ? `echo ${ms} > /etc/pf-migx-throttle` : 'rm -f /etc/pf-migx-throttle']);
    const pkg = makePackage(join(work, 'pkg'), 96 * 1024 * 1024, 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz');
    const remoteDir = '/root/pf-v02-export/20261204T010203Z-1a2b3c4d';
    docker(['exec', src, 'mkdir', '-p', remoteDir]);
    docker(['cp', pkg.path, `${src}:${remoteDir}/`]);
    docker(['cp', `${pkg.path}.sha256`, `${src}:${remoteDir}/`]);
    const remote = `${remoteDir}/${pkg.name}`;
    const keys = () => docker(['exec', src, 'sh', '-c', 'cat /root/.ssh/authorized_keys 2>/dev/null || true']);

    const password = randomBytes(12).toString('base64url');
    const origin = `http://${bip}:30141`;
    docker(['create', ...label, '--name', hostb, '--hostname', 'newhost', '--network', NET, '--ip', bip, ...stationEnv(origin, password), SSHD, 'sh', '/srv/b/start-b.sh']);
    docker(['cp', `${stagePayload(join(work, 'b'))}/.`, `${hostb}:/srv/b`]);
    docker(['start', hostb]);
    const b = new Station(origin, password);
    await b.up();
    const placedDir = `/workspace/w1/v02-import/${pkg.digest.slice(0, 8)}`;
    const placed = `${placedDir}/package/${pkg.name}`;
    const inB = (...args) => docker(['exec', hostb, ...args]);
    const exists = path => inB('sh', '-c', `test -e '${path}' && echo yes || echo no`) === 'yes';
    const create = async (host = ip) => (await b.ok('POST', '/api/migrations', { workspace: '/workspace/w1', source: sshSource(host) })).job;
    const loggedIn = async (host = ip) => {
      const job = await create(host);
      assert.match(job.hostKey.fingerprint, /^SHA256:/);
      return (await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'pw-migx-e2e', confirmHostKey: true })).job;
    };

    await t.test('password login (a wrong one refused), the package found, kill -9 of B mid-transfer, the next B resumes from the .part', async () => {
      const job = await create();
      assert.equal(job.status, 'login');
      const wrong = await b.call('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'nope', confirmHostKey: true });
      assert.deepEqual([wrong.status, wrong.body.code], [401, 'auth-failed']);
      const ready = (await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'password', password: 'pw-migx-e2e', confirmHostKey: true })).job;
      assert.deepEqual([ready.status, ready.docker], ['ready', 'absent']);
      assert.match(keys(), new RegExp(`^restrict,expiry-time="\\d{12}" ssh-ed25519 \\S+ pf-migx:${job.id}:newhost$`, 'm'));
      const found = (await b.ok('GET', `/api/migrations/${job.id}/packages`)).packages;
      assert.deepEqual(found.map(row => [row.path, row.size, row.sha256, row.manifest?.environment]), [[remote, pkg.size, pkg.digest, 'v0.2-workstation']]);
      throttle(100);
      const started = (await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote })).job;
      assert.equal(started.transport, 'stream');
      const before = await b.until(job.id, row => row.progress?.received > 20 * 1024 * 1024);
      docker(['kill', '-s', 'KILL', hostb]);
      throttle(undefined);
      docker(['start', hostb]);
      await b.up();
      const resumed = await b.job(job.id);
      assert.ok(resumed.progress.received >= before.progress.received && resumed.progress.received < pkg.size, JSON.stringify(resumed.progress));
      const done = await b.until(job.id, row => row.status === 'importable' && row.keyRemoved === true);
      assert.equal(done.package.sha256, pkg.digest);
      assert.equal(inB('sha256sum', placed).split(' ')[0], pkg.digest);
      assert.equal(exists(`/workspace/w1/v02-import/.part-${job.id}`), false);
      assert.doesNotMatch(keys(), tag(job.id));
    });

    await t.test('导入 opens the import conversation; a new job for the same package finds it in place', async () => {
      const listed = (await b.ok('GET', '/api/migrations')).jobs;
      const first = listed.find(row => row.status === 'importable');
      await b.importAndOpen(first.id, pkg.digest);
      const job = await loggedIn();
      const started = (await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote })).job;
      assert.deepEqual([started.status, started.transport, started.package.sha256], ['importable', undefined, pkg.digest]);
      assert.equal((await b.ok('DELETE', `/api/migrations/${job.id}`)).ok, true);
      assert.equal(exists(placed), true, 'deleting a job never deletes the package');
      inB('rm', '-rf', placedDir);
    });

    await t.test('the source drops off the network for 15 s: reconnecting, then resumed and verified', async () => {
      const job = await loggedIn();
      throttle(100);
      await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
      await b.until(job.id, row => row.progress?.received > 10 * 1024 * 1024);
      docker(['network', 'disconnect', NET, src]);
      try {
        const down = await b.until(job.id, row => row.status === 'reconnecting', 60_000);
        assert.equal(down.error.code, 'disconnected');
        await delay(15_000);
      } finally { docker(['network', 'connect', '--ip', ip, '--ip6', ip6, NET, src]); }
      throttle(undefined);
      await b.until(job.id, row => row.status === 'importable' && row.keyRemoved === true);
      assert.equal(inB('sha256sum', placed).split(' ')[0], pkg.digest);
      inB('rm', '-rf', placedDir);
    });

    await t.test('cancel mid-transfer: the .part and the key line on the source go', async () => {
      const job = await loggedIn();
      throttle(100);
      await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
      await b.until(job.id, row => row.progress?.received > 5 * 1024 * 1024);
      const canceled = (await b.ok('POST', `/api/migrations/${job.id}/cancel`)).job;
      throttle(undefined);
      assert.deepEqual([canceled.status, canceled.keyRemoved], ['canceled', true]);
      assert.equal(exists(`/workspace/w1/v02-import/.part-${job.id}`), false);
      assert.doesNotMatch(keys(), tag(job.id));
    });

    await t.test('the one-line command installs the key; refused after the login: 409 auth-failed, the job needs-auth', async () => {
      const job = await create();
      docker(['exec', src, 'sh', '-c', job.oneLiner]);
      assert.match(keys(), new RegExp(`^restrict,expiry-time="\\d{12}Z" ssh-ed25519 \\S+ pf-migx:${job.id}:newhost$`, 'm'));
      assert.equal((await b.ok('POST', `/api/migrations/${job.id}/login`, { method: 'installed', confirmHostKey: true })).job.status, 'ready');
      docker(['exec', src, 'sed', '-i', `/pf-migx:${job.id}:/d`, '/root/.ssh/authorized_keys']);
      const refused = await b.call('GET', `/api/migrations/${job.id}/packages`);
      assert.deepEqual([refused.status, refused.body.code], [409, 'auth-failed'], JSON.stringify(refused.body));
      const stuck = await b.job(job.id);
      assert.deepEqual([stuck.status, stuck.error?.code], ['needs-auth', 'auth-failed']);
      assert.equal((await b.ok('DELETE', `/api/migrations/${job.id}`)).ok, true);
    });

    await t.test('an IPv6 address: host key, login, package and transfer', async () => {
      const job = await loggedIn(ip6);
      assert.equal(job.status, 'ready');
      assert.equal(job.source.host, ip6);
      const found = (await b.ok('GET', `/api/migrations/${job.id}/packages`)).packages;
      assert.deepEqual(found.map(row => row.sha256), [pkg.digest]);
      await b.ok('POST', `/api/migrations/${job.id}/start`, { path: remote });
      await b.until(job.id, row => row.status === 'importable' && row.keyRemoved === true);
      assert.equal(inB('sha256sum', placed).split(' ')[0], pkg.digest);
      assert.doesNotMatch(keys(), tag(job.id));
    });
  });

test('one machine (Docker in Docker): the direct write owned by B, 导入, kill -9 of B mid-copy and the redo, cancel; a named volume falls back',
  { skip: skip || (ONLY && ONLY !== 'machine' && `PF_MIGX_ONLY=${ONLY}`), timeout: 1_200_000 }, async t => {
    const work = mkdtempSync(join(tmpdir(), 'migx-e2e-machine-'));
    const M = `${P}machine`;
    const volume = `${P}machine-docker`;
    const mip = `${subnet4}.30`;
    t.after(() => {
      quiet(['rm', '-f', M]);
      quiet(['volume', 'rm', volume]);
      quiet(['network', 'rm', NET]);
      rmSync(work, { recursive: true, force: true });
    });
    docker(['network', 'create', ...label, '--internal', '--subnet', `${subnet4}.0/24`, NET]);
    docker(['volume', 'create', ...label, volume]);
    docker(['run', '-d', ...label, '--name', M, '--hostname', 'machine', '--privileged', '--network', NET, '--ip', mip, '-v', `${volume}:/var/lib/docker`, DIND]);
    for (let i = 0; ; i++) {
      try { docker(['exec', M, 'docker', 'info', '--format', '{{.ID}}']); break; } catch { if (i > 90) throw new Error('dockerd in the machine never came up'); }
      await delay(1000);
    }
    execFileSync('bash', ['-o', 'pipefail', '-c', 'docker save "$1" | docker exec -i "$2" docker load', '_', SSHD, M], { stdio: 'ignore' });
    const mx = (...args) => docker(['exec', M, ...args]);
    docker(['cp', `${stagePayload(join(work, 'b'))}/.`, `${M}:/srv/b`]);
    mx('sh', '-c', 'mkdir -p /srv/ws/w1/v02-import && chown -R 1000:1000 /srv/ws');
    const name = 'pf-v02-export-20261204T020304Z-5e6f7a8b.tar.gz';
    mx('docker', 'run', '-d', '--name', 'v02', SSHD, 'sleep', 'infinity');
    const v02 = mx('docker', 'inspect', '-f', '{{.Id}}', 'v02');
    const digest = mx('docker', 'exec', 'v02', 'sh', '-c',
      `mkdir -p /root/pf-v02-export && head -c 3072M /dev/urandom > /root/pf-v02-export/${name} && cd /root/pf-v02-export && sha256sum ${name} > ${name}.sha256 && cut -d' ' -f1 ${name}.sha256`);
    const path = `/root/pf-v02-export/${name}`;
    const password = randomBytes(12).toString('base64url');
    // B as the Linux installer runs it: uid 1000 (PF_STATION_USER), the workspace a bind mount of a machine directory.
    mx('docker', 'run', '-d', '--name', 'hostB', '--hostname', 'newhost', '--user', '1000:1000', '-e', 'PF_STATION_USER=1000:1000',
      ...stationEnv(`http://${mip}:30141`, password), '-v', '/srv/ws:/workspace', '-v', '/srv/b:/srv/b:ro', '-p', '30141:30141', SSHD, 'sh', '/srv/b/start-b.sh');
    // The same B on a named volume.
    mx('docker', 'run', '-d', '--name', 'hostV', '--hostname', 'volhost', '-e', 'PF_STATION_USER=1000:1000',
      ...stationEnv(`http://${mip}:30142`, password, 30142), '-v', `${P}wsvol:/workspace`, '-v', '/srv/b:/srv/b:ro', '-p', '30142:30142', SSHD, 'sh', '/srv/b/start-b.sh');
    const gateway = mx('docker', 'network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}');
    const b = new Station(`http://${mip}:30141`, password);
    await b.up();
    const W = '/srv/ws/w1/v02-import';
    const final = `${W}/${digest.slice(0, 8)}/package/${name}`;
    const machineKeys = () => mx('sh', '-c', 'cat /root/.ssh/authorized_keys 2>/dev/null || true');
    /** A job logged in to the machine as root, its key installed by the one-line command typed there. */
    const loggedIn = async station => {
      const { job } = await station.ok('POST', '/api/migrations', { workspace: '/workspace/w1', source: sshSource(gateway) });
      mx('sh', '-c', job.oneLiner);
      return (await station.ok('POST', `/api/migrations/${job.id}/login`, { method: 'installed', confirmHostKey: true })).job;
    };
    const copies = () => mx('sh', '-c', 'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline 2>/dev/null; echo; done | grep -c "^docker cp " || true');
    const left = file => mx('sh', '-c', `test -e '${file}' && echo left || echo none`);
    /** Waits on the machine until job `id`'s copy has written something, then runs `then` there. */
    const whenCopying = (id, then = 'true') => new Promise((resolve, reject) => {
      const waiter = spawn('docker', ['exec', M, 'sh', '-c',
        `i=0; while [ ! -s ${W}/.part-${id} ]; do i=$((i+1)); [ $i -gt 6000 ] && exit 9; sleep 0.005; done; ${then}`], { stdio: 'ignore' });
      waiter.on('exit', code => code === 0 ? resolve() : reject(new Error(`the copy of ${id} never started (${code})`)));
    });
    const clean = () => mx('rm', '-rf', `${W}/${digest.slice(0, 8)}`);

    await t.test('every condition holds: docker cp into the bind mount, moved, checked, owned by 1000:1000; 导入 opens the conversation', async () => {
      const job = await loggedIn(b);
      assert.deepEqual([job.status, job.sameMachine, job.docker], ['ready', true, 'direct']);
      const listed = (await b.ok('GET', `/api/migrations/${job.id}/containers`)).containers;
      const self = mx('docker', 'inspect', '-f', '{{.Id}}', 'hostB');
      assert.ok(listed.some(row => row.id === v02), 'the old container is listed');
      assert.ok(!listed.some(row => row.id === self), 'B itself is not');
      const started = (await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path })).job;
      assert.deepEqual([started.transport, started.fallbackReason], ['samehost', undefined]);
      const done = await b.until(job.id, row => row.status === 'importable' && row.keyRemoved === true, 300_000);
      assert.equal(done.package.sha256, digest);
      assert.equal(mx('stat', '-c', '%u:%g', final, dirname(final), dirname(dirname(final))), '1000:1000\n1000:1000\n1000:1000');
      assert.equal(mx('sha256sum', final).split(' ')[0], digest);
      assert.equal(left(`/tmp/pf-migx-${job.id}.pid`), 'none');
      assert.doesNotMatch(machineKeys(), tag(job.id));
      await b.importAndOpen(job.id, digest);
    });

    await t.test('kill -9 of B mid-copy: the next B kills the old copy through its pidfile and redoes it', async () => {
      clean();
      const job = await loggedIn(b);
      const killed = whenCopying(job.id, 'docker kill -s KILL hostB');
      await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path });
      await killed;
      mx('docker', 'start', 'hostB');
      await b.up();
      await b.until(job.id, row => row.status === 'importable', 300_000);
      assert.equal(mx('sha256sum', final).split(' ')[0], digest);
      assert.equal(mx('stat', '-c', '%u:%g', final), '1000:1000');
      assert.equal(copies(), '0');
      assert.equal(left(`/tmp/pf-migx-${job.id}.pid`), 'none');
      assert.equal(mx('sh', '-c', `ls -A ${W} | grep -c '^\\.part-' || true`), '0');
    });

    await t.test('cancel mid-copy: the copy is killed and its .part removed', async () => {
      clean();
      const job = await loggedIn(b);
      const copying = whenCopying(job.id);
      await b.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path });
      await copying;
      const canceled = (await b.ok('POST', `/api/migrations/${job.id}/cancel`)).job;
      assert.deepEqual([canceled.status, canceled.keyRemoved], ['canceled', true]);
      assert.equal(copies(), '0');
      await delay(1500);
      assert.equal(mx('sh', '-c', `ls -A ${W} | grep -c '^\\.part-' || true`), '0');
      assert.equal(left(`${W}/${digest.slice(0, 8)}`), 'none');
      assert.equal(left(`/tmp/pf-migx-${job.id}.pid`), 'none');
      assert.doesNotMatch(machineKeys(), tag(job.id));
    });

    await t.test('a target host on a named volume falls back to the stream and still lands the package', async () => {
      const v = new Station(`http://${mip}:30142`, password);
      await v.up();
      const job = await loggedIn(v);
      assert.equal(job.sameMachine, true);
      const started = (await v.ok('POST', `/api/migrations/${job.id}/start`, { container: v02, path })).job;
      assert.deepEqual([started.transport, started.fallbackReason], ['stream', '目标工作空间是命名卷']);
      await v.until(job.id, row => row.status === 'importable' && row.keyRemoved === true, 600_000);
      assert.equal(mx('docker', 'exec', 'hostV', 'sha256sum', `/workspace/w1/v02-import/${digest.slice(0, 8)}/package/${name}`).split(' ')[0], digest);
    });
  });
