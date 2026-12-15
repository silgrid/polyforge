import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, createReadStream, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { dirname, join, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { OpError, type HostPlatform, type RestorePurpose } from './operations.ts';
import { adminDir, adminHelper, adminUninstallScript } from './admin-uninstall.ts';
import type { AihubPlatform } from './aihub.ts';
import { configFile } from '@polyforge/settings';
import { releaseVersion } from '@polyforge/contract';

const systemPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
export const systemctl = '/usr/bin/systemctl';
export const sudo = '/usr/bin/sudo';
// The start order is the embedded Tailscale node, then the hub, then the station; stop runs it backwards.
export const tailscaleUnit = 'polyforge-tailscale.service';
export const aihubUnit = 'polyforge-aihub.service';
export const stationUnit = 'polyforge-station.service';
export const units = [tailscaleUnit, aihubUnit, stationUnit] as const;
export const versionName = (s: string) => s.length <= 64 && releaseVersion.test(s);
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
  // The node is the remote way in, not one of the host's own services: it keeps running while the hold file exists.
  const tailscale = `[Unit]\nDescription=Polyforge embedded Tailscale node\nAfter=network-online.target\nWants=network-online.target\n` +
    `StartLimitIntervalSec=0\n[Service]\nUser=${account.name}\nWorkingDirectory=/\n` +
    `ExecStart=${install}/current/tailscale/tailscaled --tun=userspace-networking --statedir=${state}/tailscale --socket=${state}/tailscale/tailscaled.sock --port=0 --no-logs-no-support\nUMask=0077${end}`;
  const station = `[Unit]\nDescription=Polyforge station\nAfter=network-online.target ${aihubUnit} ${tailscaleUnit}\nWants=network-online.target ${aihubUnit}\n${common}` +
    `EnvironmentFile=${state}/host/station.env\nExecStart=${install}/current/runtime/bin/node ${install}/current/station/station.mjs\n` +
    `KillMode=mixed\nTimeoutStopSec=95\nUMask=0022\nLimitNOFILE=65536${end}`;
  const grants = ['start', 'stop', 'restart', 'is-active'].flatMap(action => units.map(unit => `${systemctl} ${action} ${unit}`));
  return { hub, station, tailscale, sudoers: `${account.name} ALL=(root) NOPASSWD: ${grants.join(', ')}\n` };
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
export const pfWrapper = (install: string) => `#!/bin/sh\nexec ${install}/current/bin/pf "$@"\n`;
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
  await put(unitPath(tailscaleUnit), spec.tailscale, 0o644);
  mkdirSync(adminDir, { recursive: true, mode: 0o700 });
  await put(adminHelper, adminUninstallScript, 0o700);
  if ((await command(systemctl, ['daemon-reload'], '/')).code || (await command(systemctl, ['enable', ...units], '/')).code) denied('hostop-systemctl-setup-failed');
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

export function linuxPlatform(account: Account, options: { kind: string; id: string; port?: number; aihubPort?: number; hostname?: string; authKey?: string; remote: boolean }, cmd: Command = command,
  app?: AppServices): HostPlatform & AihubPlatform {
  const { install, state, entry } = accountPaths(account);
  const host = join(state, 'host'), selected = join(install, 'current');
  const aihub = join(state, 'aihub'), data = join(aihub, 'data'), initKey = join(aihub, 'hostop-init.key');
  const configPath = join(host, 'host.json'), previous = join(host, 'previous.json');
  const tsState = join(state, 'tailscale'), tsSock = join(tsState, 'tailscaled.sock');
  const { id } = options;
  if (!/^[A-Za-z0-9_-]{1,96}$/.test(id)) denied('hostop-id-invalid');
  const requireInstalledUnits = () => {
    const spec = renderRootSetup(account);
    if (!installed(unitPath(aihubUnit), spec.hub, 0o644) || !installed(unitPath(stationUnit), spec.station, 0o644) ||
      !installed(unitPath(tailscaleUnit), spec.tailscale, 0o644)) denied('hostop-root-setup-required');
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
    const aihubPort = old.aihubPort ?? options.aihubPort ?? 8420;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65534 ||
        (options.port !== undefined && options.port !== port)) return denied('hostop-port-invalid');
    // The preview listener is always port + 1, so the AIHub port must differ from both.
    if (typeof aihubPort !== 'number' || !Number.isInteger(aihubPort) || aihubPort < 1024 || aihubPort > 65534 ||
        aihubPort === port || aihubPort === port + 1 ||
        (options.aihubPort !== undefined && options.aihubPort !== aihubPort)) return denied('hostop-aihub-port-invalid');
    return { ...old, port, aihubPort };
  };
  const builtinServer = () => `http://127.0.0.1:${hostConfig().aihubPort}`;
  // Every call goes to the host's own node; the socket isolates it from any system Tailscale.
  const ts = (args: string[], timeout?: number) => call(join(selected, 'tailscale/tailscale'), ['--socket', tsSock, ...args], timeout);
  const scope = async () => {
    const result = await call(systemctl, ['show', '--property=Id,LoadState,ActiveState,NRestarts,InvocationID', ...units]);
    if (result.code) denied('hostop-systemctl-show-failed');
    return result.stdout.trim().split(/\n\n+/).map(block => Object.fromEntries(block.split('\n').map(line => {
      const split = line.indexOf('='); return [line.slice(0, split), line.slice(split + 1)];
    })));
  };
  const control = async (action: 'start' | 'stop', list: readonly string[]) => {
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
  const settings = configFile(join(account.home, '.config/polyforge/config.toml'));
  const section = { hub: 'default' };
  const identity = () => {
    try { return settings.read(section); } catch { return denied('hostop-identity-failed'); }
  };
  const init = async (v: string, current = identity(), keep?: string) => {
    mkdirSync(aihub, { recursive: true, mode: 0o700 });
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
  const remoteOrigins = async () => {
    const status = await ts(['status', '--json']);
    const info = obj(parse(status.stdout)), name = obj(info.Self).DNSName;
    if (status.code || info.BackendState !== 'Running' || typeof name !== 'string' || !/^(?:[a-z0-9-]+\.){2,}ts\.net\.?$/.test(name)) return denied('hostop-tailscale-not-ready');
    const dns = name.replace(/\.$/, '');
    if (!Array.isArray(info.CertDomains) || !info.CertDomains.includes(dns)) return denied('hostop-tailscale-https-unavailable');
    return { origin: `https://${dns}`, preview: `https://${dns}:8443`, dns };
  };
  async function serve(apply: boolean) {
    const { dns } = await remoteOrigins();
    const status = await ts(['serve', 'status', '--json']);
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
      if ((await ts(['serve', '--bg', `--https=${external}`, target])).code) denied('hostop-tailscale-serve-failed');
    }
  }
  const writeEnv = async (origin: string, preview: string) => {
    const config = hostConfig();
    await atomic(join(host, 'station.env'), `PF_STATION_STATE=${state}\nPF_STATION_PORT=${config.port}\nPF_STATION_AIHUB_PORT=${config.aihubPort}\nPF_STATION_ORIGIN=${origin}\nPF_STATION_PREVIEW_ORIGIN=${preview}\n` +
      `PATH=${selected}/bin:${account.home}/.local/bin:${systemPath}\nLANG=${app?.lang ?? 'C.UTF-8'}\n${account.uid === 0 ? 'IS_SANDBOX=1\n' : ''}`);
  };
  const self: HostPlatform & AihubPlatform = {
    now: () => performance.now(), sleep, current,
    async preflight(from, to, rollbackSnapshot) {
      if (current() !== from || (options.kind !== 'install' && (!from || from === to))) denied('hostop-current-mismatch');
      if (!app && (options.kind !== 'install' || account.uid !== 0)) requireInstalledUnits();
      for (const v of new Set([to, ...(from ? [from] : [])])) {
        const dir = release(v);
        // Only the Linux host release carries the embedded Tailscale node; the Mac host runs the app's own services.
        if (realpathSync(dir) !== dir || obj(json(join(dir, '.release.json'))).version !== v || !regular(join(dir, 'bin/pf')) ||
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
      // A remote install's ts.net origin arrives with the login step; until then the loopback address answers.
      const origin = typeof old.origin === 'string' ? old.origin : `http://127.0.0.1:${config.port}`;
      const preview = typeof old.preview === 'string' ? old.preview : `http://127.0.0.1:${config.port + 1}`;
      if (![origin, preview].every(s => /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(s))) denied('hostop-origin-invalid');
      await atomic(configPath, `${JSON.stringify({ ...config, origin, preview })}\n`);
      const key = join(host, 'host-key');
      const existing = node(key);
      if (!existing) await atomic(key, `${randomBytes(32).toString('base64url')}\n`, 0o600, true);
      else if (!existing.isFile() || existing.uid !== account.uid || (existing.mode & 0o777) !== 0o600) denied('hostop-host-key-invalid');
      mkdirSync(dirname(entry), { recursive: true });
      const wrapper = pfWrapper(install);
      if (!node(entry)) await atomic(entry, wrapper, 0o755, true);
      else if (!regular(entry) || readFileSync(entry, 'utf8') !== wrapper) denied('hostop-pf-entry-conflict');
      await writeEnv(origin, preview);
      await atomic(join(host, 'aihub.env'), `PF_AIHUB_LISTEN=127.0.0.1:${config.aihubPort}\n`);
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
    async tailscaleLogin(note) {
      // Only a remote Linux install logs in here: the Mac host runs the app's own services and no node.
      if (app || options.kind !== 'install' || !options.remote) return;
      await control('start', [tailscaleUnit]);
      const hostname = options.hostname ? ['--hostname', options.hostname] : [];
      const keyFile = options.authKey?.slice('file:'.length);
      if (keyFile !== undefined && regular(keyFile)) {
        const r = await ts(['up', ...hostname, `--auth-key=${options.authKey}`, '--timeout=60s'], 90_000);
        // The key file is read once: a resume that finds it gone takes the login-link path below.
        rmSync(keyFile, { force: true });
        if (r.code) denied('hostop-tailscale-login-failed');
      } else {
        await ts(['up', ...hostname, '--timeout=2s'], 10_000);
        const deadline = self.now() + 600_000;
        let seen = '';
        for (;;) {
          const status = await ts(['status', '--json']);
          const info = obj(parse(status.stdout));
          if (!status.code && info.BackendState === 'Running') break;
          const url = typeof info.AuthURL === 'string' ? info.AuthURL : '';
          if (!status.code && url && url !== seen) { seen = url; note(`auth-url=${url}`); }
          if (self.now() >= deadline) denied('hostop-tailscale-login-timeout');
          await self.sleep(2_000);
        }
      }
      // The signed-in node's ts.net name replaces the loopback placeholder the install files wrote.
      const tails = await remoteOrigins();
      const config = hostConfig();
      await atomic(configPath, `${JSON.stringify({ ...config, ...(options.hostname ? { hostname: options.hostname } : {}), origin: tails.origin, preview: tails.preview })}\n`);
      await writeEnv(tails.origin, tails.preview);
    },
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
    async publish() { if (options.remote) await serve(true); },
    async pageReady() { const r = await localProbe(hostConfig().port, '/app/', 'HEAD'); return r?.status === 200 && r.length > 0; },
    async authReady() {
      const r = await localProbe(hostConfig().port, '/api/web-auth');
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
    restartIdentity: app ? () => app.restartIdentity(hostConfig().port) : (async () => {
      const rows = await scope();
      // The node's restarts are not the host's: a flapping tailscaled must not roll an upgrade back.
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
