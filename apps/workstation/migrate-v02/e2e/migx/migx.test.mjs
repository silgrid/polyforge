// carries: workstation/service/migrations.ts, workstation/service/migration-ssh.ts, workstation/service/migration-samehost.ts, workstation/service/migration-scripts.ts, workstation/service/import-v02-upload.ts, workstation/service/station.ts, workstation/service/env-rebuild.ts, workstation/service/env-declaration.ts, workstation/service/system-packages.ts, workstation/migrate-v02/export-v02.mjs, workstation/migrate-v02/import-v02.mjs
// 数据迁移 between two "machines" in throwaway containers (lanes/D29/MIGX-DESIGN/design.md §2–§5, §7), against the real
// station: each target host B is the service started from this tree (src.ts) in a container, with the host login, the
// same-origin rule and admitted writes, a real Pi on a local model stand-in for the import conversation. run.sh builds
// the images (images/) and runs this file; skipped unless PF_MIGX_PREFIX is set. Two tests:
//   across machines  a source machine (sshd) and B on one internal network: password login and a wrong password, the
//                    package search, kill -9 of B mid-transfer and the resume from the .part, 导入 and the conversation
//                    opened, the package already in place, a 15 s network drop, cancel (the .part and the key line gone),
//                    the one-line command and the key refused after the login (409 auth-failed → needs-auth), IPv6;
//                    then polyforge#319: the export kit put into the machine itself (no container), the real exporter
//                    run there from it writing a v2 package seven levels down (a workspace at /workspace/<a>/<b>/<name>,
//                    outside the login's home) that the search finds, that package carried to B and imported — the
//                    repository cloned from its file://
//                    remote to the same commits, the unpushed commit applied from the bundle — and B's workspace
//                    directory deleted (迁到 says so, a new job and a start answer 409 workspace-dir-missing)
//   one machine      a Docker-in-Docker machine (its /var/lib/docker a named volume) with the old container and B
//                    (bind-mounted workspace, uid 1000): the direct write (docker cp → mv → sha256 → chown), 导入 and the
//                    conversation, kill -9 of B mid-copy and the redo, cancel mid-copy; a B on a named volume falls back
//                    to the stream; a package seven levels down in the old container (a workspace at /root/<a>/<b>/<name>
//                    there) found; then 重建环境 (polyforge#319) on a third B with the machine's Docker: a repository
//                    declaring a system package the host has, an image built from its Dockerfile, a skill and a setup —
//                    the first rebuild installs what is missing, the second finds everything there and skips it, the
//                    health check after each passes, and a second workspace that clones the same repository from 0 lists
//                    the same entries and skips them all
// Every container, network and volume is named PF_MIGX_PREFIX… and labelled org.polyforge.e2e=migx; each test removes
// what it made by name (the rebuild's image lives in the Docker-in-Docker machine only). Environment: PF_MIGX_PREFIX,
// PF_MIGX_SSHD_IMAGE, PF_MIGX_DIND_IMAGE, PF_MIGX_PI (Pi's package directory), PF_MIGX_ONLY (cross|machine, optional).
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { makePackage, piAgent } from './package.mjs';

const P = process.env.PF_MIGX_PREFIX;
const SSHD = process.env.PF_MIGX_SSHD_IMAGE ?? `${P}sshd:2`;
const DIND = process.env.PF_MIGX_DIND_IMAGE ?? `${P}dind:2`;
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
const tag = id => new RegExp(`pf-migx:${id}:`);

/**
 * What a target host's container runs (start-b.sh): Pi's settings for the model stand-in, the one workspace w1
 * registered, the stand-in on 127.0.0.1:8080, then the station from this tree's source — with --conditions=source, as
 * the service's own start script runs it: the workspace packages it imports export their unbuilt src/ only under that
 * condition (dist/ is a build output). A flag of this node only: Pi's children never see it.
 */
const startScript = `#!/bin/sh
set -e
export PATH=/srv/b/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
mkdir -p "$HOME/.pi/agent" "$PF_STATION_STATE" "$PF_STATION_WORKSPACE/w1"
printf '%s' '${JSON.stringify(piAgent.models)}' > "$HOME/.pi/agent/models.json"
printf '%s' '${JSON.stringify(piAgent.settings)}' > "$HOME/.pi/agent/settings.json"
[ -f "$PF_STATION_STATE/workspaces.json" ] || printf '{"version":1,"workspaces":[{"path":"%s/w1","name":"w1","addedAt":"2026-12-04T00:00:00.000Z"}]}\\n' "$PF_STATION_WORKSPACE" > "$PF_STATION_STATE/workspaces.json"
node /srv/b/models.mjs --port 8080 --host 127.0.0.1 --log "$HOME/models.jsonl" &
exec node --conditions=source --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /srv/b/repo/apps/workstation/service/src.ts
`;

/**
 * B's files, copied into a container at /srv/b: node, the service and what it imports — the workspace packages
 * (packages/*) linked under node_modules by their names, as npm links them in this tree, and the registry packages
 * they depend on (pf-core's yaml since dev.30), copied whole with theirs — Pi, the model stand-in.
 */
function stagePayload(dir) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  cpSync(process.execPath, join(dir, 'bin', 'node'));
  for (const rel of ['package.json', 'tsconfig.base.json']) cpSync(join(repo, rel), join(dir, 'repo', rel));
  const packages = readdirSync(join(repo, 'packages')).map(name => `packages/${name}`);
  for (const rel of ['apps/workstation/service', 'apps/client/src/shared', ...packages]) {
    cpSync(join(repo, rel), join(dir, 'repo', rel), { recursive: true, filter: source => !source.includes('node_modules') });
  }
  const manifest = path => JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  const workspace = new Set();
  for (const rel of packages) {
    const name = manifest(join(repo, rel)).name;
    workspace.add(name);
    const link = join(dir, 'repo', 'node_modules', name);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(relative(dirname(link), join(dir, 'repo', rel)), link);
  }
  const pending = ['apps/workstation/service', ...packages].flatMap(rel => Object.keys(manifest(join(repo, rel)).dependencies ?? {}));
  for (const copied = new Set(); pending.length > 0;) {
    const name = pending.pop();
    if (workspace.has(name) || copied.has(name)) continue;
    copied.add(name);
    cpSync(join(repo, 'node_modules', name), join(dir, 'repo', 'node_modules', name), { recursive: true, dereference: true });
    pending.push(...Object.keys(manifest(join(repo, 'node_modules', name)).dependencies ?? {}));
  }
  cpSync(process.env.PF_MIGX_PI, join(dir, 'pi'), { recursive: true, verbatimSymlinks: true });
  cpSync(join(here, '..', 'models.mjs'), join(dir, 'models.mjs'));
  // The Bundle's station/migrate-v02 beside the service, where src.ts's skill path leads (skills/polyforge/../..): the
  // export kit the host hands out (exportKit) and the import script with the exporter whose sha256 it accepts.
  const kit = join(repo, 'apps', 'workstation', 'migrate-v02');
  for (const rel of ['export-v02.mjs', 'import-v02.mjs', 'export-guide.json', 'skills']) {
    cpSync(join(kit, rel), join(dir, 'repo', 'apps', 'workstation', 'service', 'migrate-v02', rel), { recursive: true });
  }
  // The import tests' fake pf (B has neither pf nor an AIHub): what the import script asks pf, answered from a state file.
  cpSync(join(kit, 'test', 'import-fake-pf.mjs'), join(dir, 'fake-pf.mjs'));
  writeFileSync(join(dir, 'bin', 'fake-pf'), '#!/bin/sh\nexec /srv/b/bin/node /srv/b/fake-pf.mjs "$@"\n');
  chmodSync(join(dir, 'bin', 'fake-pf'), 0o755);
  writeFileSync(join(dir, 'start-b.sh'), startScript);
  chmodSync(join(dir, 'start-b.sh'), 0o755);
  // B runs as uid 1000: readable whatever the umask this tree was checked out under (0077 leaves its files 0600).
  execFileSync('chmod', ['-R', 'a+rX', dir]);
  return dir;
}

/** The environment of a target host's station (B), reached at `origin`; `pf` its pf (none by default). */
function stationEnv(origin, password, port = 30141, pf = '/srv/b/bin/no-pf') {
  return ['-e', `PF_STATION_PASSWORD=${password}`, '-e', `PF_STATION_ORIGIN=${origin}`, '-e', 'PF_STATION_HOST=0.0.0.0',
    '-e', `PF_STATION_PORT=${port}`, '-e', 'PF_STATION_WORKSPACE=/workspace', '-e', 'HOME=/tmp/h', '-e', 'PF_STATION_STATE=/tmp/h/state',
    '-e', 'PF_STATION_PI=/srv/b/pi/dist/bundle/cli.js', '-e', `PF_STATION_PF=${pf}`];
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** git with no user or system config, its identity fixed (the test's own fixture repositories). */
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, HOME: cwd,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'migx', GIT_AUTHOR_EMAIL: 'migx@example.test',
  GIT_COMMITTER_NAME: 'migx', GIT_COMMITTER_EMAIL: 'migx@example.test' } }).trim();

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

test('across machines: password, kill -9 of B and the resume, 导入, already in place, a 15 s drop, cancel, the one-line command and a refused key, IPv6; the kit in the machine itself, a v2 export seven levels down imported to its commits, a deleted workspace directory',
  { skip: skip || (ONLY && ONLY !== 'cross' ? `PF_MIGX_ONLY=${ONLY}` : false), timeout: 900_000 }, async t => {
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

    // polyforge#319 on the source as a bare-metal pf keeps it: a workspace three levels below /workspace (outside the SSH
    // login's home), its repository's remote a file:// URL that B reaches at the same path (the stand-in for a git server
    // both machines can clone from).
    const oldWs = '/workspace/a/b/w1';
    const remoteUrl = 'file:///srv/remote/app.git';
    const kitScript = readFileSync(join(repo, 'apps', 'workstation', 'migrate-v02', 'export-v02.mjs'));
    let v2Job;
    let v2;

    await t.test('the export kit goes into the machine itself, no container: the SSH login user\'s Pi and Claude skills', async () => {
      v2Job = await loggedIn();
      assert.equal((await b.ok('GET', '/api/migrations')).kit?.file, 'export-v02-kit.tar.gz');
      const { installed } = await b.ok('POST', `/api/migrations/${v2Job.id}/kit`, {});
      assert.deepEqual(installed, ['/root/.pi/agent/skills/export-v02', '/root/.claude/skills/export-v02']);
      for (const dir of installed) {
        assert.equal(docker(['exec', src, 'sha256sum', `${dir}/export-v02.mjs`]).split(' ')[0], sha256(kitScript), `${dir} holds this host's exporter`);
        assert.match(docker(['exec', src, 'head', '-c', '200', `${dir}/SKILL.md`]), /name: export-v02/);
      }
    });

    await t.test('the exporter, run there from the kit, writes a v2 package seven levels down; the package search finds it', async () => {
      docker(['cp', join(work, 'b', 'bin', 'node'), `${src}:/usr/local/bin/node`]);
      docker(['exec', '-i', src, 'sh', '-eu'], [
        'export HOME=/root GIT_AUTHOR_NAME=old GIT_AUTHOR_EMAIL=old@example.test GIT_COMMITTER_NAME=old GIT_COMMITTER_EMAIL=old@example.test',
        'git init -q --bare -b main /srv/remote/app.git',
        'git init -q -b main /tmp/seed && cd /tmp/seed && echo "# app" > README.md && git add -A && git commit -qm pushed',
        `git push -q ${remoteUrl} main && mkdir -p ${oldWs}/.repo && git clone -q ${remoteUrl} ${oldWs}/.repo/app`,
        `cd ${oldWs}/.repo/app && git checkout -q -b feature && echo unpushed > feature.txt && git add -A && git commit -qm unpushed`,
        'mkdir -p /root/.pf-state/sessions /srv/old/sys && printf "#!/bin/sh\\nexit 2\\n" > /srv/old/no-pf && chmod 755 /srv/old/no-pf', ''].join('\n'));
      const rev = ref => docker(['exec', src, 'git', '-C', `${oldWs}/.repo/app`, 'rev-parse', ref]);
      v2 = { feature: rev('feature'), main: rev('main') };
      // As the export skill's AI runs it in a session of that workspace (the location flags a v0.3 host's session gets).
      const built = JSON.parse(docker(['exec', '-w', oldWs, '-e', 'HOME=/root', src, 'node', '/root/.pi/agent/skills/export-v02/export-v02.mjs', 'build',
        '--expect-sha', sha256(kitScript), '--categories', 'repos', '--scratch', 'none', '--harness', 'none', '--state', '/root/.pf-state',
        '--workspace', oldWs, '--home', '/root', '--pf', '/srv/old/no-pf', '--aihub-dir', '/root/no-aihub', '--system-root', '/srv/old/sys', '--test-mark', 'migx']));
      assert.equal(built.ok, true, JSON.stringify(built).slice(0, 600));
      assert.match(built.package, new RegExp(`^${oldWs}/scratch/raw/\\d{8}T\\d{6}Z-v02-export-[0-9a-f]{8}/pf-v02-export-[^/]+\\.tar\\.gz$`));
      assert.equal(relative('/workspace', built.package).split('/').length, 7, 'seven levels below /workspace');
      v2.path = built.package;
      v2.sha256 = built.sha256;
      const found = (await b.ok('GET', `/api/migrations/${v2Job.id}/packages`)).packages;
      assert.deepEqual(found.filter(row => row.path === v2.path).map(row => [row.size, row.sha256, row.manifest?.environment, row.manifest?.workspace, row.manifest?.test]),
        [[built.bytes, built.sha256, 'v0.3-host', oldWs, 'migx']]);
      assert.ok(found.some(row => row.path === remote), 'the package in the old place is still found');
    });

    await t.test('that package carried to B and imported: the repository cloned from its file:// remote to the same commits, the bundle applied', async () => {
      const copied = join(work, 'remote');
      docker(['cp', `${src}:/srv/remote`, copied]);
      inB('mkdir', '-p', '/srv');
      docker(['cp', copied, `${hostb}:/srv/remote`]);
      await b.ok('POST', `/api/migrations/${v2Job.id}/start`, { path: v2.path });
      await b.until(v2Job.id, row => row.status === 'importable' && row.keyRemoved === true);
      await b.importAndOpen(v2Job.id, v2.sha256);
      // What the import conversation's AI runs (the import-v02 skill), with the import tests' fake pf binding w1 to a project.
      const importJson = `/workspace/w1/v02-import/${v2.sha256.slice(0, 8)}/import.json`;
      docker(['exec', '-i', hostb, 'sh', '-c', 'cat > /tmp/h/pf-state.json && : > /tmp/h/pf-log.jsonl'], JSON.stringify({ me: 'usr_me',
        cells: [{ profile: 'team', state: 'serving', server: 'https://hub.example.test:8443' }], mappings: { team: { '/workspace/w1': 'team' } },
        projects: { team: { repos: [] } }, lanes: {}, workItems: [], comments: [], memories: [], seq: {} }));
      let applied;
      try {
        applied = JSON.parse(docker(['exec', '-e', 'HOME=/tmp/h', '-e', 'IMPORT_V02_PF=/srv/b/bin/fake-pf', '-e', 'FAKE_PF_STATE=/tmp/h/pf-state.json',
          '-e', 'FAKE_PF_LOG=/tmp/h/pf-log.jsonl', hostb, '/srv/b/bin/node', '/srv/b/repo/apps/workstation/service/migrate-v02/import-v02.mjs', 'apply', importJson]));
      } catch (error) { assert.fail(`import-v02.mjs apply: ${error.stdout ?? ''}${error.stderr ?? ''}`.slice(0, 1500)); }
      assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 800));
      assert.deepEqual([applied.report.repos.cloned, applied.report.repos.failed], [1, []]);
      const app = '/workspace/w1/.repo/app';
      const at = (...args) => inB('git', '-C', app, ...args);
      assert.equal(at('config', '--get', 'remote.origin.url'), remoteUrl);
      assert.deepEqual([at('rev-parse', 'main'), at('rev-parse', 'feature'), at('symbolic-ref', '--short', 'HEAD')], [v2.main, v2.feature, 'feature']);
      assert.equal(inB('cat', `${app}/feature.txt`), 'unpushed', 'the unpushed commit came from the bundle: the remote never had it');
      assert.notEqual(inB('sh', '-c', `git -C /srv/remote/app.git cat-file -t ${v2.feature} 2>&1 || true`), 'commit');
    });

    await t.test('B\'s workspace directory deleted: 迁到 says it is missing, a new job and a start answer 409 workspace-dir-missing', async () => {
      const job = await loggedIn();
      inB('rm', '-rf', '/workspace/w1');
      const listed = (await b.ok('GET', '/api/migrations')).workspaces.find(row => row.path === '/workspace/w1');
      assert.equal(listed?.missing, true, JSON.stringify(listed));
      const created = await b.call('POST', '/api/migrations', { workspace: '/workspace/w1', source: sshSource(ip) });
      assert.deepEqual([created.status, created.body.code], [409, 'workspace-dir-missing'], JSON.stringify(created.body));
      assert.match(JSON.stringify(created.body), /mkdir -p '\/workspace\/w1'/, 'the fix is named');
      const started = await b.call('POST', `/api/migrations/${job.id}/start`, { path: remote });
      assert.deepEqual([started.status, started.body.code], [409, 'workspace-dir-missing'], JSON.stringify(started.body));
      assert.equal(exists('/workspace/w1'), false, 'nothing made the directory again');
    });
  });

test('one machine (Docker in Docker): the direct write owned by B, 导入, kill -9 of B mid-copy and the redo, cancel; a named volume falls back; a package seven levels down in the old container; 重建环境 installs, then skips, and a workspace from 0 skips it all',
  { skip: skip || (ONLY && ONLY !== 'machine' ? `PF_MIGX_ONLY=${ONLY}` : false), timeout: 1_200_000 }, async t => {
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
    // Named again by the loaded image's ID: Docker's containerd store finds an image by its normalized name only, and an
    // archive from a host whose docker wrapper wrote the short name (before oci-fixup.mjs normalized it) loads unfindable.
    const familiar = SSHD.includes(':') ? SSHD : `${SSHD}:latest`;
    const loaded = mx('docker', 'images', '--no-trunc', '--format', '{{.ID}} {{.Repository}}:{{.Tag}}').split('\n')
      .find(line => line.split(' ')[1] === familiar)?.split(' ')[0];
    assert.ok(loaded, `${SSHD} is not among the machine's images after docker load`);
    mx('docker', 'tag', loaded, SSHD);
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

    await t.test('the old container\'s package seven levels down (a workspace at /root/<a>/<b>/<name> in it) is found', async () => {
      const deep = makePackage(join(work, 'deep'), 1024 * 1024, 'pf-v02-export-20261206T010203Z-0a1b2c3d.tar.gz');
      const dir = '/root/a/b/w1/scratch/raw/20261206T010203Z-v02-export-0a1b2c3d';
      docker(['cp', join(work, 'deep'), `${M}:/srv/deep`]);
      mx('docker', 'exec', 'v02', 'mkdir', '-p', dir);
      mx('docker', 'cp', '/srv/deep/.', `v02:${dir}/`);
      assert.equal(relative('/root', `${dir}/${deep.name}`).split('/').length, 7);
      const job = await loggedIn(b);
      const found = (await b.ok('GET', `/api/migrations/${job.id}/packages?container=${v02}`)).packages;
      // (The 3 GiB file beside the old package is random bytes, no package: the search lists only real ones.)
      assert.deepEqual(found.map(row => [row.path, row.size, row.sha256]), [[`${dir}/${deep.name}`, deep.size, deep.digest]]);
      const canceled = (await b.ok('POST', `/api/migrations/${job.id}/cancel`)).job;
      assert.deepEqual([canceled.status, canceled.keyRemoved], ['canceled', true]);
    });

    // 重建环境 (polyforge#319) on a third target host in the machine, hostR: uid 1000 as B, its workspaces r1 and r2 a bind
    // mount, the machine's Docker through its socket with the docker CLI at ~/.local/bin/docker (where the host's own
    // container engine links it); run as under the Bundle launcher (its bootstrap file and control socket there: only such
    // a host reads 系统软件包 — not root, it installs none; the declared package is one the image has); and for 健康检查 a pf
    // stand-in (migx's hosts have neither pf nor an AIHub) whose `pf --json doctor` checks the four declared entries on
    // hostR itself, exit 0 only when all are there. The repository's remote is a file:// URL inside the machine.
    const ref = `${P}rebuilt:1`;
    const remoteUrl = 'file:///srv/remote/app.git';
    const R = new Station(`http://${mip}:30143`, password);
    const rebuildPath = workspace => `/api/host/rebuild?workspace=${encodeURIComponent(workspace)}`;
    const ids = ['package:procps', 'setup:app/migx-tool', `image:${ref}`, 'skill:migx-note'];
    /** The list for `workspace`, then a rebuild of all of it, polled to its end. */
    const rebuilt = async workspace => {
      const listed = await R.ok('GET', rebuildPath(workspace));
      let { job } = await R.ok('POST', '/api/host/rebuild', { action: 'run', workspace, plan: listed.plan, skip: [] });
      for (const end = Date.now() + 300_000; job.state === 'running'; await delay(250)) {
        assert.ok(Date.now() < end, `the rebuild of ${workspace} never ended: ${JSON.stringify(job).slice(0, 800)}`);
        job = (await R.ok('GET', rebuildPath(workspace))).job;
      }
      return { listed, job };
    };
    const states = items => items.map(item => [item.id, item.state]);
    const outcome = job => job.results.map(row => [row.id, row.state, row.message]);
    const doctorCalls = () => Number(mx('sh', '-c', 'wc -l < /srv/rh/doctor-calls 2>/dev/null || echo 0'));
    const allThere = [['package:procps', 'skipped', '已有，跳过。'], ['setup:app/migx-tool', 'done', '检查通过，已有，跳过。'],
      [`image:${ref}`, 'skipped', '已有，跳过。'], ['skill:migx-note', 'skipped', '已有，跳过。']];
    let again;

    await t.test('重建环境, first run: the system package already there, the image built, the skill and the setup installed; the health check passes', async () => {
      // The repository: its declaration, a Dockerfile (FROM the image the machine has: no network), a skill.
      const seed = join(work, 'seed');
      const put = (rel, text) => { mkdirSync(dirname(join(seed, rel)), { recursive: true }); writeFileSync(join(seed, rel), text); };
      put('README.md', '# app\n');
      put('.polyforge/environment.json', `${JSON.stringify({ format: 'pf-environment/1', systemPackages: ['procps'],
        images: [{ ref, build: { context: 'images', file: 'images/Dockerfile' }, purpose: 'the e2e image built from the repository' }],
        skills: [{ name: 'migx-note', path: 'skills/migx-note' }],
        setup: [{ id: 'migx-tool', label: 'migx 工具', check: 'migx-tool',
          run: 'mkdir -p "$HOME/.local/bin" && printf \'#!/bin/sh\\necho migx-tool 1\\n\' > "$HOME/.local/bin/migx-tool" && chmod 755 "$HOME/.local/bin/migx-tool"' }],
        credentials: [{ name: 'git-host', purpose: 'clone and push app' }] }, null, 2)}\n`);
      put('images/Dockerfile', `FROM ${SSHD}\nCOPY marker.txt /etc/migx-rebuilt\n`);
      put('images/marker.txt', 'rebuilt\n');
      put('skills/migx-note/SKILL.md', '---\nname: migx-note\ndescription: the migx e2e\'s declared skill\n---\nA note.\n');
      git(seed, 'init', '-q', '-b', 'main');
      git(seed, 'add', '-A');
      git(seed, 'commit', '-q', '-m', 'declared');
      const fixture = join(work, 'fixture');
      mkdirSync(join(fixture, 'r'), { recursive: true });
      git(work, 'clone', '-q', '--bare', seed, join(fixture, 'remote', 'app.git'));
      writeFileSync(join(fixture, 'r', 'bundle.mjs'), '// the Bundle launcher\'s bootstrap file, present (bundleSupervised)\n');
      writeFileSync(join(fixture, 'r', 'pf'), ['#!/bin/sh',
        '# 健康检查\'s pf stand-in: `pf --json doctor` checks the four declared entries here; exit 0 only when all pass.',
        '[ "$*" = "--json doctor" ] || { echo "pf stand-in: only --json doctor" >&2; exit 2; }',
        'echo doctor >> /tmp/h/doctor-calls',
        'ok=true rows=',
        'row() { n=$1; shift; if "$@" > /dev/null 2>&1; then s=pass; else s=fail; ok=false; fi; rows="$rows${rows:+,}{\\"name\\":\\"$n\\",\\"status\\":\\"$s\\",\\"detail\\":\\"$n\\"}"; }',
        'row system-package sh -c \'dpkg-query -W -f="\\${db:Status-Abbrev}" procps | grep -q "^ii"\'',
        `row image /tmp/h/.local/bin/docker image inspect ${ref}`,
        'row skill test -f /tmp/h/.claude/skills/migx-note/SKILL.md -a -f /tmp/h/.pi/agent/skills/migx-note/SKILL.md',
        'row setup /tmp/h/.local/bin/migx-tool',
        'printf \'{"ok":%s,"checks":[%s]}\\n\' "$ok" "$rows"',
        '[ "$ok" = true ]', ''].join('\n'));
      chmodSync(join(fixture, 'r', 'pf'), 0o755);
      docker(['cp', join(fixture, 'remote'), `${M}:/srv/remote`]);
      docker(['cp', join(fixture, 'r'), `${M}:/srv/r`]);
      mx('sh', '-c', 'mkdir -p /srv/rh/.local/bin /srv/rh/state/components /srv/rws/r1/.repo /srv/rws/r2/.repo && cp /usr/bin/docker /srv/rh/.local/bin/docker');
      docker(['exec', '-i', M, 'sh', '-c', 'cat > /srv/rh/state/workspaces.json'], `${JSON.stringify({ version: 1, workspaces: ['r1', 'r2']
        .map(ws => ({ path: `/workspace/${ws}`, name: ws, addedAt: '2026-12-06T00:00:00.000Z' })) })}\n`);
      mx('/srv/b/bin/node', '-e', 'require("node:net").createServer().listen(process.argv[1], () => process.exit(0))', '/srv/rh/state/components/control.sock');
      mx('sh', '-c', 'chown -R 1000:1000 /srv/rh /srv/rws /srv/remote && chmod -R a+rX /srv/r');
      const socketGroup = mx('stat', '-c', '%g', '/var/run/docker.sock');
      mx('docker', 'run', '-d', '--name', 'hostR', '--hostname', 'rebuildhost', '--user', '1000:1000', '--group-add', socketGroup,
        '-e', 'PF_STATION_USER=1000:1000', ...stationEnv(`http://${mip}:30143`, password, 30143, '/srv/r/pf'), '-v', '/srv/rws:/workspace',
        '-v', '/srv/rh:/tmp/h', '-v', '/srv/b:/srv/b:ro', '-v', '/srv/r:/srv/r:ro', '-v', '/srv/remote:/srv/remote:ro',
        '-v', '/var/run/docker.sock:/var/run/docker.sock', '-v', '/srv/r/bundle.mjs:/opt/polyforge/bootstrap/bundle.mjs:ro',
        '-p', '30143:30143', SSHD, 'sh', '/srv/b/start-b.sh');
      await R.up();
      mx('docker', 'exec', 'hostR', 'git', 'clone', '-q', remoteUrl, '/workspace/r1/.repo/app');

      const { listed, job } = await rebuilt('/workspace/r1');
      assert.deepEqual(listed.repos, [{ name: 'app', declared: true, tools: false }]);
      assert.deepEqual(states(listed.items), [[ids[0], 'present'], [ids[1], 'check'], [ids[2], 'missing'], [ids[3], 'missing']]);
      assert.deepEqual(listed.credentials, [{ name: 'git-host', purpose: 'clone and push app', repos: ['app'] }]);
      assert.deepEqual(outcome(job), [[ids[0], 'skipped', '已有，跳过。'], [ids[1], 'done', undefined], [ids[2], 'done', undefined], [ids[3], 'done', undefined]],
        JSON.stringify(job.log.slice(-20)));
      assert.equal(job.state, 'done');
      assert.deepEqual([job.health?.state, job.health?.doctor?.ok, job.health?.doctor?.checks.map(row => row.status)],
        ['done', true, ['pass', 'pass', 'pass', 'pass']], JSON.stringify(job.health ?? job.healthError).slice(0, 800));
      assert.equal(doctorCalls(), 1);
      assert.equal(mx('docker', 'run', '--rm', ref, 'cat', '/etc/migx-rebuilt'), 'rebuilt');
      assert.equal(mx('sh', '-c', 'cat /srv/rh/.claude/skills/migx-note/SKILL.md /srv/rh/.pi/agent/skills/migx-note/SKILL.md | grep -c "^name: migx-note$"'), '2');
      assert.equal(mx('docker', 'exec', 'hostR', '/tmp/h/.local/bin/migx-tool'), 'migx-tool 1');
    });

    await t.test('重建环境, second run: every entry is there, all skipped (nothing built again); the health check passes again', async () => {
      const image = mx('docker', 'image', 'inspect', '-f', '{{.Id}}', ref);
      const { listed, job } = await rebuilt('/workspace/r1');
      again = listed;
      assert.deepEqual(states(listed.items), [[ids[0], 'present'], [ids[1], 'check'], [ids[2], 'present'], [ids[3], 'present']]);
      assert.deepEqual(outcome(job), allThere, JSON.stringify(job.log.slice(-20)));
      assert.equal(job.state, 'done');
      assert.deepEqual(job.log.filter(line => line.startsWith('$ ')), [], 'no command ran: no build, no setup');
      assert.equal(mx('docker', 'image', 'inspect', '-f', '{{.Id}}', ref), image);
      assert.deepEqual([job.health?.state, job.health?.doctor?.ok], ['done', true]);
      assert.equal(doctorCalls(), 2);
    });

    await t.test('a second workspace cloning the same repository from 0: the same list entry for entry, a rebuild that skips them all', async () => {
      mx('docker', 'exec', 'hostR', 'git', 'clone', '-q', remoteUrl, '/workspace/r2/.repo/app');
      const { listed, job } = await rebuilt('/workspace/r2');
      assert.deepEqual(listed.items, again.items);
      assert.equal(listed.plan, again.plan);
      assert.deepEqual(outcome(job), allThere, JSON.stringify(job.log.slice(-20)));
      assert.deepEqual([job.state, job.health?.state, job.health?.doctor?.ok], ['done', 'done', true]);
      assert.equal(doctorCalls(), 3);
    });
  });
