// smoke-root-harness.mjs — the in-container half of smoke-root-harness.sh (polyforge#286 dev.31 TESTGAP, b16②): a host
// that runs as root (the Linux installer's override: root + PF_STATION_USER=0:0 + IS_SANDBOX=1 + HOME=/root with the
// state's home bound there, entered through the image's enter-station.sh) installs Pi and Claude Code through 设置 → Harness and starts a session on each. Runs as
// root inside the container, with no network: the station (this tree's service, run from source as the README says)
// on 127.0.0.1:30141, an https npm registry on 127.0.0.1 holding the two harness packages, and nothing else.
//   - the packages: Pi (@earendil-works/pi-coding-agent, its command dist/bundle/cli.js) is the service's own fake Pi
//     (adapters/fixtures/pi.mjs); Claude Code (the native @anthropic-ai/claude-code-linux-<arch>, its command claude)
//     is the fake Claude (adapters/fixtures/claude.mjs) behind Claude Code's root guard: as root, bypassPermissions
//     without IS_SANDBOX=1 exits 1 with Claude's refusal, as the real 2.1.329 does. No model is ever called;
//   - the registry is the host's custom npm 源 (POST /api/harnesses {registry}); the official registry is unreachable,
//     so the install checks the tarball against the chosen registry's own integrity and says so;
//   - the checks: root with HOME=/root, the same directory as the state's home, and root's passwd home there; the
//     station's settings with no issues.station (its start precondition accepts that HOME); both installs ready at the fixture's
//     version through the page's routes; each command a link into ~/.local/lib/node_modules owned by root, and the
//     registry asked for both packuments and tarballs; a native session of each harness started through the page's
//     routes (POST /api/agent/new, then a prompt) whose history carries the prompt (Claude's also its reply) and which
//     settles without an error.
// Usage (smoke-root-harness.sh): node --conditions=source smoke-root-harness.mjs --apps DIR --fixture DIR --out DIR
// Writes <out>/checks.json and exits 1 when a check failed. Never prints a credential.
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const opt = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) opt[argv[i].replace(/^--/, '')] = argv[i + 1];
for (const name of ['apps', 'fixture', 'out']) if (!opt[name]) throw new Error(`--${name} is required`);
mkdirSync(opt.out, { recursive: true });
const checks = [];
const say = text => process.stderr.write(`smoke-root-harness: ${text}\n`);
function check(name, ok, detail = '') {
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  checks.push({ name, ok: !!ok, detail: text });
  say(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` — ${text.slice(0, 800)}`}`);
  return !!ok;
}
async function until(what, find, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(250);
  }
}
const finish = code => {
  writeFileSync(join(opt.out, 'checks.json'), `${JSON.stringify(checks, null, 2)}\n`);
  process.exit(code);
};

// ---- who runs: root, HOME=/root, the state's home bound there (enter-station.sh gave root that passwd home)
const home = homedir();
const passwdHome = execFileSync('getent', ['passwd', '0'], { encoding: 'utf8' }).trim().split(':')[5];
const inode = path => { try { const s = statSync(path); return `${s.dev}:${s.ino}`; } catch { return null; } };
const stateHome = '/var/lib/polyforge/station/home';
check('root host user', process.getuid() === 0 && process.getgid() === 0 && process.env.IS_SANDBOX === '1' &&
  home === process.env.HOME && home === '/root' && inode(home) !== null && inode(home) === inode(stateHome) && passwdHome === home,
  { uid: process.getuid(), gid: process.getgid(), home, passwdHome, isSandbox: process.env.IS_SANDBOX ?? null,
    homeInode: inode(home), stateHomeInode: inode(stateHome) });

// ---- the two packages, laid out as npm tarballs (package/…)
const arch = process.arch;
const fixtures = join(opt.apps, 'workstation', 'service', 'adapters', 'fixtures');
const pkgRoot = '/tmp/smoke-root-harness/packages';
const claudeGuard = `#!/bin/sh
# Claude Code's root guard (2.1.329): bypassPermissions as root needs IS_SANDBOX=1.
if [ "$(id -u)" = 0 ] && [ "\${IS_SANDBOX:-}" != 1 ]; then
  for arg; do
    if [ "$arg" = bypassPermissions ]; then
      echo '--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons' >&2
      exit 1
    fi
  done
fi
exec node "$(dirname "$(readlink -f "$0")")/fixture.mjs" "$@"
`;
const packages = {
  pi: { name: '@earendil-works/pi-coding-agent', version: '1.4.0', files: { 'dist/bundle/cli.js': readFileSync(join(fixtures, 'pi.mjs')) },
    bin: { pi: 'dist/bundle/cli.js' } },
  claude: { name: `@anthropic-ai/claude-code-linux-${arch}`, version: '2.1.326', os: ['linux'], cpu: [arch],
    files: { claude: claudeGuard, 'fixture.mjs': readFileSync(join(fixtures, 'claude.mjs')) } },
};
const tarballs = {};
for (const [id, pkg] of Object.entries(packages)) {
  const dir = join(pkgRoot, id, 'package');
  const manifest = { name: pkg.name, version: pkg.version, type: 'module', description: 'smoke-root-harness fixture', license: 'UNLICENSED',
    ...(pkg.bin && { bin: pkg.bin }), ...(pkg.os && { os: pkg.os, cpu: pkg.cpu }) };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const [rel, body] of Object.entries(pkg.files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
    chmodSync(join(dir, rel), 0o755);
  }
  const file = join(pkgRoot, `${id}.tgz`);
  execFileSync('tar', ['-C', join(pkgRoot, id), '--owner=0', '--group=0', '-czf', file, 'package']);
  const bytes = readFileSync(file);
  tarballs[id] = { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
}

// ---- the https registry (the custom npm 源): packuments and tarballs, every request logged
const asked = [];
const registry = createServer({ key: readFileSync(join(opt.fixture, 'key.pem')), cert: readFileSync(join(opt.fixture, 'cert.pem')) }, (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'https://127.0.0.1').pathname);
  asked.push(path);
  for (const [id, pkg] of Object.entries(packages)) {
    if (path === `/${pkg.name}`) {
      const { port } = registry.address();
      const doc = { name: pkg.name, 'dist-tags': { latest: pkg.version }, versions: { [pkg.version]: {
        name: pkg.name, version: pkg.version, dist: { tarball: `https://127.0.0.1:${port}/-/${id}-${pkg.version}.tgz`, integrity: tarballs[id].integrity },
      } } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
      return;
    }
    if (path === `/-/${id}-${pkg.version}.tgz`) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarballs[id].bytes);
      return;
    }
  }
  res.writeHead(404).end('{}');
});
await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
const registryUrl = `https://127.0.0.1:${registry.address().port}/`;

// ---- the station, run from source (service/README.md) as this root user
const origin = 'http://127.0.0.1:30141';
const password = randomBytes(18).toString('base64url');
const serviceDir = join(opt.apps, 'workstation', 'service');
const serviceLog = join(opt.out, 'station.log');
const claudeLog = join(opt.out, 'claude-fixture.log');
writeFileSync(serviceLog, '');
const station = spawn(process.execPath, ['--conditions=source', '--disable-warning=ExperimentalWarning', 'src.ts'], {
  cwd: serviceDir, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_WORKSPACE: '/workspace',
    NODE_EXTRA_CA_CERTS: join(opt.fixture, 'cert.pem'), PF_STATION_PI_FIXTURE_TRANSCRIPT: '1', PF_STATION_CLAUDE_FIXTURE_LOG: claudeLog },
});
for (const stream of [station.stdout, station.stderr]) stream.on('data', chunk => writeFileSync(serviceLog, chunk, { flag: 'a' }));
let stationExit = null;
station.on('exit', (code, signal) => { stationExit = { code, signal }; });
const stop = async code => {
  if (stationExit === null) {
    station.kill('SIGTERM');
    await Promise.race([new Promise(resolve => station.once('exit', resolve)), delay(10_000)]);
    if (stationExit === null) station.kill('SIGKILL');
  }
  registry.close();
  writeFileSync(join(opt.out, 'registry-requests.json'), `${JSON.stringify(asked, null, 2)}\n`);
  finish(code);
};

let cookie = '';
async function api(method, path, body) {
  const response = await fetch(origin + path, {
    method, headers: { ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000),
  });
  const set = response.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map(line => line.split(';')[0]).join('; ');
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { text }; }
  return { status: response.status, json };
}

try {
  await until('the station on 127.0.0.1:30141', async () => {
    if (stationExit !== null) throw new Error(`the station exited ${JSON.stringify(stationExit)} (station.log)`);
    try { return (await api('GET', '/api/web-auth')).json.enabled === true; } catch { return false; }
  }, 120);
  const login = await api('POST', '/api/web-auth', { password });
  if (!check('login', login.status === 200 && cookie !== '', { status: login.status })) await stop(1);
  // HOME=/root is the state's home under another path: the station's start precondition must not flag it.
  const settings = await api('GET', '/api/settings');
  check('no station issue (HOME=/root accepted)', settings.status === 200 && settings.json.issues?.station === undefined,
    { status: settings.status, station: settings.json.issues?.station ?? null });

  const before = await api('GET', '/api/harnesses');
  const rows = snapshot => Object.fromEntries((snapshot.json.harnesses ?? []).map(row => [row.id, row]));
  check('no harness before the install', before.status === 200 && ['pi', 'claude'].every(id => rows(before)[id]?.state === 'missing'),
    before.json);
  const chosen = await api('POST', '/api/harnesses', { registry: registryUrl });
  check('the custom npm registry chosen', chosen.status === 200, chosen.json);

  const ready = {};
  for (const id of ['pi', 'claude']) {
    const started = await api('POST', '/api/harnesses', { harness: id });
    check(`${id}: the install starts`, started.status === 202 || started.status === 200, started.json);
    const row = await until(`${id} installed`, async () => {
      const row = rows(await api('GET', '/api/harnesses'))[id];
      return row && row.state !== 'installing' && row.state !== 'missing' ? row : undefined;
    }, 600);
    ready[id] = row;
    check(`${id}: ready at the fixture's version`, row.state === 'ready' && row.version === packages[id].version, row);
  }

  // the installs: ~/.local/bin/<id> → ~/.local/lib/node_modules/<package>/<command>, root's, from this registry
  const lib = join(home, '.local', 'lib', 'node_modules');
  for (const [id, target] of [['pi', join(lib, packages.pi.name, 'dist/bundle/cli.js')], ['claude', join(lib, packages.claude.name, 'claude')]]) {
    const link = join(home, '.local', 'bin', id);
    let facts;
    try {
      facts = { link: lstatSync(link).isSymbolicLink(), to: readlinkSync(link), real: realpathSync(link), uid: statSync(realpathSync(link)).uid,
        linkUid: lstatSync(link).uid, mode: (statSync(realpathSync(link)).mode & 0o777).toString(8) };
    } catch (error) { facts = { error: String(error) }; }
    check(`${id}: the command is root's link into ~/.local/lib/node_modules`, facts.link && facts.real === target && facts.uid === 0 &&
      facts.linkUid === 0, facts);
    check(`${id}: the registry was asked for its packument and tarball`,
      asked.includes(`/${packages[id].name}`) && asked.includes(`/-/${id}-${packages[id].version}.tgz`), asked);
  }
  // harnesses.ts verifiedTarball: no official registry to ask, the chosen one's integrity, and the host's log says so
  const log = readFileSync(serviceLog, 'utf8');
  check('the official registry unreachable: each tarball checked against the chosen registry, and said',
    [['Pi', 'pi'], ['Claude Code', 'claude']].every(([label, id]) =>
      log.includes(`[harnesses] ${label} ${packages[id].name}@${packages[id].version}：未能与官方源核对`)), log.slice(-2000));

  // a native session of each harness through the page's routes
  for (const id of ['pi', 'claude']) {
    const made = await api('POST', '/api/agent/new', { type: 'ensure_session', harness: id, cwd: '/workspace' });
    if (!check(`${id}: a session is made`, made.status === 200 && typeof made.json.sessionId === 'string', made.json)) continue;
    const session = made.json.sessionId;
    const text = `root smoke ${id} ${randomBytes(4).toString('hex')}`;
    const sent = await api('POST', `/api/agent/${session}`, { type: 'prompt', message: text });
    check(`${id}: the prompt is accepted`, sent.status === 200, sent.json);
    let history;
    try {
      history = await until(`${id}'s session history`, async () => {
        const lease = await api('POST', `/api/agent/${session}/lease`, {});
        const page = await api('GET', `/api/sessions/${session}?tail=50`);
        const seen = JSON.stringify(page.json.context ?? {});
        const replied = id === 'pi' || seen.includes(`echo ${text}`);
        return lease.json.running === false && seen.includes(text) && replied ? { page: page.json, lease: lease.json } : undefined;
      }, 120);
    } catch (error) {
      const page = await api('GET', `/api/sessions/${session}?tail=50`);
      check(`${id}: the session answers and settles`, false, { error: String(error), history: page.json });
      continue;
    }
    check(`${id}: the session answers and settles`, !history.lease.error && !history.lease.interrupted, history);
  }
} catch (error) {
  check('the smoke ran to its end', false, String(error?.stack ?? error));
}
await stop(checks.every(c => c.ok) ? 0 : 1);
