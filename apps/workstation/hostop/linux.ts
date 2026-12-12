import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, createReadStream, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { OpError, type HostPlatform, type RestorePurpose } from './operations.ts';
import { adminDir, adminHelper, adminJournal, adminLock, ensureAdminHelper } from './admin-uninstall.ts';

const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const systemctl = '/usr/bin/systemctl';
const sudo = '/usr/bin/sudo';
export const tailscale = '/usr/bin/tailscale';
export const units = ['polyforge-aihub.service', 'polyforge-station.service'] as const;
const exec = promisify(execFile);
export const versionName = (s: string) => s.length <= 64 && /^\d+\.\d+\.\d+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/.test(s);
export const snapshotName = (s: string) => /^[A-Za-z0-9][A-Za-z0-9.+-]{0,199}$/.test(s) && !s.endsWith('.partial');
const denied = (message: string): never => { throw new OpError(message); };
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
const obj = (x: unknown): Record<string, unknown> => x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : {};
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
export const node = (path: string) => { try { return lstatSync(path); } catch (e) { if (!missing(e)) throw e; return undefined; } };
const regular = (path: string) => node(path)?.isFile() === true;
const json = (path: string) => parse(readFileSync(path, 'utf8'));

interface Result { code: number; stdout: string; stderr: string }
export type Command = (file: string, args: string[], home: string, timeout?: number) => Promise<Result>;
export const command: Command = async (file, args, home, timeout = 20_000) => {
  try {
    const { stdout, stderr } = await exec(file, args, {
      env: { HOME: home, PATH: systemPath, LANG: 'C.UTF-8' }, cwd: '/', timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === 'number' ? err.code : -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
};

export interface Account { name: string; home: string; uid: number }
export function accountPaths(account: Account) {
  const { name, home, uid } = account;
  // These values appear literally in systemd, sudoers and the pf wrapper.
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(name) || !/^\/[A-Za-z0-9_./-]+$/.test(home) || posix.normalize(home) !== home ||
      home.endsWith('/') || home.split('/').some(part => part === '.' || part === '..') || (uid === 0) !== (name === 'root')) denied('hostop-account-invalid');
  return {
    install: uid === 0 ? '/opt/polyforge' : join(home, '.local/lib/polyforge'),
    state: uid === 0 ? '/var/lib/polyforge/station' : join(home, '.local/state/polyforge/station'),
    entry: uid === 0 ? '/usr/local/bin/pf' : join(home, '.local/bin/pf'),
  };
}
export async function nssAccount(key: string, cmd: Command = command): Promise<Account> {
  if (!/^(?:[a-z_][a-z0-9_-]{0,31}|\d+)$/.test(key)) denied('hostop-account-invalid');
  const r = await cmd('/usr/bin/getent', ['passwd', key], '/');
  const fields = r.stdout.trimEnd().split(':');
  if (r.code || fields.length !== 7 || r.stdout.trimEnd().includes('\n') || !/^\d+$/.test(fields[2])) denied('hostop-account-invalid');
  const account = { name: fields[0], uid: Number(fields[2]), home: fields[5] };
  if (!Number.isSafeInteger(account.uid) || account.uid >= 4294967295 || (key !== account.name && key !== String(account.uid))) denied('hostop-account-invalid');
  accountPaths(account);
  return account;
}
export async function lookupAccount(key: string, cmd: Command = command): Promise<Account> {
  const account = await nssAccount(key, cmd);
  const dir = node(account.home);
  if (realpathSync(account.home) !== account.home || !dir?.isDirectory() || dir.uid !== account.uid || (dir.mode & 0o022)) denied('hostop-home-invalid');
  return account;
}

export function sync(path: string) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }
function atomic(path: string, contents: string, mode = 0o600, exclusive = false, validate?: (file: string) => Promise<void>) {
  return publishFile(path, tmp => {
    writeFileSync(tmp, contents, { mode, flag: 'wx' });
    chmodSync(tmp, mode);
  }, exclusive, validate);
}
async function publishFile(path: string, write: (tmp: string) => void, exclusive = false, validate?: (file: string) => Promise<void>) {
  const dir = mkdtempSync(join(dirname(path), '.hostop-'));
  try {
    const tmp = join(dir, 'file');
    write(tmp);
    if (validate) await validate(tmp);
    if (!node(tmp)?.isSymbolicLink()) sync(tmp);
    if (exclusive) linkSync(tmp, path); else renameSync(tmp, path);
    sync(dirname(path));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function renderRootSetup(account: Account) {
  const { install, state } = accountPaths(account);
  const common = `ConditionPathExists=!${state}/host/hold\nStartLimitIntervalSec=0\n[Service]\nUser=${account.name}\nWorkingDirectory=/\n`;
  const end = '\nRestart=always\nRestartSec=2\n[Install]\nWantedBy=multi-user.target\n';
  const hub = `[Unit]\nDescription=Polyforge built-in AIHub\nAfter=network-online.target\nWants=network-online.target\n${common}` +
    `Environment=PF_AIHUB_BUILTIN=1\nExecStart=${install}/current/bin/pf aihub --data-dir ${state}/aihub/data --listen 127.0.0.1:8420\nTimeoutStopSec=20\nUMask=0077${end}`;
  // For ordinary accounts, read their writable environment only after systemd switches UID.
  const envFile = `${state}/host/station.env`;
  const station = `[Unit]\nDescription=Polyforge station\nAfter=network-online.target ${units[0]}\nWants=network-online.target ${units[0]}\n${common}` +
    `${account.uid === 0 ? `EnvironmentFile=${envFile}\n` : ''}ExecStart=${install}/current/runtime/bin/node${account.uid === 0 ? '' : ` --env-file=${envFile}`} ${install}/current/station/station.mjs\n` +
    `KillMode=mixed\nTimeoutStopSec=95\nUMask=0022\nLimitNOFILE=65536${end}`;
  const grants = ['start', 'stop', 'restart', 'is-active'].flatMap(action =>
    [[units[0]], [units[1]], [...units], [...units].reverse()].map(names => `${systemctl} ${action} ${names.join(' ')}`));
  return { hub, station, sudoers: `${account.name} ALL=(root) NOPASSWD: ${grants.join(', ')}\n` };
}

export function requireRootControlled(path: string) {
  if (!path.startsWith('/') || realpathSync(path) !== path) denied('hostop-root-staging-required');
  for (let part = path;; part = dirname(part)) {
    const st = node(part);
    if (!st || st.uid !== 0 || (st.mode & 0o022)) denied('hostop-root-staging-required');
    if (part === '/') break;
  }
}

const setupPython = '/usr/bin/python3';
const setupFlock = '/usr/bin/flock';
const visudo = '/usr/sbin/visudo';

const homeMetadata = String.raw`
# Fail before setup if the installed helper's standard library is incomplete.
import fcntl, json, os, pwd, re, stat, subprocess, sys, tempfile

if sys.version_info < (3, 9):
    sys.exit(3)

# O_PATH pins directory metadata without opening account files or following links.
flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open('/', flags)
try:
    for part in sys.argv[1][1:].split('/'):
        child = os.open(part, flags, dir_fd=fd)
        os.close(fd)
        fd = child
    st = os.fstat(fd)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != int(sys.argv[2]) or st.st_mode & 0o022:
        sys.exit(4)
except OSError:
    sys.exit(4)
finally:
    os.close(fd)
`;

function requireSetupExecutable(file: string) {
  try {
    requireRootControlled(dirname(file));
    let target = file;
    const atPath = node(file);
    if (file === setupPython && atPath?.isSymbolicLink()) {
      const link = readlinkSync(file);
      if (atPath.uid !== 0 || !/^(?:\/usr\/bin\/)?python3\.[0-9]+$/.test(link)) denied('hostop-admin-prerequisite-unavailable');
      target = join('/usr/bin', posix.basename(link));
    }
    if (!node(target)?.isFile()) denied('hostop-admin-prerequisite-unavailable');
    requireRootControlled(target);
    accessSync(target, constants.X_OK);
  } catch { denied('hostop-admin-prerequisite-unavailable'); }
}

async function verifySetupAccount(expected: Account, lookup: typeof nssAccount) {
  const matches = (actual: Account) => actual.name === expected.name && actual.uid === expected.uid && actual.home === expected.home;
  const byName = await lookup(expected.name);
  if (!matches(byName) || !matches(await lookup(String(expected.uid)))) denied('hostop-root-account-mismatch');
  return byName;
}

export async function resolveApprovedSetupAccount(expected: Account, caller: { uid?: string; name?: string }, lookup = nssAccount) {
  if (expected.uid === 0 || caller.uid !== String(expected.uid) || caller.name !== expected.name) denied('hostop-root-account-mismatch');
  return verifySetupAccount(expected, lookup);
}

async function verifySetupHome(account: Account, run: Command) {
  const r = await run(setupPython, ['-I', '-S', '-c', homeMetadata, account.home, String(account.uid)], '/');
  if (r.code === 4) denied('hostop-home-invalid');
  if (r.code !== 0 || r.stdout || r.stderr) denied('hostop-admin-python-unavailable');
}

export async function preflightAdminSetup(account: Account, remote: boolean,
  { lookup, executable, run } = { lookup: nssAccount, executable: requireSetupExecutable, run: command }) {
  accountPaths(account);
  if (!Number.isInteger(account.uid) || account.uid < 1 || account.uid >= 4294967295) denied('hostop-root-account-mismatch');
  await verifySetupAccount(account, lookup);
  for (const file of [setupPython, setupFlock, visudo, systemctl, ...(remote ? [tailscale] : [])]) executable(file);
  await verifySetupHome(account, run);
  await verifySetupAccount(account, lookup);
}

const unitPath = (unit: string) => join('/etc/systemd/system', unit);
export const sudoersPath = '/etc/sudoers.d/polyforge';
export const pfWrapper = (install: string) => `#!/bin/sh\nexec ${install}/current/bin/pf "$@"\n`;
export function installed(path: string, content: string, mode: number): boolean {
  const st = node(path);
  if (!st) return false;
  if (!st.isFile() || st.uid !== 0 || (st.mode & 0o7777) !== mode || readFileSync(path, 'utf8') !== content) denied('hostop-system-file-conflict');
  return true;
}
async function withAdminSetup<T>(turn: () => Promise<T>): Promise<T> {
  for (const [dir, mode] of [[dirname(adminDir), 0o755], [adminDir, 0o700]] as const) {
    requireRootControlled(dirname(dir));
    try { mkdirSync(dir, { mode }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    requireRootControlled(dir);
    const st = node(dir);
    if (!st?.isDirectory() || (dir === adminDir && (st.mode & 0o7777) !== mode)) denied('hostop-admin-directory-invalid');
    sync(dirname(dir));
  }
  requireSetupExecutable(setupFlock);
  const fd = openSync(adminLock, constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_RDWR, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600) denied('hostop-admin-lock-invalid');
    const lock = spawnSync(setupFlock, ['-nx', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
    if (lock.status !== 0) denied('hostop-admin-lock-unavailable');
    fsyncSync(fd);
    sync(adminDir);
    return await turn();
  } finally { closeSync(fd); }
}

export async function rootSetup(account: Account, remote: boolean) {
  if (account.uid === 0) return setupUnits(account, remote);
  if (process.getuid?.() !== 0 || process.geteuid?.() !== 0) denied('hostop-root-required');
  if (process.env.SUDO_UID !== String(account.uid)) denied('hostop-root-account-mismatch');
  return withAdminSetup(async () => {
    if (node(adminJournal)) denied('hostop-admin-uninstall-record-present');
    await preflightAdminSetup(account, remote);
    await setupUnits(account, remote, () => preflightAdminSetup(account, remote));
    await verifySetupAccount(account, nssAccount);
  });
}

async function setupUnits(account: Account, remote: boolean, beforeUnits?: () => Promise<void>) {
  if (process.getuid?.() !== 0) denied('hostop-root-required');
  const spec = renderRootSetup(account);
  const files = [[unitPath(units[1]), spec.station, 0o644], [unitPath(units[0]), spec.hub, 0o644]] as const;
  requireRootControlled('/etc/systemd/system');
  if (account.uid !== 0) requireRootControlled('/etc/sudoers.d');
  const existingUnits = files.map(([path, content, mode]) => installed(path, content, mode));
  if (account.uid !== 0) {
    const existingGrant = installed(sudoersPath, spec.sudoers, 0o440);
    const present = node(adminHelper);
    if (present && present.nlink !== 1) denied('hostop-admin-helper-invalid');
    // An identical unit file alone does not prove which UID installed it.
    const bound = await ensureAdminHelper(account, spec, remote, existingGrant || existingUnits.some(Boolean), {
      matches: text => installed(adminHelper, text, 0o700),
      create: text => atomic(adminHelper, text, 0o700),
    });
    if (!bound) denied('hostop-admin-installation-unbound');
    sync(adminDir);
  }
  const put = async (path: string, text: string, mode: number, validate?: (file: string) => Promise<void>) => {
    if (installed(path, text, mode)) return;
    try { await atomic(path, text, mode, true, validate); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !installed(path, text, mode)) throw error; }
  };
  const writeUnits = async () => {
    if (beforeUnits) await beforeUnits();
    for (const [path, content, mode] of files) await put(path, content, mode);
  };
  if (account.uid !== 0 && !installed(sudoersPath, spec.sudoers, 0o440)) {
    await put(sudoersPath, spec.sudoers, 0o440, async file => {
      if ((await command(visudo, ['-cf', file], '/')).code) denied('hostop-visudo-failed');
      await writeUnits();
    });
  } else await writeUnits();
  if ((await command(systemctl, ['daemon-reload'], '/')).code || (await command(systemctl, ['enable', ...units], '/')).code) denied('hostop-systemctl-setup-failed');
  if (remote && account.uid !== 0 && (await command(tailscale, ['set', `--operator=${account.name}`], '/')).code) denied('hostop-tailscale-operator-failed');
}

interface Probe { status: number; length: number; body: unknown }
function localProbe(port: number, path: string, method = 'GET'): Promise<Probe | null> {
  return new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port, path, method, signal: AbortSignal.timeout(2_000) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; if (body.length > 65_536) req.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, length: Number(res.headers['content-length']), body: parse(body) }));
      res.on('close', () => resolve(null));
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/** Service control where no systemd units exist: the Mac app runs both services and follows the hold file. */
export type AppServices = { lang: string } &
  { [K in 'start' | 'stop' | 'isActive' | 'restartIdentity']: (port: number) => ReturnType<HostPlatform[K]> };

export function linuxPlatform(account: Account, options: { kind: string; id: string; port?: number; remote: boolean }, cmd: Command = command,
  app?: AppServices): HostPlatform {
  const { install, state, entry } = accountPaths(account);
  const host = join(state, 'host'), selected = join(install, 'current');
  const aihub = join(state, 'aihub'), data = join(aihub, 'data'), initKey = join(aihub, 'hostop-init.key');
  const configPath = join(host, 'host.json'), previous = join(host, 'previous.json');
  const { id } = options;
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) denied('hostop-id-invalid');
  const requireInstalledUnits = () => {
    const spec = renderRootSetup(account);
    if (!installed(unitPath(units[0]), spec.hub, 0o644) || !installed(unitPath(units[1]), spec.station, 0o644)) denied('hostop-root-setup-required');
  };
  const call = (file: string, args: string[], timeout?: number) => cmd(file, args, account.home, timeout);
  const release = (v: string) => versionName(v) ? join(install, 'releases', v) : denied('hostop-version-invalid');
  const pf = (v: string, args: string[], timeout?: number) => call(join(release(v), 'bin/pf'), args, timeout);
  const hub = (v: string, action: string, args: string[]) => pf(v, ['aihub', action, '--data-dir', data, ...args], 15 * 60_000);
  const check = (r: Result, error: string) => {
    if (r.code && /CORE-508|\bLOCK_HELD\b/.test(r.stderr)) denied('aihub-lock-held');
    if (r.code) denied(error);
  };
  const snapshotPath = (name: string) => snapshotName(name) ? join(aihub, 'snapshots', name) : denied('hostop-snapshot-invalid');
  const asidePath = (purpose: RestorePurpose) => join(aihub, 'quarantine', `${id}-${purpose}`);
  const hostConfig = () => {
    const old = node(configPath) ? obj(json(configPath)) : {};
    const port = old.port ?? options.port ?? 30141;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65534 || port === 8420 || port + 1 === 8420 ||
        (options.port !== undefined && options.port !== port)) return denied('hostop-port-invalid');
    return { ...old, port };
  };
  const scope = async () => {
    const result = await call(systemctl, ['show', '--property=Id,LoadState,ActiveState,NRestarts,InvocationID', ...units]);
    if (result.code) denied('hostop-systemctl-show-failed');
    return result.stdout.trim().split(/\n\n+/).map(block => Object.fromEntries(block.split('\n').map(line => {
      const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)];
    })));
  };
  const both = async (action: 'start' | 'stop') => {
    for (const unit of action === 'start' ? units : [...units].reverse()) {
      const args = [action, unit];
      const r = account.uid === 0 ? await call(systemctl, args, 120_000) : await call(sudo, ['-n', '--', systemctl, ...args], 120_000);
      if (r.code) denied(`hostop-systemctl-${action}-failed`);
    }
  };
  const current = () => {
    try {
      const target = readlinkSync(selected), v = target.slice('releases/'.length);
      if (target !== `releases/${v}` || !versionName(v)) denied('hostop-current-invalid');
      return v;
    } catch (error) { if (missing(error)) return ''; throw error; }
  };
  const restore = async (version: string, name: string, purpose: RestorePurpose) => {
    mkdirSync(join(aihub, 'quarantine'), { recursive: true, mode: 0o700 });
    const aside = asidePath(purpose);
    const args = ['--from', snapshotPath(name), '--aside', aside];
    check(await hub(version, 'restore', args), 'aihub-restore-failed');
    // Go can finish a pending rename before consulting --aside; that alone may be the manual restore.
    if (!node(aside)) check(await hub(version, 'restore', args), 'aihub-restore-failed');
    if (!node(aside) || !regular(join(data, 'aihub.db'))) denied('aihub-restore-incomplete');
  };
  const remoteOrigins = async () => {
    const status = await call(tailscale, ['status', '--json']);
    const info = obj(parse(status.stdout)), name = obj(info.Self).DNSName;
    if (status.code || info.BackendState !== 'Running' || typeof name !== 'string' || !/^(?:[a-z0-9-]+\.){2,}ts\.net\.?$/.test(name)) return denied('hostop-tailscale-not-ready');
    const dns = name.replace(/\.$/, '');
    if (!Array.isArray(info.CertDomains) || !info.CertDomains.includes(dns)) return denied('hostop-tailscale-https-unavailable');
    return { origin: `https://${dns}`, preview: `https://${dns}:8443`, dns };
  };
  async function serve(apply: boolean) {
    const { dns } = await remoteOrigins();
    const status = await call(tailscale, ['serve', 'status', '--json']);
    const config = parse(status.stdout);
    if (status.code || !config || typeof config !== 'object' || Array.isArray(config)) denied('hostop-tailscale-serve-status-failed');
    const { TCP, Web, AllowFunnel } = obj(config), { port } = hostConfig();
    const pending: [number, string][] = [];
    for (const [external, local] of [[443, port], [8443, port + 1]]) {
      const target = `http://127.0.0.1:${local}`, hostPort = `${dns}:${external}`;
      const existing = Object.entries(obj(Web)).filter(([key]) => key.endsWith(`:${external}`));
      const portConfig = obj(TCP)[String(external)];
      if (existing.length === 0 && portConfig === undefined) { pending.push([external, target]); continue; }
      const handlers = obj(obj(existing[0]?.[1]).Handlers);
      if (existing.length !== 1 || existing[0][0] !== hostPort || obj(portConfig).HTTPS !== true ||
          Object.keys(handlers).length !== 1 || obj(handlers['/']).Proxy !== target || obj(AllowFunnel)[hostPort]) denied('hostop-tailscale-port-conflict');
    }
    if (apply) for (const [external, target] of pending) {
      if ((await call(tailscale, ['serve', '--bg', `--https=${external}`, target])).code) denied('hostop-tailscale-serve-failed');
    }
  }
  return {
    now: () => performance.now(), sleep, current,
    async preflight(from, to, rollbackSnapshot) {
      if (current() !== from || (options.kind !== 'install' && (!from || from === to))) denied('hostop-current-mismatch');
      if (!app && (options.kind !== 'install' || account.uid !== 0)) requireInstalledUnits();
      for (const v of new Set([to, ...(from ? [from] : [])])) {
        const dir = release(v);
        if (realpathSync(dir) !== dir || obj(json(join(dir, '.release.json'))).version !== v || !regular(join(dir, 'bin/pf')) ||
          !regular(join(dir, 'runtime/bin/node')) || !regular(join(dir, 'station/station.mjs'))) denied('hostop-release-invalid');
        if (account.uid === 0) {
          for (const file of ['bin/pf', 'runtime/bin/node', 'station/station.mjs']) requireRootControlled(join(dir, file));
        }
      }
      hostConfig();
      if (options.kind === 'rollback') {
        const old = obj(json(previous));
        if (old.version !== to || old.current !== from || old.snapshot !== rollbackSnapshot) denied('hostop-previous-mismatch');
      }
      if (options.kind === 'install' && options.remote) await serve(false);
    },
    async installFiles() {
      if (!app && account.uid === 0) await rootSetup(account, options.remote);
      else if (!app) requireInstalledUnits();
      const config = hostConfig();
      const old = obj(config);
      const tails = options.remote ? await remoteOrigins() : undefined;
      const origin = tails?.origin ?? (typeof old.origin === 'string' ? old.origin : `http://127.0.0.1:${config.port}`);
      const preview = tails?.preview ?? (typeof old.preview === 'string' ? old.preview : `http://127.0.0.1:${config.port + 1}`);
      if (![origin, preview].every(s => /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(s))) denied('hostop-origin-invalid');
      await atomic(configPath, `${JSON.stringify({ ...config, origin, preview })}\n`);
      const key = join(host, 'host-key');
      const existing = node(key);
      if (!existing) await atomic(key, `${randomBytes(32).toString('base64url')}\n`, 0o600, true);
      else if (!existing.isFile() || existing.uid !== account.uid || (existing.mode & 0o777) !== 0o600) denied('hostop-host-key-invalid');
      // Ordinary uninstall preflight rejects entry directories writable by group or others.
      mkdirSync(dirname(entry), { recursive: true, mode: account.uid === 0 ? undefined : 0o755 });
      const wrapper = pfWrapper(install);
      if (!node(entry)) await atomic(entry, wrapper, 0o755, true);
      else if (!regular(entry) || readFileSync(entry, 'utf8') !== wrapper) denied('hostop-pf-entry-conflict');
      const env = `PF_STATION_STATE=${state}\nPF_STATION_PORT=${config.port}\nPF_STATION_ORIGIN=${origin}\nPF_STATION_PREVIEW_ORIGIN=${preview}\n` +
        `PATH=${selected}/bin:${account.home}/.local/bin:${systemPath}\nLANG=${app?.lang ?? 'C.UTF-8'}\n${account.uid === 0 ? 'IS_SANDBOX=1\n' : ''}`;
      await atomic(join(host, 'station.env'), env);
    },
    async hold(enabled) {
      const path = join(host, 'hold');
      if (enabled && !regular(path)) await atomic(path, '', 0o600, true);
      if (!enabled && node(path)) { rmSync(path); sync(host); }
    },
    stop: app ? () => app.stop(hostConfig().port) : () => both('stop'),
    start: app ? () => app.start(hostConfig().port) : () => both('start'),
    async select(v) { release(v); await publishFile(selected, path => symlinkSync(`releases/${v}`, path)); },
    isActive: app ? () => app.isActive(hostConfig().port) : (async () => (await scope()).some(x => x.Id === units[1] && x.ActiveState === 'active')),
    async pause() {
      const r = await pf(current(), ['--json', 'pause', '--host']);
      const reply = obj(parse(r.stdout));
      if (r.code || reply.paused !== true || typeof reply.idle !== 'boolean') return denied('hostop-pause-failed');
      return reply.idle;
    },
    async resume() {
      const r = await pf(current(), ['--json', 'resume', '--host']);
      if (r.code || obj(parse(r.stdout)).paused !== false) denied('hostop-resume-failed');
    },
    hasData: () => regular(join(data, 'aihub.db')),
    hasInitKey: () => regular(initKey),
    async init(v) {
      mkdirSync(aihub, { recursive: true, mode: 0o700 });
      check(await hub(v, 'init', ['--key-out', initKey]), 'aihub-init-failed');
    },
    async snapshotReady(name) {
      const dir = snapshotPath(name), dbPath = join(dir, 'aihub.db');
      if (!node(dir)?.isDirectory() || !regular(join(dir, 'manifest.json'))) return false;
      const manifest = obj(json(join(dir, 'manifest.json'))), db = node(dbPath), record = obj(manifest.db);
      if (manifest.format !== 1 || manifest.source !== data || !db?.isFile() || record.size !== db.size ||
          typeof record.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.sha256)) return false;
      const sha = createHash('sha256');
      for await (const chunk of createReadStream(dbPath)) sha.update(chunk);
      return sha.digest('hex') === record.sha256;
    },
    async snapshot(v, name) {
      const bytes = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
        const path = join(dir, e.name);
        if (e.isFile()) return n + (node(path)?.size ?? 0);
        return n + (e.isDirectory() ? bytes(path) : 0);
      }, 0);
      const fs = statfsSync(aihub);
      if (fs.bavail * fs.bsize < Math.ceil(2.2 * bytes(data)) + 64 * 1024 ** 2) denied('aihub-snapshot-space');
      mkdirSync(dirname(snapshotPath(name)), { recursive: true, mode: 0o700 });
      check(await hub(v, 'snapshot', ['--out', snapshotPath(name)]), 'aihub-snapshot-failed');
    },
    async schema(v) {
      const r = await hub(v, 'migrate', ['--check']);
      if (r.stderr === '') {
        if (r.code === 0 && r.stdout === 'aihub migrate: up to date\n') return 'current';
        if (r.code === 3) {
          // Match the built-in schema floor and spelling used by the AIHub migration command.
          const lines = r.stdout.split('\n');
          if (lines.pop() === '' && lines.length > 0 &&
            lines.every(line => /^pending v0\.(?:[3-9]|[1-9][0-9]+)\.(?:0|[1-9][0-9]*)(?![\s\S])/.test(line))) return 'pending';
        }
      }
      if (r.code === 1 && r.stdout === '') {
        if (/^pf aihub migrate: aihub-schema-newer: the store carries schema version\(s\) \[[^\r\n]+\] this binary does not embed — nothing changed\n(?![\s\S])/.test(r.stderr)) return 'newer';
        if (r.stderr === `pf aihub migrate: CORE-508: another aihub process holds ${data}/service.lock\n`) denied('aihub-lock-held');
      }
      return denied('aihub-schema-check-failed');
    },
    async migrate(v) { check(await hub(v, 'migrate', []), 'aihub-migrate-failed'); },
    restore,
    async finishInterruptedRestore(v, name) {
      if (!node(data) && node(`${data}.restore`) && node(asidePath('manual')) && !node(asidePath('automatic'))) await restore(v, name, 'manual');
    },
    async publish() { if (options.remote) await serve(true); },
    async pageReady() { const r = await localProbe(hostConfig().port, '/app/', 'HEAD'); return r?.status === 200 && r.length > 0; },
    async authReady() {
      const r = await localProbe(hostConfig().port, '/api/web-auth');
      const body = obj(r?.body);
      return r?.status === 200 && body.enabled === true && body.authenticated === false;
    },
    async socketReady(v) {
      const version = await pf(v, ['--json', 'version'], 2_000);
      const status = await pf(v, ['--json', 'ops', 'status'], 2_000);
      const expected = obj(parse(version.stdout)).version, s = obj(parse(status.stdout));
      return version.code === 0 && status.code === 0 && typeof expected === 'string' && expected !== '' && s.version === expected &&
        s.shutting_down === false && Array.isArray(s.jobs) && Array.isArray(s.cells);
    },
    async hubReady() { const r = await localProbe(8420, '/api/v1/me'); return r?.status === 401 && obj(r.body).code === 'AUTH-401'; },
    restartIdentity: app ? () => app.restartIdentity(hostConfig().port) : (async () => {
      const rows = await scope();
      const ids = units.map(unit => rows.find(x => x.Id === unit));
      if (!ids.every(x => x?.ActiveState === 'active' && /^\d+$/.test(x.NRestarts ?? '') && /^[a-f0-9]{32}$/.test(x.InvocationID ?? '') && !/^0+$/.test(x.InvocationID))) return null;
      return ids.map(x => `${x?.InvocationID}:${x?.NRestarts}`).join('/');
    }),
    async recordPrevious(from, to, snapshot) { await atomic(previous, `${JSON.stringify({ version: from, current: to, snapshot })}\n`); },
  };
}
