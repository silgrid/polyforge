import { execFile } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, closeSync, createReadStream, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { dirname, join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureHostCert, hostTlsPaths, type HostCertRun } from '@polyforge/host';
import { OpError, type HostPlatform, type RestorePurpose } from './operations.ts';
import { adminDir, adminHelper, adminUninstallScript } from './admin-uninstall.ts';
import type { AihubPlatform } from './aihub.ts';
import type { ReaddressPlatform } from './readdress.ts';
import { configFile } from '@polyforge/settings';
import { releaseVersion } from '@polyforge/contract';

const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const systemctl = '/usr/bin/systemctl';
export const sudo = '/usr/bin/sudo';
// The start order is the hub, then the station; stop runs it backwards.
export const aihubUnit = 'polyforge-aihub.service';
export const stationUnit = 'polyforge-station.service';
export const units = [aihubUnit, stationUnit] as const;
export const versionName = (s: string) => s.length <= 64 && releaseVersion.test(s);
// An external address: a lowercase DNS name or an IPv4 literal, an optional port, never IPv6.
export const addressShape = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::\d{1,5})?$/i;

/** The origins an address names: a port carries both listeners; a bare name keeps the tailnet Serve convention. */
export function originOf(address: string): { origin: string; preview: string } {
  const colon = address.lastIndexOf(':');
  const host = colon < 0 ? address : address.slice(0, colon);
  const port = colon < 0 ? undefined : Number(address.slice(colon + 1));
  return {
    origin: port === undefined ? `https://${host}` : `https://${host}:${port}`,
    preview: port === undefined ? `https://${host}:8443` : `https://${host}:${port + 1}`,
  };
}

/** A remote install's address rule: the address an install names is the host's origin from now on, a changed one
 * included; only a host that already has one may omit it. The Mac app's own host keeps its loopback origin, so it
 * is exempt. */
export function installAddressIssue(kind: string, app: boolean, old: Record<string, unknown>, address: string | undefined):
  'hostop-address-required' | 'hostop-address-invalid' | undefined {
  if (kind !== 'install' || app) return;
  const oldOrigin = typeof old.origin === 'string' ? old.origin : undefined;
  if (address === undefined) return oldOrigin ? undefined : 'hostop-address-required';
  if (!addressShape.test(address)) return 'hostop-address-invalid';
}

const isIPv4 = (host: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);

/** True when the pair on disk already names the address's host: an install that repeats its host keeps the pair,
 * one that changed the address re-signs. A pair that does not parse names nothing. */
function certCoversAddress(certPath: string, keyPath: string, address: string): boolean {
  if (!regular(certPath) || !regular(keyPath)) return false;
  try {
    const cert = new X509Certificate(readFileSync(certPath, 'utf8'));
    const host = address.replace(/:\d{1,5}$/, '');
    const san = (cert.subjectAltName ?? '').split(',').map(entry => entry.trim());
    return cert.subject === `CN=${host}` || san.includes(isIPv4(host) ? `IP Address:${host}` : `DNS:${host}`);
  } catch { return false; }
}

/** An install's address is the origin from now on, and the certificate pair follows it: kept when it already names
 * the address's host, re-signed whole when it was cut for another one. Throws when openssl is missing or fails. */
export async function installHostCert(state: string, address: string, run: HostCertRun): Promise<void> {
  const { cert, key } = hostTlsPaths(state);
  if (!certCoversAddress(cert, key, address)) {
    rmSync(cert, { force: true });
    rmSync(key, { force: true });
  }
  await ensureHostCert(state, { address, run });
}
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
export const command: Command = (file, args, home, timeout = 20_000) => new Promise(resolve => {
  const child = execFile(file, args, {
    env: { HOME: home, PATH: systemPath, LANG: 'C.UTF-8' }, cwd: '/', timeout, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
  }, (error, stdout, stderr) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ code: !error ? 0 : typeof code === 'number' ? code : -1, stdout, stderr });
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end();
});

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
    `Environment=PF_AIHUB_BUILTIN=1\nEnvironmentFile=${state}/host/aihub.env\n` +
    `ExecStart=${install}/current/bin/pf aihub --data-dir ${state}/aihub/data --listen \${PF_AIHUB_LISTEN}\nTimeoutStopSec=20\nUMask=0077${end}`;
  const station = `[Unit]\nDescription=Polyforge station\nAfter=network-online.target ${aihubUnit}\nWants=network-online.target ${aihubUnit}\n${common}` +
    `EnvironmentFile=${state}/host/station.env\nExecStart=${install}/current/runtime/bin/node ${install}/current/station/station.mjs\n` +
    `KillMode=mixed\nTimeoutStopSec=95\nUMask=0022\nLimitNOFILE=65536${end}`;
  const grants = ['start', 'stop', 'restart', 'is-active'].flatMap(action => units.map(unit => `${systemctl} ${action} ${unit}`));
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

const visudo = '/usr/sbin/visudo';
const unitPath = (unit: string) => join('/etc/systemd/system', unit);
export const sudoersPath = '/etc/sudoers.d/polyforge';
// The wrapper pins the host's own engine data and config directories (the state dir's engine and config), so `pf` in a
// terminal on the host reaches the host's engine, never the account's own pf under ~/.local/share/polyforge.
export const pfWrapper = (install: string, state: string) =>
  `#!/bin/sh\nPOLYFORGE_DATA_DIR='${state}/engine'\nPOLYFORGE_CONFIG_DIR='${state}/config'\nexport POLYFORGE_DATA_DIR POLYFORGE_CONFIG_DIR\nexec ${install}/current/bin/pf "$@"\n`;
export function installed(path: string, content: string, mode: number): boolean {
  const st = node(path);
  return !!st?.isFile() && (st.mode & 0o7777) === mode && readFileSync(path, 'utf8') === content;
}
async function put(path: string, content: string, mode: number, validate?: (file: string) => Promise<void>) {
  if (!installed(path, content, mode)) await atomic(path, content, mode, false, validate);
}

/** Root only. Rerunning it rewrites only what differs. */
export async function rootSetup(account: Account) {
  if (process.getuid?.() !== 0) denied('hostop-root-required');
  const spec = renderRootSetup(account);
  if (account.uid !== 0) {
    await put(sudoersPath, spec.sudoers, 0o440, async file => {
      if ((await command(visudo, ['-cf', file], '/')).code) denied('hostop-visudo-failed');
    });
  }
  await put(unitPath(stationUnit), spec.station, 0o644);
  await put(unitPath(aihubUnit), spec.hub, 0o644);
  mkdirSync(adminDir, { recursive: true, mode: 0o700 });
  await put(adminHelper, adminUninstallScript, 0o700);
  if ((await command(systemctl, ['daemon-reload'], '/')).code || (await command(systemctl, ['enable', ...units], '/')).code) denied('hostop-systemctl-setup-failed');
}

interface Probe { status: number; length: number; body: unknown }
function localProbe(port: number, path: string, method = 'GET', secure = false): Promise<Probe | null> {
  return new Promise(resolve => {
    // A loopback readiness probe: the station's own certificate is self-signed, so only the answer's shape is read.
    const req = (secure ? httpsRequest : request)({ host: '127.0.0.1', port, path, method,
      ...(secure && { rejectUnauthorized: false }), signal: AbortSignal.timeout(2_000) }, res => {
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

export function linuxPlatform(account: Account, options: { kind: string; id: string; port?: number; aihubPort?: number; address?: string }, cmd: Command = command,
  app?: AppServices): HostPlatform & AihubPlatform & ReaddressPlatform {
  const { install, state, entry } = accountPaths(account);
  const host = join(state, 'host'), selected = join(install, 'current');
  const aihub = join(state, 'aihub'), data = join(aihub, 'data'), initKey = join(aihub, 'hostop-init.key');
  const configPath = join(host, 'host.json'), previous = join(host, 'previous.json');
  const { id } = options;
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) denied('hostop-id-invalid');
  const tls = hostTlsPaths(state);
  // The station serves https once its certificate pair exists; the probes follow it, not the mode the files suggest.
  const stationSecure = () => regular(tls.cert) && regular(tls.key);
  const requireInstalledUnits = () => {
    const spec = renderRootSetup(account);
    if (!installed(unitPath(aihubUnit), spec.hub, 0o644) || !installed(unitPath(stationUnit), spec.station, 0o644)) denied('hostop-root-setup-required');
  };
  const call = (file: string, args: string[], timeout?: number) => cmd(file, args, account.home, timeout);
  const release = (v: string) => versionName(v) ? join(install, 'releases', v) : denied('hostop-version-invalid');
  // The host's own pf calls reach the host's own engine: the flags name the state directory's config and socket,
  // where the station serves — the account's home has nothing of the host's, and the calls run without its env.
  // `pf aihub …` is handed to the AIHub binary by execve before any CLI dispatch, so no CLI flag may precede it.
  const pfFlags = ['--config', join(state, 'config', 'config.toml'), '--socket', join(state, 'engine', 'daemon.sock')];
  const pf = (v: string, args: string[], timeout?: number) => call(join(release(v), 'bin/pf'),
    args[0] === 'aihub' ? args : [...pfFlags, ...args], timeout);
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
    const aihubPort = old.aihubPort ?? options.aihubPort ?? 8420;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65534 ||
        (options.port !== undefined && options.port !== port)) return denied('hostop-port-invalid');
    // The preview listener is always port + 1, so the AIHub port must differ from both.
    if (typeof aihubPort !== 'number' || !Number.isInteger(aihubPort) || aihubPort < 1024 || aihubPort > 65534 ||
        aihubPort === port || aihubPort === port + 1 ||
        (options.aihubPort !== undefined && options.aihubPort !== aihubPort)) return denied('hostop-aihub-port-invalid');
    const issue = installAddressIssue(options.kind, !!app, old, options.address);
    if (issue) return denied(issue);
    return { ...old, port, aihubPort };
  };
  const builtinServer = () => `http://127.0.0.1:${hostConfig().aihubPort}`;
  const scope = async () => {
    const result = await call(systemctl, ['show', '--property=Id,LoadState,ActiveState,NRestarts,InvocationID', ...units]);
    if (result.code) denied('hostop-systemctl-show-failed');
    return result.stdout.trim().split(/\n\n+/).map(block => Object.fromEntries(block.split('\n').map(line => {
      const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)];
    })));
  };
  const control = async (action: 'start' | 'stop' | 'restart', list: readonly string[]) => {
    for (const unit of list) {
      const args = [action, unit];
      const r = account.uid === 0 ? await call(systemctl, args, 120_000) : await call(sudo, ['-n', '--', systemctl, ...args], 120_000);
      if (r.code) denied(`hostop-systemctl-${action}-failed`);
    }
  };
  const both = (action: 'start' | 'stop') => control(action, action === 'start' ? units : [...units].reverse());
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
  const quarantine = join(aihub, 'quarantine');
  const settings = configFile(join(state, 'config', 'config.toml'));
  const section = { hub: 'default' };
  const identity = () => {
    try { return settings.read(section); } catch { return denied('hostop-identity-failed'); }
  };
  const init = async (v: string, current = identity(), keep?: string) => {
    mkdirSync(aihub, { recursive: true, mode: 0o700 });
    mkdirSync(join(state, 'config'), { recursive: true, mode: 0o700 });
    const r = await hub(v, 'init', ['--key-out', initKey, ...keep ? ['--user-id', keep] : []]);
    if (r.stderr.includes('aihub-identity-mismatch')) denied('aihub-identity-mismatch');
    check(r, 'aihub-init-failed');
    const user = /\busr_[A-Za-z0-9]{1,64}\b/.exec(r.stdout)?.[0];
    const key = regular(initKey) ? readFileSync(initKey, 'utf8').trim() : '';
    if (!user || !key || (keep && user !== keep)) return denied('aihub-init-failed');
    try {
      await settings.update(section, { server: builtinServer(), api_key: key, user_id: user }, current);
    } catch { denied('hostop-identity-failed'); }
    rmSync(initKey, { force: true });
  };
  const writeEnv = async (origin: string, preview: string) => {
    const config = hostConfig();
    await atomic(join(host, 'station.env'), `PF_STATION_STATE=${state}\nPF_STATION_PORT=${config.port}\nPF_STATION_AIHUB_PORT=${config.aihubPort}\nPF_STATION_ORIGIN=${origin}\nPF_STATION_PREVIEW_ORIGIN=${preview}\n` +
      `POLYFORGE_DATA_DIR=${join(state, 'engine')}\nPOLYFORGE_CONFIG_DIR=${join(state, 'config')}\n` +
      `PATH=${selected}/bin:${account.home}/.local/bin:${systemPath}\nLANG=${app?.lang ?? 'C.UTF-8'}\n${account.uid === 0 ? 'IS_SANDBOX=1\n' : ''}`);
  };
  // The certificate pair rides the platform's own command runner, so a test's stand-in counts as the system's openssl.
  const certRun: HostCertRun = (file, args, timeout) => call(file, [...args], timeout);
  const ensureCert = async (address: string) => {
    try { await ensureHostCert(state, { address, run: certRun }); } catch { denied('hostop-cert-failed'); }
  };
  const self: HostPlatform & AihubPlatform = {
    now: () => performance.now(), sleep, current,
    async preflight(from, to, rollbackSnapshot) {
      if (current() !== from || (options.kind !== 'install' && (!from || from === to))) denied('hostop-current-mismatch');
      if (!app && (options.kind !== 'install' || account.uid !== 0)) requireInstalledUnits();
      // The certificate the host-files step may sign needs the system's openssl; a missing one fails before anything changes.
      if (options.kind === 'install' && options.address !== undefined && !app &&
        (await call('openssl', ['version'])).code) denied('hostop-openssl-missing');
      {
        const dir = release(to);
        // Both packages carry the tailscale trio, but the Mac's node answers to the app that supervises it, so
        // only a remote Linux install inspects the release's copy.
        if (realpathSync(dir) !== dir || obj(json(join(dir, '.release.json'))).version !== to || !regular(join(dir, 'bin/pf')) ||
          !regular(join(dir, 'runtime/bin/node')) || !regular(join(dir, 'station/station.mjs')) ||
          (!app && (!regular(join(dir, 'tailscale/tailscale')) || !regular(join(dir, 'tailscale/tailscaled')) ||
            !regular(join(dir, 'tailscale/LICENSE'))))) denied('hostop-release-invalid');
      }
      hostConfig();
      if (options.kind === 'rollback') {
        const old = obj(json(previous));
        if (old.version !== to || old.current !== from || old.snapshot !== rollbackSnapshot) denied('hostop-previous-mismatch');
      }
    },
    async installFiles() {
      if (!app && account.uid === 0) await rootSetup(account);
      else if (!app) requireInstalledUnits();
      const config = hostConfig();
      const old = obj(config);
      // A remote install names the address its station answers on; the Mac host keeps the loopback address until its
      // login names a tailnet one.
      const external = !app && options.address !== undefined ? originOf(options.address) : undefined;
      const origin = external?.origin ?? (typeof old.origin === 'string' ? old.origin : `http://127.0.0.1:${config.port}`);
      const preview = external?.preview ?? (typeof old.preview === 'string' ? old.preview : `http://127.0.0.1:${config.port + 1}`);
      if (![origin, preview].every(s => /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(s))) denied('hostop-origin-invalid');
      await atomic(configPath, `${JSON.stringify({ ...config, origin, preview })}\n`);
      const key = join(host, 'host-key');
      const existing = node(key);
      if (!existing) await atomic(key, `${randomBytes(32).toString('base64url')}\n`, 0o600, true);
      else if (!existing.isFile() || existing.uid !== account.uid || (existing.mode & 0o777) !== 0o600) denied('hostop-host-key-invalid');
      mkdirSync(dirname(entry), { recursive: true });
      const wrapper = pfWrapper(install, state);
      if (!node(entry)) await atomic(entry, wrapper, 0o755, true);
      else if (!regular(entry) || readFileSync(entry, 'utf8') !== wrapper) denied('hostop-pf-entry-conflict');
      await writeEnv(origin, preview);
      await atomic(join(host, 'aihub.env'), `PF_AIHUB_LISTEN=127.0.0.1:${config.aihubPort}\n`);
      if (options.address !== undefined && !app) {
        try { await installHostCert(state, options.address, certRun); } catch { denied('hostop-cert-failed'); }
      }
    },
    async hold(enabled) {
      const path = join(host, 'hold');
      if (enabled && !regular(path)) await atomic(path, '', 0o600, true);
      if (!enabled && node(path)) { rmSync(path); sync(host); }
    },
    stop: app ? () => app.stop(hostConfig().port) : () => both('stop'),
    // A failed install's teardown, after stop: the host must not come back at boot either; a rerun's install-files
    // step enables the units again.
    async disableUnits() {
      if (app) return;
      const args = ['disable', ...units];
      const r = account.uid === 0 ? await call(systemctl, args, 120_000)
        : await call(sudo, ['-n', '--', systemctl, ...args], 120_000);
      if (r.code) denied('hostop-systemctl-disable-failed');
    },
    start: app ? () => app.start(hostConfig().port) : () => both('start'),
    async select(v) { release(v); await publishFile(selected, path => symlinkSync(`releases/${v}`, path)); },
    isActive: app ? () => app.isActive(hostConfig().port) : (async () => (await scope()).some(x => x.Id === stationUnit && x.ActiveState === 'active')),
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
    init: v => init(v),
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
      if (r.code === 0) return 'current';
      if (r.code === 3) return 'pending';
      if (/CORE-508|\bLOCK_HELD\b/.test(r.stderr)) denied('aihub-lock-held');
      if (r.code === 1 && r.stderr.includes('aihub-schema-newer')) return 'newer';
      return denied('aihub-schema-check-failed');
    },
    async migrate(v) { check(await hub(v, 'migrate', []), 'aihub-migrate-failed'); },
    restore,
    async finishInterruptedRestore(v, name) {
      if (!node(data) && node(`${data}.restore`) && node(asidePath('manual')) && !node(asidePath('automatic'))) await restore(v, name, 'manual');
    },
    async pageReady() { const r = await localProbe(hostConfig().port, '/app/', 'HEAD', stationSecure()); return r?.status === 200 && r.length > 0; },
    async authReady() {
      const r = await localProbe(hostConfig().port, '/api/web-auth', 'GET', stationSecure());
      const body = obj(r?.body);
      return r?.status === 200 && body.enabled === true && body.authenticated === false;
    },
    async socketReady(v) {
      const version = await pf(v, ['--json', 'version'], 2_000);
      const status = await pf(v, ['--json', 'watch', '--host'], 2_000);
      const expected = obj(parse(version.stdout)).version, s = obj(parse(status.stdout));
      return version.code === 0 && status.code === 0 && typeof expected === 'string' && expected !== '' && s.version === expected &&
        s.shutting_down === false && Array.isArray(s.jobs) && Array.isArray(s.cells);
    },
    async hubReady() { const r = await localProbe(hostConfig().aihubPort, '/api/v1/me'); return r?.status === 401 && obj(r.body).code === 'AUTH-401'; },
    // Readdress: rewrite the external address (optionally a fresh certificate pair) and restart the station on it.
    async readdressApply(given: string, rotateCert: boolean) {
      if (!addressShape.test(given)) denied('hostop-address-invalid');
      const config = hostConfig();
      // The Mac host answers on its tailnet name through Serve, without a port; a remote host's station serves
      // exactly the configured port, so a bare address takes it and a different one is not this host's.
      let address = given;
      if (!app) {
        const colon = given.lastIndexOf(':');
        if (colon < 0) address = `${given}:${config.port}`;
        else if (Number(given.slice(colon + 1)) !== config.port) denied('hostop-address-invalid');
      }
      const { origin, preview } = originOf(address);
      await atomic(configPath, `${JSON.stringify({ ...config, origin, preview })}\n`);
      await writeEnv(origin, preview);
      if (rotateCert) {
        // A half pair reads as missing, so the next run signs a whole new one for the new address.
        rmSync(tls.cert, { force: true });
        rmSync(tls.key, { force: true });
        await ensureCert(address);
      }
    },
    async readdressRestart() {
      if (app) {
        // The Mac app's supervisor restarts the station once the hold file is gone; app.stop waits for the listeners.
        await self.hold(true);
        await app.stop(hostConfig().port);
        await self.hold(false);
      } else await control('restart', [stationUnit]);
    },
    restartIdentity: app ? () => app.restartIdentity(hostConfig().port) : (async () => {
      const rows = await scope();
      const ids = [aihubUnit, stationUnit].map(unit => rows.find(x => x.Id === unit));
      if (!ids.every(x => x?.ActiveState === 'active' && /^\d+$/.test(x.NRestarts ?? '') && /^[a-f0-9]{32}$/.test(x.InvocationID ?? '') && !/^0+$/.test(x.InvocationID))) return null;
      return ids.map(x => `${x?.InvocationID}:${x?.NRestarts}`).join('/');
    }),
    // A readiness timeout's cause: the station's journal line that refused to start the engine (the socket, the data-dir
    // lock or the data-dir layout are all held under the account's own home, and journald names the holder).
    async stationIssue() {
      if (app) return undefined;
      const r = await call('journalctl', ['--no-pager', '-n', '200', '-u', stationUnit], 10_000);
      const last = r.stdout.split('\n').filter(l => l.includes('pf daemon: ')).at(-1);
      if (last === undefined) return undefined;
      const text = last.slice(last.indexOf('pf daemon: ')).trim();
      return text.length <= 400 ? text : `${text.slice(0, 397)}...`;
    },
    // The Mac app stops both services while the hold file exists; it starts them again once it is gone.
    stopHub: app ? () => app.stop(hostConfig().port) : () => control('stop', [aihubUnit]),
    startHub: app ? async () => {
      for (let i = 0; !await app.isActive(hostConfig().port); i++) {
        if (i >= 120) denied('hostop-app-start-timeout');
        await sleep(1_000);
      }
    } : () => control('start', [aihubUnit]),
    async restoreSnapshot(v, name) {
      if (node(asidePath('manual')) && regular(join(data, 'aihub.db'))) return;
      await restore(v, name, 'manual');
    },
    async deleteStore(v) {
      const current = identity();
      const keep = current.value?.user_id;
      if (keep && !/^usr_[A-Za-z0-9]{1,64}$/.test(keep)) denied('hostop-identity-failed');
      const entry = join(quarantine, `${id}-deleted`), partial = `${entry}.partial`;
      if (!node(entry)) {
        mkdirSync(partial, { recursive: true, mode: 0o700 });
        for (const [name, path] of [['data', data], ['data.restore', `${data}.restore`], ['snapshots', join(aihub, 'snapshots')]]) {
          if (node(path)) renameSync(path, join(partial, name));
        }
        sync(partial);
        renameSync(partial, entry);
        sync(quarantine);
      }
      // A replay of init finds the same user and issues a fresh key.
      await init(v, current, keep);
      if (!regular(join(data, 'aihub.db'))) denied('aihub-init-incomplete');
    },
    async clearQuarantine() { rmSync(quarantine, { recursive: true, force: true }); },
    async recordPrevious(from, to, snapshot) { await atomic(previous, `${JSON.stringify({ version: from, current: to, snapshot })}\n`); },
    dropPrepared(version) {
      const path = join(host, 'prepared.json');
      if (regular(path) && obj(json(path)).version === version) { rmSync(path); sync(host); }
    },
  };
  return self;
}
