// SSH end-to-end of the release kit (lib/smoke/ssh/real.ts; from dev.22's ssh-e2e/real.ts) against a real server with
// Docker: the Mac main process's RemoteInstaller (SRC's remote-install.ts, ssh2) logs in to an Ubuntu 24.04 container
// (DIND_IMAGE: OpenSSH and its own dockerd, privileged, no systemd), prechecks, installs the host with the real installer
// package (PKG) and Docker Compose, streams the log, is cancelled during a second install, lists the existing host and
// connects to it directly with the key it reads back over SSH. The page's addHost is played by a real sign-in to the
// installed host from this machine (as main/index.ts addHost signs in). IMAGE is preloaded by ID (M: the installer's
// image.json pins it, an image already in Docker is used as is); the package is served over HTTPS with a throwaway CA the
// server trusts (the client downloads with curl --proto =https and checks the sha256 the channel's envelope gives).
// dev.25: the host runs as the user who runs the installer, here the root login (IS_SANDBOX=1), started as root by the
// installer's override (user 0:0) and lowered by enter-station.sh (a no-op for root); a cancelled install removes the
// Compose project it created. Feature checks are dev.25's: update them here.
// dev.29 (CONN-MAC): an HTTPS install, the add dialog's default, on another port: the app reads the front's internal CA
// over the same SSH and the sign-in trusts that CA alone, to an IPv4 address without SNI as Chromium connects
// (Caddyfile.linux default_sni); connecting to it directly reads the CA again. CADDY_TAR (a docker save of the Caddy
// image the package pins, .tar or .tar.zst) is loaded into the server first, as IMAGE is.
// Env (all required): SRC (client source root), PKG (installer tarball), TAG (vX.Y.Z-dev.N), IMAGE (local amd64 image),
// EXPECT_BUNDLE (the Bundle version the installed host must run: the image's channel serves it),
// PREFIX (container/volume name prefix, the run's pf286-devN-sshd), DIND_IMAGE, CADDY_TAR. Everything is removed at the end.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttps, request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const key of ['SRC', 'PKG', 'TAG', 'IMAGE', 'EXPECT_BUNDLE', 'PREFIX', 'DIND_IMAGE', 'CADDY_TAR']) assert.ok(process.env[key], `${key} is required`);
const src = process.env.SRC!;
const pkg = process.env.PKG!;
const tag = process.env.TAG!;
const image = process.env.IMAGE!;
const prefix = process.env.PREFIX!;
const { RemoteInstaller } = await import(`${src}/src/main/remote-install.ts`);
const { hostCa, issuedUnder } = await import(`${src}/src/main/host-trust.ts`);

const name = `${prefix}-dind`;
const volume = `${prefix}-dind-docker`;
const sh = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const inside = (script: string) => sh('exec', name, 'bash', '-c', script);
// root's home inside the test container (the container's path, not this machine's) and its ssh directory
const ROOT_HOME = '/root';
const ROOT_SSH = `${ROOT_HOME}/.ssh`;
const step = (text: string) => console.log(`--- ${new Date().toISOString().slice(11, 19)} ${text}`);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
for (const remove of [() => sh('rm', '-f', name), () => sh('volume', 'rm', '-f', volume)]) { try { remove(); } catch { /* none */ } }
sh('run', '-d', '--privileged', '--name', name, '-p', '127.0.0.1::22', '--mount', `type=volume,src=${volume},dst=/var/lib/docker`,
  process.env.DIND_IMAGE!);
// A throwaway CA and a server certificate for the gateway address (openssl; removed with the temporary directory).
const tls = mkdtempSync(join(tmpdir(), `${prefix}-tls-`));
const ssl = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'inherit'] });
let http: ReturnType<typeof createHttps>;
try {
  inside('echo root:e2e-pass | chpasswd');
  const port = Number(sh('port', name, '22').split('\n')[0].split(':').at(-1));
  const ip = sh('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name);
  const gateway = sh('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}', name);
  for (let i = 0; ; i++) {
    try { inside('docker info >/dev/null 2>&1'); break; } catch { if (i > 60) throw new Error('dockerd did not start'); await sleep(500); }
  }
  const id = sh('image', 'inspect', '-f', '{{.Id}}', image);
  step(`dockerd up in ${name} (${ip}); preloading ${image} (${id}) by ID`);
  execFileSync('bash', ['-o', 'pipefail', '-c', `docker save ${id} | docker exec -i ${name} docker load`], { stdio: ['ignore', 'ignore', 'inherit'] });
  // The classic image store names it by its config digest, the containerd store by its manifest digest (MLNX: image.json
  // carries both and the installer accepts either).
  const pins = JSON.parse(execFileSync('tar', ['-xzOf', pkg, 'polyforge-host-installer/image.json'], { encoding: 'utf8' })).base;
  assert.equal(pins.imageId, id, 'the package pins the image under test');
  const loaded = inside("docker image ls -a -q --no-trunc").split('\n');
  assert.ok(loaded.includes(pins.imageId) || loaded.includes(pins.manifestDigest), `loaded ${loaded.join(' ')}`);
  ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(tls, 'ca.key'), '-out',
    join(tls, 'ca.crt'), '-days', '1', '-subj', '/CN=pf ssh-e2e CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext',
    'keyUsage=critical,keyCertSign');
  ssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', join(tls, 'tls.key'), '-out',
    join(tls, 'tls.csr'), '-subj', `/CN=${gateway}`);
  execFileSync('bash', ['-c', `printf 'subjectAltName=IP:${gateway}\\nextendedKeyUsage=serverAuth\\n' > ${tls}/ext.cnf`]);
  ssl('x509', '-req', '-in', join(tls, 'tls.csr'), '-CA', join(tls, 'ca.crt'), '-CAkey', join(tls, 'ca.key'), '-set_serial', '0x1e2e',
    '-out', join(tls, 'tls.crt'), '-days', '1', '-extfile', join(tls, 'ext.cnf'));
  execFileSync('docker', ['exec', '-i', name, 'bash', '-c', 'cat >> /etc/ssl/certs/ca-certificates.crt'], { input: readFileSync(join(tls, 'ca.crt')) });
  http = createHttps({ key: readFileSync(join(tls, 'tls.key')), cert: readFileSync(join(tls, 'tls.crt')) }, (req, res) => {
    if (req.url !== '/installer.tar.gz') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/gzip' }).end(readFileSync(pkg));
  });
  http.listen(0, gateway);
  await new Promise(resolve => http.once('listening', resolve));
  const source = { url: `https://${gateway}:${(http.address() as { port: number }).port}/installer.tar.gz`, version: tag,
    sha256: createHash('sha256').update(readFileSync(pkg)).digest('hex'), size: statSync(pkg).size };

  const events: { run: string; type: string; phase?: string; stream?: string; lines?: string[]; result?: unknown }[] = [];
  const added: { name: string; origin: string; key: string; install?: unknown; ca?: string }[] = [];
  /**
   * One request to an HTTPS host trusting `ca` alone (none: Node's own roots, as this machine's system would), to its IP
   * address without SNI as Chromium connects; the status, the Set-Cookie value and the body.
   */
  const secure = (url: URL, ca: string | undefined, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; cookie?: string; body: string }>((resolve, reject) => {
      const request = httpsRequest(url, { method: init.method ?? 'GET', headers: init.headers, agent: false, timeout: 30_000, ...(ca && { ca }) }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, cookie: response.headers['set-cookie']?.[0]?.split(';')[0], body }));
      });
      request.on('error', reject);
      request.on('timeout', () => request.destroy(new Error('timeout')));
      request.end(init.body);
    });
  /** As signIn, over HTTPS trusting the host's internal CA alone (main/index.ts: its partition trusts it, nothing else). */
  const signInSecure = async (origin: string, key: string, ca: string) => {
    const login = await secure(new URL('/api/web-auth', origin), ca, { method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: key }) });
    assert.equal(login.status, 200, `sign-in ${origin}`);
    assert.ok(login.cookie);
    const settings = await secure(new URL('/api/settings', origin), ca, { headers: { cookie: login.cookie!, origin } });
    assert.equal(settings.status, 200);
    return (JSON.parse(settings.body) as { bundleVersion?: string }).bundleVersion;
  };
  // main/index.ts addHost signs in with the key before it saves and opens: the same here, against the real host.
  const signIn = async (origin: string, key: string) => {
    const response = await fetch(new URL('/api/web-auth', origin), { method: 'POST', headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: key }), signal: AbortSignal.timeout(10_000) });
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.equal(response.status, 200, `sign-in ${origin}`);
    assert.ok(cookie);
    const settings = await fetch(new URL('/api/settings', origin), { headers: { cookie, origin }, signal: AbortSignal.timeout(30_000) });
    assert.equal(settings.status, 200);
    return (await settings.json() as { bundleVersion?: string }).bundleVersion;
  };
  const core = new RemoteInstaller({
    userData: mkdtempSync(join(tmpdir(), `${prefix}-`)), installerSource: async () => source, saved: () => [],
    addHost: async (input: typeof added[number]) => {
      added.push(input);
      const bundle = input.ca ? await signInSecure(input.origin, input.key, input.ca) : await signIn(input.origin, input.key);
      console.log(`addHost ${input.origin} signed in${input.ca ? ' (its internal CA only)' : ''}: Bundle ${bundle}`);
      return { ok: true, id: 'r-00000000000000e2' };
    },
    updateHost: async () => ({ ok: true }), emit: (_owner: number, event: typeof events[number]) => events.push(event), retryDelay: 500,
  });
  const done = async (run: string, limit = 600_000) => {
    for (const end = Date.now() + limit; Date.now() < end; await sleep(100)) {
      const found = events.find(event => event.run === run && event.type === 'done');
      if (found) return found.result as { ok: boolean; code?: string; message?: string };
    }
    throw new Error(`run ${run} did not end`);
  };
  const logOf = (run: string) => events.filter(event => event.run === run && event.type === 'log').flatMap(event => event.lines ?? []);
  const target = { host: '127.0.0.1', port, user: 'root' };

  step('login: first contact names the host key; password once, which adds the app key (700/600)');
  const unknown = await core.connect(1, { ...target, auth: { method: 'password', password: 'e2e-pass' } });
  assert.equal(!unknown.ok && unknown.code, 'host-unknown');
  const fingerprint = inside('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub').split(' ')[1];
  assert.equal(!unknown.ok && unknown.hostKey?.fingerprint, fingerprint);
  const first = await core.connect(1, { ...target, auth: { method: 'password', password: 'e2e-pass' }, trust: fingerprint });
  assert.equal(first.ok && first.keyAdded, true, JSON.stringify(first));
  assert.equal(inside(`stat -c %a ${ROOT_SSH} ${ROOT_SSH}/authorized_keys`), '700\n600');
  const login = await core.connect(1, { ...target, auth: { method: 'key' } });
  assert.equal(login.ok, true, JSON.stringify(login));
  const session = (login as { session: string }).session;

  step('precheck with Docker already there: nothing fails, Docker and Compose pass');
  const plan = { scheme: 'http', host: ip, port: 18080, dataDir: '/srv/pf/data', workspaceDir: '/srv/pf/workspace' } as const;
  const checked = await core.precheck(1, session, plan);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  console.log(JSON.stringify(checked.checks));
  console.log(JSON.stringify(checked.facts));
  assert.deepEqual(checked.checks.filter((check: { status: string }) => check.status === 'fail'), []);
  for (const id of ['root', 'os', 'docker', 'compose', 'port', 'disk', 'dirs', 'user']) {
    assert.equal(checked.checks.find((check: { id: string }) => check.id === id)?.status, 'pass', id);
  }
  // dev.25: the user the host will run as is the SSH login (root here); test/run-tests.sh checks this line against the
  // client's own sentence (workstation-copy.ts).
  assert.equal(checked.checks.find((check: { id: string }) => check.id === 'user')?.message, '容器用户：root（与 SSH 登录用户一致）');
  assert.equal(checked.dockerInstall, undefined);
  assert.deepEqual(checked.hosts, []);

  step('install: download, the real installer with --cpus/--memory, Compose health check, verify, open');
  const key = `e2e-${Date.now()}-0123456789abcdefghijklmnopqrstuvwxyz`;
  const began = Date.now();
  const run = await core.install(1, session, { name: '办公室', plan: { ...plan, cpus: 2, memoryMiB: 2048 }, key: { kind: 'new', key } });
  assert.equal(run.ok, true, JSON.stringify(run));
  const result = await done((run as { run: string }).run);
  const log = logOf((run as { run: string }).run);
  console.log(log.slice(-12).join('\n'));
  assert.deepEqual(result, { ok: true, id: 'r-00000000000000e2' }, JSON.stringify(result));
  console.log(`install took ${Math.round((Date.now() - began) / 1000)} s`);
  assert.deepEqual(events.filter(event => event.run === (run as { run: string }).run && event.type === 'phase').map(event => event.phase),
    ['download', 'install', 'verify', 'open']);
  assert.ok(log.some(line => line === 'Resources: cpus=2 memory=2048m'), 'Resources line');
  assert.ok(log.some(line => line.startsWith('Workstation available at http://')), 'available line');
  assert.ok(!JSON.stringify(events).includes(key), 'the key never reaches an event');
  assert.equal(added.length, 1);
  assert.deepEqual({ ...added[0], key: undefined }, { name: '办公室', origin: `http://${ip}:18080`, key: undefined,
    install: { scheme: 'http', host: ip, port: 18080, dataDir: '/srv/pf/data', workspaceDir: '/srv/pf/workspace' } });
  assert.equal(added[0].key, key);
  const station = inside("docker ps -q --filter label=com.docker.compose.service=station | head -n 1");
  // The installer caps swap with memory (memswap_limit = mem_limit). An engine without swap limit support (docker info
  // SwapLimit false: since dev.25 the DinD's inner engine says so, dev.24's did not) drops that cap with a warning and
  // reports MemorySwap -1; the cap the installer wrote is then checked in its override.
  const swapCap = inside(`docker info --format '{{.SwapLimit}}'`) === 'true' ? `${2048 * 1024 * 1024}` : '-1';
  assert.equal(inside(`docker inspect -f '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' ${station}`),
    `2000000000 ${2048 * 1024 * 1024} ${swapCap}`);
  assert.equal(inside("grep -E '^    (cpus|mem_limit|memswap_limit):' /srv/pf/data/.pf-station/install.override.yaml | sed 's/^ *//'"),
    'cpus: 2\nmem_limit: 2048m\nmemswap_limit: 2048m');
  console.log(`resources: cpus 2, memory 2048m, swap cap 2048m written (engine swap limit support: ${swapCap === '-1' ? 'no' : 'yes'})`);
  assert.equal(inside(`ls -A ${ROOT_HOME}/.cache/polyforge | wc -l`), '0');
  // The root login installs, so the host runs as root: started as 0:0 with PF_STATION_USER 0:0 and IS_SANDBOX=1, the
  // bootstrap a child of tini; the workspace directory the installer made (0750) and station/ are root's.
  assert.equal(inside('stat -c "%u:%g %a" /srv/pf/workspace /srv/pf/data/station'), '0:0 750\n0:0 700');
  assert.equal(inside(`docker inspect -f '{{.Config.User}} {{json .Config.Entrypoint}}' ${station}`),
    '0:0 ["/opt/polyforge/bootstrap/enter-station.sh"]');
  const env = inside(`docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' ${station}`).split('\n');
  assert.ok(env.includes('PF_STATION_USER=0:0') && env.includes('IS_SANDBOX=1'), env.join(' '));
  assert.equal(inside(`docker exec ${station} bash -c 'for p in /proc/[0-9]*; do if [[ $(tr "\\0" " " < $p/cmdline 2>/dev/null) == ` +
    `*" /opt/polyforge/bootstrap/bundle.mjs boot " ]]; then awk "/^PPid:/ { print \\$2 } /^Uid:/ { print \\$2 }" $p/status | paste -sd:; fi; done'`), '1:0');
  console.log(`host user: root (the SSH login), ${station} started as 0:0 with PF_STATION_USER=0:0 IS_SANDBOX=1, bootstrap uid 0 under tini`);
  // A seedless image's first boot downloaded the Bundle from the image's channel.json: the local channel serving this
  // release (ssh-e2e.sh), so the host runs EXPECT_BUNDLE, never the live channel's (INTEG2, dev.27).
  const bundle = JSON.parse(inside(`docker exec ${station} node /opt/polyforge/bootstrap/bundle.mjs status`));
  assert.equal(bundle.running?.version, process.env.EXPECT_BUNDLE, JSON.stringify(bundle));
  assert.equal(bundle.running?.ready, true, JSON.stringify(bundle));
  console.log(`Bundle: the host runs ${bundle.running.version} (ready), downloaded from the local channel at its first boot`);

  step('cancel: a second install on another port, Ctrl-C to its process group while it runs');
  const again = await core.connect(1, { ...target, auth: { method: 'key' } });
  const second = (again as { session: string }).session;
  const plan2 = { ...plan, port: 18081, dataDir: '/srv/pf2/data', workspaceDir: '/srv/pf2/workspace' };
  const hang = await core.install(1, second, { name: '第二台', plan: plan2, key: { kind: 'new', key: `${key}-2` } });
  assert.equal(hang.ok, true, JSON.stringify(hang));
  const hangRun = (hang as { run: string }).run;
  for (const end = Date.now() + 120_000; !logOf(hangRun).some(line => /^(Starting the host|Loading|Copying)/.test(line)); await sleep(50)) {
    if (Date.now() > end) throw new Error('second install never started');
  }
  const ps = inside('ps -eo pgid,args');
  assert.ok(!ps.includes(`${key}-2`), 'the key is in no argv');
  const cancelled = Date.now();
  await core.cancel(1, hangRun);
  assert.equal((await done(hangRun, 60_000)).code, 'cancelled');
  console.log(`cancel took ${Date.now() - cancelled} ms; the log ended with: ${logOf(hangRun).slice(-2).join(' | ')}`);
  await sleep(1000);
  assert.equal(inside("ps -eo args | grep -c '[i]nstall-workstation' || true"), '0');
  assert.equal(inside(`ls -A ${ROOT_HOME}/.cache/polyforge | wc -l`), '0');
  console.log(`after the cancel: ${inside("docker ps -a --format '{{.Names}} {{.Status}}' --filter label=com.docker.compose.service=station")}`);
  // dev.24 (D24-N4): nothing of the cancelled install's own Compose project stays in Docker (it had none before); the
  // first host is untouched.
  const cancelledProject = `pf-station-${createHash('sha256').update(plan2.dataDir).digest('hex').slice(0, 24)}`;
  const leftovers = inside(`f=label=com.docker.compose.project=${cancelledProject}; docker ps -aq --filter $f; docker network ls -q --filter $f; docker volume ls -q --filter $f`);
  assert.equal(leftovers, '', `the cancelled install left ${leftovers}`);
  assert.equal(inside('docker ps -q --filter label=com.docker.compose.service=station'), station);
  console.log(`the cancel left nothing of ${cancelledProject}; the first host ${station} still runs`);

  step('existing hosts: listed with origin, version and limits; connecting directly reads the key back over SSH');
  const listed = await core.hosts(1, second);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  console.log(JSON.stringify(listed.hosts));
  const host = listed.hosts.find((row: { origin: string }) => row.origin === `http://${ip}:18080`);
  assert.ok(host, 'the first host is listed');
  assert.deepEqual([host.state, host.version, host.dataDir, host.workspaceDir, host.cpus, host.memoryMiB],
    ['running', tag, '/srv/pf/data', '/srv/pf/workspace', 2, 2048]);
  assert.ok(!JSON.stringify(listed).includes(key), 'listing never carries the key');
  const direct = await core.connectExisting(1, second, { container: host.container, name: '办公室' });
  assert.deepEqual(direct, { ok: true, id: 'r-00000000000000e2' }, JSON.stringify(direct));
  assert.equal(added.length, 2);
  assert.equal(added[1].key, key, 'the key read back over SSH is the installed one');
  step('HTTPS, the add dialog\'s default: an install on another port; the front\'s CA read over the same SSH, the only one trusted');
  const caddyTar = process.env.CADDY_TAR!;
  execFileSync('bash', ['-o', 'pipefail', '-c', `${caddyTar.endsWith('.zst') ? 'zstd -dc' : 'cat'} -- "$1" | docker exec -i ${name} docker load`, 'load', caddyTar],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const httpsPlan = { scheme: 'https', host: ip, port: 18443, dataDir: '/srv/pfs/data', workspaceDir: '/srv/pfs/workspace' } as const;
  const httpsOrigin = `https://${ip}:18443`;
  const third = (await core.connect(1, { ...target, auth: { method: 'key' } }) as { session: string }).session;
  const httpsKey = `${key}-https`;
  const httpsRun = await core.install(1, third, { name: '加密', plan: httpsPlan, key: { kind: 'new', key: httpsKey } });
  assert.equal(httpsRun.ok, true, JSON.stringify(httpsRun));
  const httpsResult = await done((httpsRun as { run: string }).run);
  assert.deepEqual(httpsResult, { ok: true, id: 'r-00000000000000e2' }, `${JSON.stringify(httpsResult)}\n${logOf((httpsRun as { run: string }).run).slice(-15).join('\n')}`);
  assert.ok(logOf((httpsRun as { run: string }).run).some(line => line.startsWith(`Workstation available at ${httpsOrigin}/app/`)), 'https available line');
  const securedAdd = added.at(-1)!;
  assert.equal(securedAdd.origin, httpsOrigin);
  assert.equal(securedAdd.key, httpsKey);
  const caddy = inside(`docker ps -q --filter label=com.docker.compose.project=pf-station-${createHash('sha256').update(httpsPlan.dataDir).digest('hex').slice(0, 24)} ` +
    '--filter label=com.docker.compose.service=caddy');
  const served = hostCa(inside(`docker exec ${caddy} cat /data/caddy/pki/authorities/local/root.crt`));
  assert.ok(served && securedAdd.ca === served.pem, 'the CA handed to addHost is the front\'s root certificate');
  console.log(`CA: ${served!.fingerprint} (Caddy ${caddy}), read over SSH and handed to addHost`);
  // The served chain is issued under that CA for the IP address, as host-trust.ts checks a handshake; without SNI.
  const chain = await new Promise<string[]>((resolve, reject) => {
    const socket = tlsConnect({ host: ip, port: 18443, ca: served!.pem }, () => {
      const pems: string[] = [];
      for (let cert = socket.getPeerCertificate(true); cert?.raw && !pems.some(pem => pem.includes(cert.raw.toString('base64').slice(0, 64)));
        cert = cert.issuerCertificate) {
        pems.push(`-----BEGIN CERTIFICATE-----\n${cert.raw.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`);
        if (cert.issuerCertificate === cert) break;
      }
      socket.end();
      resolve(pems);
    });
    socket.on('error', reject);
  });
  assert.equal(issuedUnder(ip, chain.slice(0, 2), served!.pem), true);
  assert.equal(issuedUnder(`${ip}0`, chain.slice(0, 2), served!.pem), false);
  // This machine's own roots do not trust it: only the CA read over SSH does.
  await assert.rejects(secure(new URL('/api/web-auth', httpsOrigin), undefined), /certificate|self.signed|issuer/i);
  console.log(`HTTPS: ${httpsOrigin} signed in trusting its internal CA alone, no SNI (${chain.length} certificates served)`);
  // The install ended its session (the new host opened): connecting directly is a new login.
  const fourth = (await core.connect(1, { ...target, auth: { method: 'key' } }) as { session: string }).session;
  const httpsListed = await core.hosts(1, fourth);
  const httpsHost = httpsListed.ok && httpsListed.hosts.find((row: { origin: string }) => row.origin === httpsOrigin);
  assert.ok(httpsHost, JSON.stringify(httpsListed));
  assert.deepEqual(await core.connectExisting(1, fourth, { container: httpsHost.container, name: '加密' }), { ok: true, id: 'r-00000000000000e2' });
  assert.equal(added.at(-1)!.ca, served!.pem, 'connecting directly reads the same CA');
  assert.ok(!JSON.stringify(events).includes(httpsKey), 'the key never reaches an event');
  console.log(`PASS: SSH e2e against OpenSSH ${inside('sshd -V 2>&1 || true').split('\n')[0]} with Docker ${inside("docker version -f '{{.Server.Version}}'")}`);
} catch (error) {
  // What the server's containers said, for the record.
  try {
    console.log(inside("docker ps -a --format '{{.ID}} {{.Names}} {{.Status}}'; for c in $(docker ps -aq); do echo \"== $c\"; " +
      'docker logs --tail 60 $c 2>&1; done; tail -n 30 /var/log/dockerd.log'));
  } catch { /* the server is gone */ }
  throw error;
} finally {
  http?.close();
  execFileSync('rm', ['-rf', tls]);
  for (const remove of [() => sh('rm', '-f', name), () => sh('volume', 'rm', '-f', volume)]) { try { remove(); } catch { /* gone */ } }
}
