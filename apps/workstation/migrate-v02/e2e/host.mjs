// carries: workstation/migrate-v02/*, workstation/service/migrations.ts, workstation/service/migration-ssh.ts, workstation/service/migration-samehost.ts, workstation/service/import-v02-upload.ts, workstation/service/import-v02-sessions.ts, workstation/service/session-skills.ts, workstation/bundle/package.mjs, client/src/renderer/migration/migration-api.ts
// The migration e2e's v0.3 half (run.sh runs it inside `unshare -n -m -p -f`: loopback only, its own /etc/hosts and
// /etc/passwd, and every process it starts dies with it). It boots real v0.3 hosts from an unpacked Bundle release —
// stage 1 (station/launcher/supervise.mjs) starts the built-in AIHub, `pf supervise` and the station — and drives them
// only through what a user's page and the import/export conversations use: the station's HTTP routes (login,
// workspaces, 「数据迁移」's /api/migrations with the page's own client (client migration-api.ts), 「⋯ → 导出」,
// sessions), the skills the station links and the scripts they name, and pf. The old machine 「数据迁移」 pulls from is
// this machine as SSH reaches it: an sshd on 127.0.0.1 in the namespace (Machine), root's login, the machine's docker.
// Commands:
//   kit     --out DIR                       数据迁移 ① 「下载」 (export-v02-kit.tar.gz + its sha256)
//   import  --mode local|external --facts F --out DIR [--hub-data D --hub-key F]
//                                           acceptance ②③④ for a v0.2.4 package, pulled from its running container
//   v03     --out DIR                       v0.3 → v0.3: 「⋯ → 导出」 on one host, 「数据迁移」 on another
// Common: --work DIR (scratch), --release DIR (unpacked Bundle), --fakepi F (G HEAD test/fakepi), --machine DIR (root's
// home in this namespace: run.sh binds an /etc/passwd naming it, so the old machine's .ssh is that directory's). Writes
// <out>/checks.json and exits 1 if any check failed. Never prints a credential.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { userInfo } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { answer, exportPath, kitPath, migrationApi } from '../../../client/src/renderer/migration/migration-api.ts';

const e2e = dirname(fileURLToPath(import.meta.url));
const [command, ...rest] = process.argv.slice(2);
const opt = {};
for (let i = 0; i < rest.length; i += 2) opt[rest[i].replace(/^--/, '')] = rest[i + 1];
for (const name of ['work', 'release', 'fakepi', 'out', 'machine']) if (!opt[name]) throw new Error(`--${name} is required`);
mkdirSync(opt.out, { recursive: true });
const origin = 'http://127.0.0.1:30141';
const checks = [];
const say = text => process.stderr.write(`mige-host: ${text}\n`);
function check(name, ok, detail = '') {
  checks.push({ name, ok: !!ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  say(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`);
  return !!ok;
}
/**
 * A defect outside the migration lanes that this e2e works around the way the product tells the owner to: KNOWN while
 * it stands (reported, not failing), PASS once fixed — then turn it into a check and drop the workaround.
 */
function known(name, ok, detail = '') {
  checks.push({ name, ok: true, known: !ok, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
  say(`${ok ? 'PASS' : 'KNOWN'} ${name}${!ok && detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`);
  return !!ok;
}
const save = (name, value) => writeFileSync(join(opt.out, name), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
async function until(what, find, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(500);
  }
}

// ------------------------------------------------------------------------------------------------ the model stand-in
function startModels(log) {
  const child = spawn(process.execPath, [join(e2e, 'models.mjs'), '--port', '8080', '--host', '127.0.0.1', '--log', log], { stdio: 'ignore' });
  return child;
}
/**
 * A command of this machine, as an absolute path: the first on PATH, else in $HOME/.local/bin (where a per-user install
 * and a v0.3 host's container engine put it). Throws naming what is missing.
 */
function machineCommand(name) {
  const dirs = [...(process.env.PATH ?? '').split(':').filter(dir => dir.startsWith('/')), ...(process.env.HOME ? [join(process.env.HOME, '.local', 'bin')] : [])];
  for (const dir of dirs) {
    const path = join(dir, name);
    try { accessSync(path, constants.X_OK); if (statSync(path).isFile()) return path; } catch { /* not here */ }
  }
  throw new Error(`no ${name} on this machine: not on PATH nor in $HOME/.local/bin (${dirs.join(':')}); run.sh needs it`);
}
const modelTurns = log => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

// ------------------------------------------------------------------------------------------------ a v0.3 host
class Host {
  constructor(name, { aihub }) {
    this.name = name;
    this.aihub = aihub;
    this.root = join(opt.work, name);
    this.state = join(this.root, 'state');
    this.wsRoot = join(this.root, 'workspaces');
    this.home = join(this.state, 'home');
    this.mige = join(this.root, 'mige');
    this.password = randomBytes(18).toString('base64url');
    this.cookie = '';
  }

  get pfEnv() {
    return { HOME: this.home, PATH: `${join(this.rel, 'bin')}:/usr/local/bin:/usr/bin:/bin`, XDG_CONFIG_HOME: join(this.state, 'polyforge-config'),
      POLYFORGE_DATA_DIR: join(this.state, 'polyforge-data'), PF_DAEMON_SOCKET: join(this.state, 'polyforge-data', 'daemon.sock') };
  }

  /** The environment a station conversation's shell has (the station's own, minus the login secret). */
  get sessionEnv() { return { ...this.pfEnv, PF_STATION_STATE: this.state, PF_STATION_WORKSPACE: this.wsRoot }; }

  async start() {
    if (!this.rel) this.setup();
    await this.launch();
  }

  setup() {
    for (const dir of [this.state, this.wsRoot, join(this.home, '.pi', 'agent'), join(this.home, '.claude'), join(this.mige, 'plans')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The model stand-in, as the owner would configure Pi and Claude on this host.
    writeFileSync(join(this.home, '.pi', 'agent', 'models.json'), JSON.stringify({ providers: { fixture: {
      baseUrl: 'http://models.mige.test:8080/v1', api: 'openai-completions', apiKey: 'fixture-key', models: [{ id: 'mige-model' }] } } }));
    writeFileSync(join(this.home, '.pi', 'agent', 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'mige-model',
      defaultThinkingLevel: 'off', retry: { enabled: false } }));
    writeFileSync(join(this.home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://models.mige.test:8080',
      ANTHROPIC_API_KEY: 'sk-ant-mige-fixture-not-a-key', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } }));
    // A git identity, as the owner sets on any machine that commits (the daemon commits capsule chains with it).
    writeFileSync(join(this.home, '.gitconfig'), '[user]\n\tname = E2E\n\temail = e2e@e2e.invalid\n');
    // The release, where stage 0 would have put it.
    this.id = randomUUID();
    this.rel = join(this.state, 'components', 'releases', this.id);
    cpSync(opt.release, this.rel, { recursive: true, verbatimSymlinks: true });
    // The fake step harness (test/fakepi's claude persona calls the pf beside it).
    cpSync(opt.fakepi, join(this.mige, 'fakepi'));
    chmodSync(join(this.mige, 'fakepi'), 0o755);
    symlinkSync(join(this.rel, 'bin', 'pf'), join(this.mige, 'pf'));
    writeFileSync(join(this.mige, 'fakeclaude'), `#!/bin/sh\nFAKEPI_PLANS=${join(this.mige, 'plans')} exec ${join(this.mige, 'fakepi')} "$@"\n`, { mode: 0o755 });
  }

  async launch() {
    const claude = realpathSync(machineCommand('claude'));
    const pi = machineCommand('pi');
    const env = {
      ...this.pfEnv, PATH: `/usr/local/bin:/usr/bin:/bin`, LANG: 'C.UTF-8', IS_SANDBOX: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1',
      PF_BOOT_ABI: '1', PF_BOOT_MODE: 'normal', PF_BOOT_VERSION: '0.3.0-dev.28', PF_BOOT_RELEASE: this.id, PF_BOOT_RELEASE_DIR: this.rel,
      PF_STATION_LAUNCHER: 'm1', PF_STATION_STATE: this.state, PF_STATION_WORKSPACE: this.wsRoot, PF_STATION_ORIGIN: origin,
      PF_STATION_PASSWORD: this.password, PF_STATION_OWNER_NAME: 'E2E', PF_STATION_PI: pi, PF_STATION_CLAUDE: claude,
      ...(this.aihub ? { PF_STATION_AIHUB_DEFAULT: 'on' } : {}),
    };
    delete env.XDG_CONFIG_HOME; delete env.POLYFORGE_DATA_DIR; delete env.PF_DAEMON_SOCKET;
    this.log = join(opt.out, `${this.name}-launcher.log`);
    const fd = openSync(this.log, 'a');
    this.child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(this.rel, 'station', 'launcher', 'supervise.mjs')],
      { env, cwd: this.state, stdio: ['ignore', fd, fd], detached: true });
    closeSync(fd);
    this.exited = new Promise(done => this.child.once('exit', done));
    await until(`${this.name} to serve`, async () => {
      if (this.child.exitCode !== null) throw new Error(`${this.name}: the launcher exited (${this.log})`);
      try { return (await fetch(`${origin}/api/web-auth`)).ok; } catch { return false; }
    }, 180);
    await this.login();
    // The daemon answers, and the built-in AIHub's Cell has its key (hub.mjs rotates it after the daemon is ready).
    await until(`${this.name}'s daemon`, () => this.pf(['--json', 'ops', 'status']).status === 0, 120);
    if (this.aihub) await until(`${this.name}'s built-in AIHub Cell`, () => this.pf(['--json', '--profile', 'default', 'projects', 'list']).status === 0, 120);
    say(`${this.name} up (release ${this.id})`);
  }

  async stop() {
    if (!this.child || this.child.exitCode !== null) return;
    try { process.kill(-this.child.pid, 'SIGTERM'); } catch { /* gone */ }
    const timer = setTimeout(() => { try { process.kill(-this.child.pid, 'SIGKILL'); } catch { /* gone */ } }, 90_000);
    await this.exited;
    clearTimeout(timer);
    // Session harnesses and pf children that left the group: the pid namespace ends them with this script anyway.
    say(`${this.name} stopped`);
  }

  pf(args, { cwd = this.ws ?? this.wsRoot, input } = {}) {
    const r = spawnSync(join(this.rel, 'bin', 'pf'), args, { env: this.pfEnv, cwd, input, encoding: 'utf8', timeout: 180_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  }

  pfJson(args, options) {
    const r = this.pf(['--json', ...args], options);
    let data; try { data = JSON.parse(r.stdout); } catch { data = undefined; }
    return { ...r, data };
  }

  async api(method, path, body) {
    const headers = { cookie: this.cookie, origin };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${origin}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  }

  async login() {
    const res = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ password: this.password }) });
    const cookie = res.headers.get('set-cookie');
    if (!res.ok || !cookie) throw new Error(`${this.name}: login answered ${res.status}`);
    this.cookie = cookie.split(';')[0];
  }

  /** The panel's client (client migration-api.ts) over this host, same origin with the login cookie, as the page sends it. */
  get migrations() {
    return migrationApi(async (method, path, body) => {
      const r = await this.api(method, path, body);
      return answer(r.status, typeof r.data === 'object' ? r.data : undefined);
    });
  }

  async addWorkspace(name, profile, project) {
    if (this.aihub && profile === 'default') {
      const made = await this.api('POST', '/api/settings/projects', { action: 'create', profile, name: project });
      if (made.status !== 200) throw new Error(`create project ${project}: ${made.status} ${JSON.stringify(made.data).slice(0, 300)}`);
    }
    const added = await this.api('POST', '/api/workspaces', { name, create: true, bindings: [{ profile, projects: [project] }] });
    if (added.status !== 200) throw new Error(`add workspace ${name}: ${added.status} ${JSON.stringify(added.data).slice(0, 300)}`);
    this.ws = realpathSync(join(this.wsRoot, name));
    this.profile = profile;
    this.project = project;
    const set = this.pf(['--profile', profile, 'config', 'set', 'claude_bin', join(this.mige, 'fakeclaude')]);
    if (set.status !== 0) throw new Error(`claude_bin: ${set.stderr}`);
    return this.ws;
  }

  async sessions() { return (await this.api('GET', '/api/sessions')).data; }

  async prompt(id, message) {
    const r = await this.api('POST', `/api/agent/${id}`, { type: 'prompt', message });
    if (r.status !== 200) throw new Error(`prompt ${id}: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
  }

  async history(id) { return (await this.api('GET', `/api/sessions/${id}?tail=200`)).data?.context ?? []; }

  /** Prompts session ID and waits for an answer row naming the stand-in's reply to MESSAGE. */
  async converse(id, message) {
    await this.prompt(id, message);
    return until(`the answer to ${message}`, async () => JSON.stringify(await this.history(id)).includes(`答${message}`), 120);
  }

  async newSession(harness, message) {
    const r = await this.api('POST', '/api/agent/new', { type: 'ensure_session', harness, cwd: this.ws });
    if (r.status !== 200) throw new Error(`new session: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
    await this.converse(r.data.sessionId, message);
    return r.data.sessionId;
  }

  /** The script a linked skill names (SKILL.md 脚本位置), resolved through the station's link in HOME. */
  script(skill) {
    const linked = join(this.home, '.pi', 'agent', 'skills', skill);
    const dir = realpathSync(linked);
    return skill === 'import-v02' ? join(dir, '..', '..', 'migrate-v02', 'import-v02.mjs') : join(dir, '..', '..', 'export-v02.mjs');
  }

  run(skill, args, { cwd = this.ws } = {}) {
    const r = spawnSync(process.execPath, [this.script(skill), ...args], { cwd, env: this.sessionEnv, encoding: 'utf8', timeout: 600_000 });
    let data; try { data = JSON.parse(r.stdout); } catch { data = undefined; }
    return { status: r.status, data, stdout: r.stdout, stderr: r.stderr };
  }

  /** 「⋯ → 导出」: the host opens the export conversation in this workspace (the page's exportWorkspace, same request). */
  async exportConversation() {
    const r = await this.api('POST', exportPath, { workspace: this.ws });
    if (r.status !== 200) throw new Error(`export: ${r.status} ${JSON.stringify(r.data).slice(0, 300)}`);
    return r.data.session;
  }
}

// ------------------------------------------------------------------------------------------------ the old machine
const machinePath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/**
 * The machine the old environment runs on, as 数据迁移 reaches it: an sshd on 127.0.0.1:2222 in this namespace, root's
 * login, docker on this machine's daemon (the v0.2.4 workstation's container). Root's home here is --machine (run.sh
 * binds an /etc/passwd naming it), so this sshd's authorized_keys and the one-line command the user types on the machine
 * only ever touch that directory's .ssh.
 */
class Machine {
  constructor() {
    this.home = opt.machine;
    this.dir = join(opt.work, 'machine-sshd');
    this.port = 2222;
  }

  async start() {
    // Nothing below may reach the real root's .ssh: the namespace's passwd must name the throwaway home.
    if (userInfo().homedir !== this.home) throw new Error(`root's home in this namespace is ${userInfo().homedir}, not ${this.home} (run.sh's /etc/passwd bind)`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // The machine's docker where root's login finds it: on sshd's PATH, else (a v0.3 host's own container engine) in
    // root's ~/.local/bin — this throwaway home's, linked to the docker this runs with.
    const docker = machineCommand('docker');
    if (!machinePath.split(':').includes(dirname(docker))) {
      mkdirSync(join(this.home, '.local', 'bin'), { recursive: true });
      if (!existsSync(join(this.home, '.local', 'bin', 'docker'))) symlinkSync(docker, join(this.home, '.local', 'bin', 'docker'));
    }
    const key = join(this.dir, 'host_ed25519');
    if (!existsSync(key)) {
      const made = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'mige-machine', '-f', key], { encoding: 'utf8' });
      if (made.status !== 0) throw new Error(`ssh-keygen: ${made.stderr}`);
    }
    const config = join(this.dir, 'sshd_config');
    writeFileSync(config, [`Port ${this.port}`, 'ListenAddress 127.0.0.1', `HostKey ${key}`, `PidFile ${join(this.dir, 'sshd.pid')}`,
      'PermitRootLogin prohibit-password', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes',
      'AuthorizedKeysFile .ssh/authorized_keys', 'StrictModes no', 'UsePAM no', 'PrintMotd no', ''].join('\n'));
    const sshd = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find(path => existsSync(path));
    if (!sshd) throw new Error('no sshd on this machine (openssh-server)');
    const fd = openSync(join(opt.out, 'machine-sshd.log'), 'a');
    this.child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', fd, fd] });
    closeSync(fd);
    await until('the old machine\'s sshd', () => new Promise(done => {
      const socket = connect(this.port, '127.0.0.1', () => { socket.destroy(); done(true); });
      socket.on('error', () => done(false));
    }), 30);
  }

  /** A command the user types in a shell on the old machine (root, its home). */
  shell(command) {
    return spawnSync('sh', ['-c', command], { env: { HOME: this.home, PATH: machinePath, LANG: 'C.UTF-8' }, encoding: 'utf8', timeout: 60_000 });
  }

  keys() {
    const file = join(this.home, '.ssh', 'authorized_keys');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  }

  stop() { if (this.child?.exitCode === null) this.child.kill('SIGTERM'); }
}

// ------------------------------------------------------------------------------------------------ shared steps
function fakePlan(host) {
  // Spawn ordinals continue the chain: #1 one and #2 two ran on v0.2; here #3 finishes two and #4 parks on three.
  writeFileSync(join(host.mige, 'plans', 'default.json'), JSON.stringify({ actions: [
    { do: 'envelope', id: 'one', outcome: 'completed' }, { do: 'envelope', id: 'two', silent: true },
    { do: 'envelope', id: 'two', outcome: 'completed' }, { do: 'envelope', id: 'three', silent: true }] }));
}

function spawnJournal(capsule) {
  const path = join(capsule, 'runtime-state', 'spawn-journal.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

/**
 * 「数据迁移」 ②–④ the way the panel drives them (client migration-api.ts over the host's /api/migrations): the target
 * workspace, the old machine over SSH logged in with the one-line command typed there, the container (or the machine's
 * own directory) and the package, the transfer. Returns the job once importable, with the answer to 「开始传输」.
 */
async function migrate(host, machine, { container, path, sha, what }) {
  const api = host.migrations;
  const listed = await api.list(host.ws);
  check(`${what}: 数据迁移 ② lists the workspace as a target with its free space`, listed.workspaces?.some(row => row.path === host.ws) && listed.free > 0,
    { workspaces: listed.workspaces, free: listed.free });
  const made = await api.create({ workspace: host.ws, source: { kind: 'ssh', host: '127.0.0.1', port: machine.port, user: 'root', label: 'root@127.0.0.1' } });
  check(`${what}: ③ a new job waits for the login with the one-line command and the machine's host key to confirm`, made.status === 'login'
    && typeof made.oneLiner === 'string' && /^SHA256:/.test(made.hostKey?.fingerprint ?? ''), { status: made.status, hostKey: made.hostKey });
  const typed = machine.shell(made.oneLiner ?? 'false');
  check(`${what}: ③ the one-line command, run on the old machine, installed the job's temporary key`, typed.status === 0
    && new RegExp(`^restrict,expiry-time="\\d{12}Z" ssh-ed25519 \\S+ pf-migx:${made.id}:`, 'm').test(machine.keys()), typed.stderr);
  const ready = await api.login(made.id, { method: 'installed', confirmHostKey: true });
  check(`${what}: ③ logged in to the old machine (same machine, docker usable)`, ready.status === 'ready' && ready.sameMachine === true && ready.docker === 'direct',
    { status: ready.status, sameMachine: ready.sameMachine, docker: ready.docker, error: ready.error });
  let source;
  if (container) {
    const containers = await api.containers(made.id);
    const row = containers.find(c => c.id === container);
    check(`${what}: ③ the v0.2.4 workstation's container is listed, running and marked as the old environment`, row?.candidate === true && row.state === 'running',
      row ?? containers.filter(c => c.candidate));
    const found = await api.packages(made.id, container);
    save(`${what}-packages.json`, found);
    check(`${what}: ③ the package search in the container found the export with its .sha256 and manifest`,
      found.some(p => p.path === path && p.sha256 === sha && p.manifest), found);
    source = { container, path };
  } else {
    const found = await api.packages(made.id, undefined, path);
    save(`${what}-packages.json`, found);
    check(`${what}: ③ the path typed by hand reads as the export package with its .sha256 and manifest`,
      found.length === 1 && found[0].path === path && found[0].sha256 === sha && found[0].manifest, found);
    source = { path };
  }
  const started = await api.start(made.id, source);
  const job = started.status === 'importable' ? started : await until(`${what}: the transfer`, async () => {
    const now = await api.get(made.id);
    return ['importable', 'failed', 'needs-auth', 'canceled'].includes(now.status) && (now.status !== 'importable' || now.keyRemoved) ? now : undefined;
  }, 600).catch(error => ({ status: 'timeout', error: error.message }));
  save(`${what}-job.json`, job);
  check(`${what}: ④ the package arrived, its sha256 checked against the export's (importable)`, job.status === 'importable' && job.package?.sha256 === sha,
    { status: job.status, package: job.package, error: job.error });
  check(`${what}: ④ the temporary key is gone from the old machine`, job.keyRemoved === true && !machine.keys().includes(`pf-migx:${made.id}:`), machine.keys());
  return { job, started };
}

/** ⑤ 「导入」 on an importable job: the import conversation the host opened, in the list; the import.json it hands the skill. */
async function importConversation(host, result, what) {
  const conversation = result.session;
  check(`${what}: ⑤ 导入 opened the import conversation`, result.job.status === 'imported' && typeof conversation?.id === 'string'
    && result.job.import?.sessionId === conversation.id, result);
  const listed = (await host.sessions()).sessions.find(s => s.id === conversation?.id);
  check(`${what}: the import conversation is in the session list under the workspace`, listed && listed.workspace && listed.cwd === host.ws
    && /^导入 v0\.2 数据 · [0-9a-f]{8}$/.test(listed.name), listed);
  const linked = ['import-v02', 'export-v02', 'polyforge', 'output-format'].every(skill =>
    existsSync(join(host.home, '.pi', 'agent', 'skills', skill, 'SKILL.md')) && existsSync(join(host.home, '.claude', 'skills', skill, 'SKILL.md')));
  check(`${what}: the Bundle skills (polyforge, output-format, import, export) are linked for Pi and Claude`, linked);
  return join(host.ws, result.job.import?.dir ?? 'missing', 'import.json');
}

// ------------------------------------------------------------------------------------------------ kit
async function cmdKit() {
  const host = new Host('kit', { aihub: false });
  try {
    await host.start();
    const listed = await host.migrations.list();
    check('kit: 数据迁移 ① offers the export tool', listed.kit && /^[0-9a-f]{64}$/.test(listed.kit.sha256) && listed.kit.file === 'export-v02-kit.tar.gz', listed.kit);
    const res = await fetch(`${origin}${kitPath}`, { headers: { cookie: host.cookie } });
    const bytes = Buffer.from(await res.arrayBuffer());
    const header = res.headers.get('x-kit-sha256');
    check('kit: 「下载」 serves export-v02-kit.tar.gz whose sha256 matches what ① shows', res.ok && sha256(bytes) === header && header === listed.kit?.sha256
      && /filename="export-v02-kit\.tar\.gz"/.test(res.headers.get('content-disposition') ?? ''), { status: res.status, header, listed: listed.kit?.sha256 });
    writeFileSync(join(opt.out, 'export-v02-kit.tar.gz'), bytes);
    writeFileSync(join(opt.out, 'export-v02-kit.sha256'), `${header}\n`);
  } finally { await host.stop(); }
}

// ------------------------------------------------------------------------------------------------ import (②③④)
async function cmdImport() {
  const mode = opt.mode;
  const facts = JSON.parse(readFileSync(opt.facts, 'utf8'));
  const models = join(opt.out, 'models-v03.jsonl');
  const modelServer = startModels(models);
  let hub;
  const host = new Host(`import-${mode}`, { aihub: mode === 'local' });
  const machine = new Machine();
  try {
    await machine.start();
    if (mode === 'external') {
      // The team AIHub the v0.2.4 workstation used, now reached from this host by the same name (hub.mige.test).
      hub = spawn(join(opt.release, 'bin', 'pf'), ['aihub', '--data-dir', opt['hub-data'], '--listen', '127.0.0.1:8421'],
        { stdio: ['ignore', openSync(join(opt.out, 'team-aihub.log'), 'a'), openSync(join(opt.out, 'team-aihub.log'), 'a')] });
      await until('the team AIHub', async () => { try { return (await fetch('http://hub.mige.test:8421/api/v1/me')).status === 401; } catch { return false; } }, 60);
    }
    await host.start();
    if (mode === 'external') {
      const key = readFileSync(opt['hub-key'], 'utf8').trim();
      const added = await host.api('POST', '/api/settings/config', { kind: 'cell-add', id: 'team', server: 'http://hub.mige.test:8421', apiKey: key });
      if (added.status !== 200) throw new Error(`cell-add: ${added.status} ${JSON.stringify(added.data).slice(0, 300)}`);
      await host.addWorkspace('w1', 'team', 'team');
    } else {
      await host.addWorkspace('w1', 'default', 'demo');
    }
    const p = ['--profile', host.profile];
    fakePlan(host);
    // What the host had before the import (acceptance ④: untouched by the undo).
    writeFileSync(join(host.ws, 'conflict.md'), 'v0.3 已有的 conflict.md\n');
    writeFileSync(join(host.ws, 'keep.txt'), 'v0.3 已有的文件\n');
    const preMemory = host.pfJson([...p, 'remember', '--project', host.project, '--type', 'fact.e2e', '--title', 'v0.3 原有记忆', 'v0.3 原有记忆 mige-pre-token']);
    check('setup: a memory written on v0.3 before the import', preMemory.status === 0 && preMemory.data?.id, preMemory.stderr);
    const preSession = await host.newSession('pi', 'v0.3 原有会话');
    const before = (await host.sessions()).sessions.map(s => s.id);

    // ② 「数据迁移」: this host pulls the package from the v0.2.4 workstation's container on the old machine, then 「导入」
    // opens the import conversation and links the skill.
    const moved = await migrate(host, machine, { container: facts.container, path: facts.container_package, sha: facts.package_sha, what: 'import' });
    check('import: the transfer went over SSH from the container (this host runs outside Docker, so not the same-machine copy)',
      moved.started.transport === 'stream' && moved.started.fallbackReason === '目标主机不在 Docker 容器里', moved.started);
    const result = await host.migrations.importJob(moved.job.id);
    save('import.json', result);
    const importJson = await importConversation(host, result, 'import');
    check('import: the import id is the package sha256 the v0.2.4 export wrote', result.job.import?.importId === facts.package_sha,
      { got: result.job.import?.importId, want: facts.package_sha });

    // The conversation's script: inspect (read only), the conflict question, apply.
    const inspected = host.run('import-v02', ['inspect', importJson]);
    save('inspect.json', inspected.data ?? inspected.stdout);
    check('inspect: ok', inspected.status === 0 && inspected.data?.ok !== false, inspected.data ?? inspected.stderr);
    const conflict = (inspected.data?.conflicts ?? []).find(c => c.path === 'conflict.md');
    check('inspect: names conflict.md as a conflict with its choices', conflict && conflict.choices?.includes('v02'), inspected.data?.conflicts);
    check('inspect: wrote nothing (no imported file yet)', !existsSync(join(host.ws, 'notes', 'plan.md')));
    const decisions = { files: Object.fromEntries((inspected.data?.conflicts ?? []).map(c => [c.path, c.path === 'conflict.md' ? 'v02' : 'keep'])), default: null };
    const decisionsFile = join(dirname(importJson), 'decisions.json');
    writeFileSync(decisionsFile, JSON.stringify(decisions, null, 2));
    const applied = host.run('import-v02', ['apply', importJson, '--decisions', decisionsFile]);
    save('apply.json', applied.data ?? applied.stdout);
    check('apply: ok', applied.status === 0 && applied.data?.ok !== false, applied.data ?? applied.stderr);

    // ③ sessions in the list and continued by the real harnesses.
    const after = (await host.sessions()).sessions;
    const imported = after.filter(s => !before.includes(s.id) && s.id !== result.session?.id);
    save('sessions-after-import.json', imported);
    check('③ sessions: the v0.2 Pi, Pi Web Pi, Pi Web Claude and Claude sessions are in the list', imported.length === 4
      && imported.filter(s => s.harness === 'pi').length === 2 && imported.filter(s => s.harness === 'claude').length === 2,
      imported.map(s => ({ name: s.name, harness: s.harness })));
    const piWeb = imported.find(s => s.harness === 'pi' && JSON.stringify(s).includes('一'));
    const claudeWeb = imported.find(s => s.harness === 'claude' && JSON.stringify(s).includes('甲'));
    const turnsBefore = modelTurns(models).length;
    if (piWeb) await host.converse(piWeb.id, '三：在 v0.3 上续聊');
    if (claudeWeb) await host.converse(claudeWeb.id, '丙：在 v0.3 上续聊');
    const sent = modelTurns(models).slice(turnsBefore);
    save('continued-turns.json', sent);
    const piTurns = sent.find(t => t.api === 'openai' && t.turns.at(-1) === 'user:三：在 v0.3 上续聊');
    check('③ Pi: the continued Pi Web session sent its v0.2 turns to the model', piTurns && piTurns.turns.slice(0, 4).join('|')
      === 'user:一：Pi Web 的 Pi 会话|assistant:答一：Pi Web 的 Pi 会话|user:二：Pi 第二轮|assistant:答二：Pi 第二轮', piTurns ?? sent);
    const claudeTurns = sent.find(t => t.api === 'anthropic' && t.turns.at(-1) === 'user:丙：在 v0.3 上续聊');
    check('③ Claude: the continued Pi Web Claude session sent its v0.2 turns to the model', claudeTurns
      && claudeTurns.turns.includes('user:甲：Pi Web 的 Claude 会话') && claudeTurns.turns.includes('assistant:答乙：Claude 第二轮'), claudeTurns ?? sent);

    // ③ files, repository, scratch.
    const ws = host.ws;
    const read = rel => existsSync(join(ws, rel)) ? readFileSync(join(ws, rel), 'utf8') : null;
    check('③ files: notes/plan.md and notes/todo.txt are in the workspace', read('notes/plan.md')?.includes('v0.2 工作区里的笔记') && read('notes/todo.txt') === 'todo: migrate\n');
    check('③ files: tools/run.sh kept its executable bit', existsSync(join(ws, 'tools/run.sh')) && (statSync(join(ws, 'tools/run.sh')).mode & 0o100) !== 0);
    check('③ files: the conflict answer v02 saved conflict.md.v02 and left conflict.md as it was', read('conflict.md') === 'v0.3 已有的 conflict.md\n'
      && read('conflict.md.v02') === 'v0.2 版本的 conflict.md\n');
    check('③ files: no credential decoy came over (.env, deploy.pem)', !existsSync(join(ws, '.env')) && !existsSync(join(ws, 'notes/deploy.pem')));
    check('③ files: the e2e lane came over as a user lane', existsSync(join(ws, '.polyforge/workflows/e2e-stub/workflow.yaml')));
    const head = spawnSync('git', ['-C', join(ws, '.repo/demo'), 'rev-parse', 'feature/unpushed'], { encoding: 'utf8' });
    check('③ repos: .repo/demo has the unpushed branch at its v0.2 commit', head.status === 0 && head.stdout.trim() === facts.repo_head, head.stdout || head.stderr);
    const scratchFound = spawnSync('sh', ['-c', `find '${ws}' -path '*20261201T000000Z-logs-ab12/log.txt' -o -path '*20261202T000000Z-s1/notes.md' -o -path '*t-1/out.txt'`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    check('③ scratch: the two chosen entries came over, the third did not', scratchFound.length === 2 && !scratchFound.some(f => f.includes('t-1/out.txt')), scratchFound);

    const refs = spawnSync('sh', ['-c', `grep -l '已关闭的旧工单' '${dirname(importJson)}'/work-items/*.md`], { encoding: 'utf8' }).stdout.trim();
    if (mode === 'local') check('③ work items: the closed v0.2 ticket is kept as a reference markdown, not a ticket', refs !== ''
      && !JSON.stringify(host.pfJson([...p, 'queue', '--limit', '200']).data ?? '').includes('已关闭的旧工单'), refs);
    // ③ memories and work items.
    const recall1 = host.pfJson([...p, 'recall', '--project', host.project, 'mige-recall-token-1']);
    check('③ memories: recall finds the v0.2 memory', recall1.status === 0 && JSON.stringify(recall1.data).includes('迁移 e2e 记忆：端口'), recall1.stderr || recall1.data);
    let resumedId = facts.paused;
    if (mode === 'local') {
      const row = (applied.data?.resume ?? []).find(r => r.oldId === facts.paused);
      check('apply: the paused ticket is imported as a new registration ticket to resume', row?.newSlug && row.mode === 'adopt', applied.data?.resume);
      const resumed = host.run('import-v02', ['resume', importJson, row?.newSlug ?? facts.paused_slug]);
      save('resume.json', resumed.data ?? resumed.stdout);
      check('③ resume (built-in): import-v02.mjs resume → pf submit --adopt-capsule accepted', resumed.status === 0 && resumed.data?.ok !== false, resumed.data ?? resumed.stderr);
      resumedId = resumed.data?.id ?? row?.id;
    } else {
      const resumeMd = read(join(result.job.import?.dir ?? 'missing', 'RESUME.md')) ?? '';
      save('RESUME.md', resumeMd);
      // The ticket's block: end-session, this host named the primary host (the team AIHub's backfill made the v0.2.4
      // workstation, registered first, the user's primary host, the only one its claims go to), then submit.
      const lines = resumeMd.split('\n').filter(line => /^pf /.test(line.trim()) && (line.includes(facts.paused) || / machines primary /.test(line)));
      check('③ resume (external): RESUME.md names end-session and submit for the paused ticket', lines.some(l => l.includes('ops end-session')) && lines.some(l => / submit /.test(l)), lines);
      const here = host.pfJson([...p, 'ops', 'status']).data?.machine_id;
      const primaryAt = lines.findIndex(l => / machines primary /.test(l));
      check('③ resume (external): RESUME.md names this host as the primary host before the submit', here && primaryAt >= 0
        && lines[primaryAt].trim().split(/\s+/).at(-1) === here && primaryAt < lines.findIndex(l => / submit /.test(l)), { here, lines });
      for (const line of lines) {
        const argv = line.trim().match(/"[^"]*"|\S+/g).map(part => part.replace(/^"|"$/g, '')).slice(1);
        const verb = argv.includes('end-session') ? 'end-session' : argv.includes('machines') ? 'machines primary' : 'submit';
        const r = host.pf(argv);
        save(`external-${verb.replace(' ', '-')}.log`, `${line}\nexit ${r.status}\n${r.stdout}\n${r.stderr}`);
        if (verb === 'submit') {
          // Every Cell runs on the Settings › Harness credentials: the Cell added in 设置 → AIHub executes with no restart.
          check('③ resume (external): the Cell added in 设置 → AIHub runs work items (execution not disabled)',
            !r.stderr.includes('execution is disabled'), r.stderr.trim());
        }
        check(`③ resume (external): pf ${verb} (RESUME.md) exits 0`, r.status === 0, r.stderr);
      }
    }
    const watched = await until('the resumed ticket to reach step three', async () => {
      const w = host.pfJson([...p, 'watch', resumedId, '--once']);
      return w.data?.execution?.current_step === 'three' ? w.data : undefined;
    }, 180).catch(error => ({ error: error.message }));
    save('resumed-watch.json', watched);
    check('③ resume: the ticket continued from its interrupted step to step three', watched.execution?.steps?.two?.status === 'done', watched.error ?? watched.execution);
    const capsules = existsSync(join(ws, 'capsules')) ? readdirSync(join(ws, 'capsules')) : [];
    const journal = capsules.flatMap(name => spawnJournal(join(ws, 'capsules', name)));
    save('resumed-spawn-journal.json', journal);
    const steps = journal.map(entry => `${entry.spawn_n}:${entry.step_id}`);
    check('③ resume: step one was not run again (spawns 1 one, 2 two on v0.2; 3 two, 4 three here)', steps.join(',') === '1:one,2:two,3:two,4:three', steps);

    // ④ undo: what this import brought goes, what was here stays; the changed sessions are kept and named.
    const undone = host.run('import-v02', ['undo', importJson]);
    save('undo.json', undone.data ?? undone.stdout);
    check('④ undo: ok', undone.status === 0 && undone.data?.ok !== false, undone.data ?? undone.stderr);
    const left = (await host.sessions()).sessions;
    const leftImported = imported.filter(s => left.some(l => l.id === s.id));
    check('④ undo: the imported sessions nobody touched are gone; the two continued ones are kept', leftImported.length === 2
      && leftImported.every(s => s.id === piWeb?.id || s.id === claudeWeb?.id), leftImported.map(s => s.name));
    check('④ undo: the session that was here before stays', left.some(s => s.id === preSession));
    check('④ undo: imported files are gone, the files that were here stay unchanged', !existsSync(join(ws, 'notes/plan.md')) && !existsSync(join(ws, 'conflict.md.v02'))
      && read('conflict.md') === 'v0.3 已有的 conflict.md\n' && read('keep.txt') === 'v0.3 已有的文件\n');
    const recallGone = host.pfJson([...p, 'recall', '--project', host.project, 'mige-recall-token-1']);
    const recallPre = host.pfJson([...p, 'recall', '--project', host.project, 'mige-pre-token']);
    if (mode === 'local') {
      check('④ undo: the imported memories are redacted (recall no longer finds them)', recallGone.status === 0 && !JSON.stringify(recallGone.data).includes('迁移 e2e 记忆：端口'), recallGone.data);
      const registered = host.pfJson([...p, 'queue', '--status', 'canceled', '--limit', '100']);
      check('④ undo: the imported registration ticket is canceled', JSON.stringify(registered.data ?? '').includes('登记工单'), registered.stderr || registered.data);
      const resumedNow = host.pfJson([...p, 'file', 'show', resumedId]);
      check('④ undo: the resumed ticket is kept (it ran here)', resumedNow.data && resumedNow.data.status !== 'canceled', resumedNow.data?.status);
    } else {
      check('④ undo (external): the team AIHub memory is untouched (it was never imported)', JSON.stringify(recallGone.data).includes('迁移 e2e 记忆：端口'), recallGone.data);
    }
    check('④ undo: the memory that was here before stays', recallPre.status === 0 && JSON.stringify(recallPre.data).includes('v0.3 原有记忆'), recallPre.data);

    // ④ again: the same package imports again after the undo (a new 数据迁移 job, a new apply with new idempotency keys).
    const second = await migrate(host, machine, { container: facts.container, path: facts.container_package, sha: facts.package_sha, what: 're-import' });
    check('re-import: the package already in place goes straight to importable (no second transfer)', second.started.status === 'importable'
      && second.started.transport === undefined, second.started);
    const again = await host.migrations.importJob(second.job.id);
    save('import-again.json', again);
    check('re-import: 导入 again opens a new import conversation on the same import directory', again.session?.id && again.session.id !== result.session?.id
      && again.job.import?.dir === result.job.import?.dir, again);
    // The new conversation asks the conflicts again (the undo cleared what the last one wrote).
    const reinspected = host.run('import-v02', ['inspect', importJson]);
    check('re-import: inspect ok', reinspected.status === 0 && reinspected.data?.ok !== false, reinspected.data ?? reinspected.stderr);
    writeFileSync(decisionsFile, JSON.stringify({ files: Object.fromEntries((reinspected.data?.conflicts ?? []).map(c => [c.path, c.path === 'conflict.md' ? 'v02' : 'keep'])), default: null }, null, 2));
    const reapplied = host.run('import-v02', ['apply', importJson, '--decisions', decisionsFile]);
    save('apply-again.json', reapplied.data ?? reapplied.stdout);
    check('re-import: apply ok', reapplied.status === 0 && reapplied.data?.ok !== false, reapplied.data ?? reapplied.stderr);
    check('re-import: the files are back', existsSync(join(ws, 'notes/plan.md')));
    if (mode === 'local') {
      const recallAgain = host.pfJson([...p, 'recall', '--project', host.project, 'mige-recall-token-1']);
      check('re-import: the memory is recallable again', JSON.stringify(recallAgain.data).includes('迁移 e2e 记忆：端口'), recallAgain.data);
    }
  } finally {
    await host.stop();
    machine.stop();
    if (hub) hub.kill('SIGTERM');
    modelServer.kill('SIGTERM');
  }
}

// ------------------------------------------------------------------------------------------------ v0.3 → v0.3
async function cmdV03() {
  const models = join(opt.out, 'models-v03.jsonl');
  const modelServer = startModels(models);
  const a = new Host('v03-source', { aihub: true });
  const b = new Host('v03-target', { aihub: true });
  const machine = new Machine();
  let pkg;
  let built;
  let sourceSessions;
  try {
    await a.start();
    await a.addWorkspace('src', 'default', 'alpha');
    await a.newSession('pi', '甲一：v0.3 源主机的 Pi 会话');
    await a.newSession('claude', '乙一：v0.3 源主机的 Claude 会话');
    writeFileSync(join(a.ws, 'v03-note.md'), 'v0.3 源主机的文件\n');
    const mem = a.pfJson(['--profile', 'default', 'remember', '--project', 'alpha', '--type', 'fact.e2e', '--title', 'v0.3 源记忆', 'v0.3 源主机的记忆 mige-v03-token']);
    check('v03 source: a memory on the source host', mem.status === 0, mem.stderr);
    // 「⋯ → 导出」: the host opens the export conversation; its script runs in that conversation's workspace and env.
    const conversation = await a.exportConversation();
    const listed = (await a.sessions()).sessions.find(s => s.id === conversation.id);
    check('v03 source: 「⋯ → 导出」 opened the export conversation in the session list', listed && listed.name === '导出数据 · src' && listed.cwd === a.ws, listed);
    // The export conversation is one of the workspace's sessions too: once it has answered (what the owner sees before
    // the skill runs) and Pi has written its transcript, it travels in the package with the two above. Waiting for both
    // keeps the export from racing Pi's first write.
    await until('the export conversation\'s answer', async () => /答[^"]*export-v02/.test(JSON.stringify(await a.history(conversation.id))), 120);
    let probe;
    await until('the probe to list the export conversation', () => {
      probe = a.run('export-v02', ['probe']);
      return probe.data?.sessions?.pi === 2 && probe.data?.sessions?.claude === 1;
    }, 60).catch(() => undefined);
    sourceSessions = (await a.sessions()).sessions.filter(s => s.cwd === a.ws);
    save('v03-probe.json', probe.data ?? probe.stdout);
    check('v03 source: probe recognises a v0.3 host with its built-in AIHub', probe.data?.source?.environment === 'v0.3-host' && probe.data?.source?.mode === 'local', probe.data?.source ?? probe.stderr);
    const build = a.run('export-v02', ['build', '--expect-sha', probe.data?.exporter?.sha256 ?? '', '--categories', 'sessions,files,memories', '--scratch', 'none', '--harness', 'none',
      '--test-mark', 'migrate-e2e']);
    save('v03-build.json', build.data ?? build.stdout);
    check('v03 source: build ok', build.status === 0 && build.data?.ok, build.data ?? build.stderr);
    built = build.data;
    pkg = join(opt.out, basename(build.data.package));
    cpSync(build.data.package, pkg);
    cpSync(`${build.data.package}.sha256`, `${pkg}.sha256`);
    check('v03 source: the package and its .sha256 agree', readFileSync(`${pkg}.sha256`, 'utf8').startsWith(`${sha256(readFileSync(pkg))}  `));
    const marked = spawnSync('tar', ['-xzOf', pkg, 'manifest.json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    check('v03 source: the package is marked as a test run\'s (manifest test)', marked.status === 0 && JSON.parse(marked.stdout).test === 'migrate-e2e', marked.stderr);
  } finally { await a.stop(); }
  try {
    await machine.start();
    await b.start();
    await b.addWorkspace('dst', 'default', 'beta');
    // 数据迁移 on the target: the source host's package where its export left it, a path typed by hand on the machine.
    const moved = await migrate(b, machine, { path: built.package, sha: built.sha256, what: 'v03 target' });
    const result = await b.migrations.importJob(moved.job.id);
    save('v03-import.json', result);
    const importJson = await importConversation(b, result, 'v03 target');
    const inspected = b.run('import-v02', ['inspect', importJson]);
    save('v03-inspect.json', inspected.data ?? inspected.stdout);
    check('v03 target: inspect ok and says the package is from a v0.3 host', inspected.status === 0 && JSON.stringify(inspected.data?.origin ?? '').includes('v0.3'), inspected.data?.origin ?? inspected.stderr);
    writeFileSync(join(dirname(importJson), 'decisions.json'), JSON.stringify({ files: {}, default: 'keep' }));
    const applied = b.run('import-v02', ['apply', importJson, '--decisions', join(dirname(importJson), 'decisions.json')]);
    save('v03-apply.json', applied.data ?? applied.stdout);
    check('v03 target: apply ok', applied.status === 0 && applied.data?.ok !== false, applied.data ?? applied.stderr);
    const imported = (await b.sessions()).sessions.filter(s => s.cwd === b.ws && s.id !== result.session?.id);
    const names = list => list.map(s => s.name).sort();
    check('v03 target: the source host\'s sessions are in the list', imported.length === sourceSessions.length && imported.length >= 3
      && JSON.stringify(names(imported)) === JSON.stringify(names(sourceSessions)), { imported: names(imported), source: names(sourceSessions) });
    const pi = imported.find(s => s.harness === 'pi' && s.name === '甲一：v0.3 源主机的 Pi 会话');
    const turnsBefore = modelTurns(models).length;
    if (pi) await b.converse(pi.id, '甲二：在目标主机续聊');
    const sent = modelTurns(models).slice(turnsBefore).find(t => t.turns.at(-1) === 'user:甲二：在目标主机续聊');
    check('v03 target: the continued Pi session sent the source host\'s turns', sent?.turns.includes('user:甲一：v0.3 源主机的 Pi 会话'), sent);
    const recall = b.pfJson(['--profile', 'default', 'recall', '--project', 'beta', 'mige-v03-token']);
    check('v03 target: recall finds the source host\'s memory', JSON.stringify(recall.data ?? '').includes('v0.3 源记忆'), recall.stderr || recall.data);
    check('v03 target: the source host\'s file is in the workspace', existsSync(join(b.ws, 'v03-note.md')));
  } finally {
    await b.stop();
    machine.stop();
    modelServer.kill('SIGTERM');
  }
}

let failed = false;
try {
  if (command === 'kit') await cmdKit();
  else if (command === 'import') await cmdImport();
  else if (command === 'v03') await cmdV03();
  else throw new Error('usage: host.mjs kit|import|v03 …');
} catch (error) {
  check(`${command}: ran to the end`, false, error?.stack ?? String(error));
  failed = true;
}
save('checks.json', checks);
const bad = checks.filter(c => !c.ok);
const knownCount = checks.filter(c => c.known).length;
if (knownCount) say(`${knownCount} known defect(s) worked around`);
say(`${checks.length - bad.length}/${checks.length} checks passed`);
process.exit(failed || bad.length ? 1 : 0);
