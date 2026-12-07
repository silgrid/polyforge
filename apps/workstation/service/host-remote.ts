import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compareVersions } from '@polyforge/shared';
import { HttpError, record } from './http.ts';
import type { Data } from './http.ts';
import { remotePreviewPort } from './origins.ts';
import type { RemoteOrigin } from './origins.ts';
import { writeFileAtomic } from './state-file.ts';
import {
  cleanOutput, defaultInstallTimeouts, installedVersion, installTailscale, latestRelease, minimumTailscaleVersion, pkgsRequest,
  pruneVersions, readSmallFile, reapInstallLeftovers, tailscaleBinary, tailscalePaths, validVersion, writeCurrent,
} from './tailscale-install.ts';
import { fail, messageOf, passEnv, proxyKeys, reapRecorded, runFile, runLong as runGroup, seconds, StepFailure } from './tool-install.ts';
import type { Long } from './tool-install.ts';
import { askSupervisor, bundleBootstrap, bundleSupervised, hostRoute } from './supervisor.ts';
import type { InstallTimeouts, TailscaleRelease } from './tailscale-install.ts';

// 设置 → 常规 → 对外访问 (polyforge#286 D25, plan §4.3–§4.6): the host on the owner's own tailnet. tailscaled is the
// Bundle launcher's fourth component (launcher/supervise.mjs and tailscale.mjs: start, stop, restart with its fallback, backoff, logs, and
// <state>/tailscale/remote.json `{enabled, hostname}`, which only it writes); this station installs the client on
// demand (tailscale-install.ts), asks the launcher over its control socket (`{command:'tailscale', action}`), and drives
// tailscaled only through its CLI on <state>/tailscale/tailscaled.sock — `status --json`, `up --json` (the login link),
// `serve --bg --https=443 http://127.0.0.1:30141` (the ingress, so a Bundle switch stays hidden as it is locally) and
// the same on 8443 for the tailnet name's preview origin (origins.ts remotePreviewPort), `serve status --json` and
// `logout`. It never runs `funnel`.
// GET /api/host/remote reports one state (RemoteState) and POST {action} changes it; both have /api/host/aihub's gates
// (a host login cookie — step agents never hold one — an explicit Origin equal to the one this request's Host matched
// for the POST, admitted as a write, only under the Bundle launcher). Every status read also sets the station's remote
// origin (origins.ts): `https://<Self.DNSName>` with the host's own Tailscale login while connected, nothing otherwise.
// The station's own small file <state>/tailscale/station.json (0600, no secret) keeps what the launcher does not:
// the owner's D2 widening (`allowTailnet`) and the last connected login and address, shown while 对外访问 is off.
// While tailscaled is not ready — the launcher restarting it with a Bundle switch (M-design Q4), a station that has not
// read it yet — `reconnecting(host)` says a request for the last connected address is to be answered 503 with
// Retry-After rather than 403 (main-session decision, dev.26 REL1): a phone takes 403 for 「account mismatch」 (D2).
// One enable, update or serve job runs at a time. Its long CLI child (`up`, `serve`) runs in its own process group and
// is killed on cancel, after 16 minutes and when the station closes; its pid and start time sit in
// <state>/tailscale-login.json, so a station that died without closing kills the leftover at its next start.
// Test only, from the environment alone: PF_STATION_TAILSCALE_LOGIN_SERVER (a Headscale URL for `up --login-server`),
// PF_STATION_TAILSCALE_SERVE=http (config.remoteHttp: `serve --http=80`), PF_STATION_TAILSCALE_PKGS (tailscale-install.ts).

export const hostRemoteRoute = '/api/host/remote';
/** What `tailscale serve` publishes: the container's ingress, never the station's own port. */
const remoteIngress = 'http://127.0.0.1:30141';
/** Tailscale's admin console, where a tailnet's administrator approves a device (default control server only). */
const tailscaleAdminUrl = 'https://login.tailscale.com/admin/machines';
/** A tailnet machine name, as the launcher accepts it. */
export const hostnamePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type RemoteState = 'unsupported' | 'off' | 'installing' | 'starting' | 'waiting-login' | 'waiting-approval' |
  'waiting-https' | 'connected' | 'needs-reauth' | 'error';
type RemoteJobKind = 'install' | 'update' | 'login' | 'serve';
type RemoteJobStep = 'resolve' | 'download' | 'verify' | 'extract' | 'check' | 'restart' | 'start' | 'login' | 'serve';
type RemoteJob = {
  kind: RemoteJobKind; step: RemoteJobStep; download?: { received: number; total?: number }; version?: string; elapsedMs: number;
};
/** GET /api/host/remote (the route contract the settings page builds on; handoff §1). */
export type HostRemoteView = {
  state: RemoteState;
  /** The launcher's switch (remote.json). */
  enabled: boolean;
  /** The machine name: the launcher's, else the D3 default. */
  hostname: string;
  /** D2: every tailnet member may open the login page, not only the host's own Tailscale login. */
  allowTailnet: boolean;
  /** D6: an installed version below it must be updated. */
  minimum: string;
  /** `https://<host>.<tailnet>.ts.net`: live while connected, the last connected one otherwise (until a logout). */
  address?: string;
  login?: string;
  keyExpiry?: string;
  /** The link to open: the login (waiting-login) or Tailscale's HTTPS-certificate enable link (waiting-https). */
  authUrl?: string;
  adminUrl?: string;
  job?: RemoteJob;
  installed?: string;
  latest?: string;
  reason?: string;
  detail?: string;
};

type LauncherState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled' | 'not-installed';
/** The launcher's status of tailscaled (launcher/tailscale.mjs). */
type LauncherStatus = { enabled: boolean; state: LauncherState; version?: string; hostname?: string; reason?: string; log?: string[] };
/** `tailscale status --json`, the fields this station reads. */
type TailscaleStatus = { backend: string; dns?: string; login?: string; keyExpiry?: string; expired: boolean };
/** What this station keeps itself: <state>/tailscale/station.json. */
type StationRecord = { allowTailnet: boolean; login?: string; address?: string };
/** The origins.ts calls this module makes. */
type RemoteOrigins = { remoteOrigin(dnsName: string): URL; setRemote(value: RemoteOrigin | undefined): void };

export type RemoteTimeouts = InstallTimeouts & {
  /** `tailscale status|serve status --json`, `logout`. */
  cliMs: number;
  /** `up --json` until the owner logged in, and `serve` until HTTPS certificates are enabled. */
  loginMs: number;
  /** How long tailscaled may take to answer its socket after the launcher started it. */
  daemonMs: number;
  launcherStatusMs: number; launcherStartMs: number; launcherStopMs: number; launcherRestartMs: number;
  /** Status reads are shared this long. */
  cacheMs: number;
  /** A failed job's reason stays this long (or until the next action). */
  keepFailedMs: number;
  /** A failed self-heal of serve is not retried on its own for this long. */
  healBackoffMs: number;
  /** The latest stable version is read again after this long. */
  latestMs: number;
};
const defaultTimeouts: RemoteTimeouts = {
  ...defaultInstallTimeouts, cliMs: 15_000, loginMs: 16 * 60_000, daemonMs: 30_000,
  // The launcher bounds a start near 20 s, a stop near 10 s, a restart with its fallback near 60 s (launcher/supervise.mjs).
  launcherStatusMs: 5_000, launcherStartMs: 45_000, launcherStopMs: 30_000, launcherRestartMs: 90_000,
  cacheMs: 2_000, keepFailedMs: 10 * 60_000, healBackoffMs: 5 * 60_000, latestMs: 6 * 60 * 60_000,
};

const launcherStates = new Set<LauncherState>(['running', 'starting', 'stopped', 'failed', 'disabled', 'not-installed']);
const reasonPattern = /^[a-z][a-z0-9-]{0,63}$/;
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const fqdnPattern = new RegExp(`^(?=.{1,253}$)(?:${label}\\.)+${label}$`);
const pidFileName = 'tailscale-login.json';
const maxOutputBytes = 256 * 1024;
const maxStatusBytes = 4 * 1024 * 1024;
const maxLogLines = 40;
const actions = new Set(['enable', 'disable', 'logout', 'relogin', 'cancel', 'update', 'access']);
/** The readings in which tailscaled may still come back on its own: a request for the last address waits (503). */
const reconnectingStates = new Set<RemoteState>(['starting', 'installing', 'error']);
/** How often a waiting request reads tailscaled again at most. */
const reconnectReadMs = 500;

/** Chinese sentences for the launcher's and this module's fixed codes, for a refused POST. */
const codeText: Record<string, string> = {
  'tailscale-not-installed': 'Tailscale 尚未安装。',
  'tailscale-hostname-invalid': '主机名只能用小写字母、数字和连字符（1–63 个字符，首尾不能是连字符）。',
  'tailscale-start-failed': 'tailscaled 没能启动。',
  'tailscale-not-ready': 'tailscaled 启动后没有就绪。',
  'tailscale-update-failed': '新版本没能就绪，已退回上一版本。',
  'operation-in-progress': '主机正在进行另一项启停，请稍后再试。',
  'supervisor-unavailable': '无法连接主机的引导程序。',
  'supervisor-timeout': '主机的引导程序没有及时回答。',
  'supervisor-response-invalid': '主机的引导程序的回答无效。',
  'daemon-failed': 'tailscaled 没有响应。',
};

function printable(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' || !value || value.length > max || /[\x00-\x1f\x7f]/.test(value) || !value.isWellFormed()) return;
  return value;
}

/** The D3 default: `polyforge-<machine>` on a Linux host (its installer passes PF_STATION_MACHINE_NAME), else `polyforge`. */
/** A regular file at `path` (the Bundle bootstrap), without following a symlink. */
function fileThere(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

export function defaultHostname(env: NodeJS.ProcessEnv = process.env): string {
  const machine = env.PF_STATION_MACHINE_NAME;
  return machine && /^[a-z0-9](?:[a-z0-9-]{0,51}[a-z0-9])?$/.test(machine) ? `polyforge-${machine}` : 'polyforge';
}

/** The launcher's status, checked field by field; undefined when it is not one. */
export function launcherStatusFrom(value: unknown): LauncherStatus | undefined {
  const doc = record(value);
  const state = doc?.state;
  if (!doc || typeof state !== 'string' || !launcherStates.has(state as LauncherState)) return;
  const reason = typeof doc.reason === 'string' && reasonPattern.test(doc.reason) ? doc.reason : undefined;
  const hostname = typeof doc.hostname === 'string' && hostnamePattern.test(doc.hostname) ? doc.hostname : undefined;
  // Printable text only: the log is tailscaled's own output.
  const log = Array.isArray(doc.log) ? doc.log.flatMap(item => typeof item === 'string'
    ? [item.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 300)] : []).filter(Boolean).slice(-maxLogLines) : undefined;
  return { enabled: doc.enabled === true, state: state as LauncherState, ...(validVersion(doc.version) ? { version: doc.version } : {}),
    ...(hostname ? { hostname } : {}), ...(reason ? { reason } : {}), ...(log?.length ? { log } : {}) };
}

/** `tailscale status --json`: the backend state, the node's MagicDNS name, its user's login, the key's expiry. */
export function tailscaleStatusFrom(value: unknown): TailscaleStatus | undefined {
  const doc = record(value);
  const backend = doc?.BackendState;
  if (!doc || typeof backend !== 'string' || !/^[A-Za-z]{1,32}$/.test(backend)) return;
  const self = record(doc.Self);
  const name = typeof self?.DNSName === 'string' ? self.DNSName.toLowerCase().replace(/\.$/, '') : '';
  const userId = self?.UserID;
  const user = typeof userId === 'number' || typeof userId === 'string' ? record(record(doc.User)?.[String(userId)]) : undefined;
  const login = printable(user?.LoginName, 512);
  const expiry = printable(self?.KeyExpiry, 64);
  // An FQDN, never an IP (`100.64.0.1` reads as one but its last label is all digits).
  const dns = fqdnPattern.test(name) && !/^\d+$/.test(name.slice(name.lastIndexOf('.') + 1)) ? name : undefined;
  return { backend, ...(dns ? { dns } : {}), ...(login ? { login } : {}),
    ...(expiry && !Number.isNaN(Date.parse(expiry)) ? { keyExpiry: expiry } : {}), expired: self?.Expired === true };
}

/** The ports serve publishes the ingress on: the host origin's and its preview origin's. */
const servePorts = (http: boolean) => [http ? 80 : 443, remotePreviewPort(http)];

/**
 * Whether `serve status --json` publishes the ingress on `<dns>:443` and `<dns>:8443` over HTTPS (`:80` and `:8080` over
 * HTTP for the e2e).
 */
export function serveReady(value: unknown, dns: string, http = false): boolean {
  const doc = record(value);
  return servePorts(http).every(port => {
    const tcp = record(record(doc?.TCP)?.[port]);
    const handler = record(record(record(record(doc?.Web)?.[`${dns}:${port}`])?.Handlers)?.['/']);
    return (http ? tcp?.HTTP === true : tcp?.HTTPS === true) && handler?.Proxy === remoteIngress;
  });
}

/** Every complete top-level JSON object in `text` (`up --json` prints indented objects one after another). */
export function jsonObjects(text: string): Data[] {
  const found: Data[] = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"' && depth > 0) inString = true;
    else if (char === '{') {
      if (depth === 0) start = index;
      depth++;
    } else if (char === '}' && depth > 0 && --depth === 0) {
      try {
        const value = record(JSON.parse(text.slice(start, index + 1)));
        if (value) found.push(value);
      } catch { /* not JSON after all */ }
    }
  }
  return found;
}

/** An http(s) link without credentials, at most 2 KiB; http only where `allowHttp`. */
function linkOf(value: unknown, allowHttp: boolean): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')) && !url.username && !url.password) return url.href;
  } catch { /* not a URL */ }
}

type Job = {
  id: string; purpose: 'enable' | 'update' | 'heal'; kind: RemoteJobKind; step: RemoteJobStep; started: number;
  version?: string; received?: number; total?: number; authUrl?: string; backend?: string;
  /** An update past its install: the switch is the launcher's now and is not cancelled. */
  committed?: boolean;
  abort: AbortController; done: Promise<void>;
};
type Failed = { reason: string; detail?: string; at: number };
type Live = { state: RemoteState; launcher?: LauncherStatus; status?: TailscaleStatus; reason?: string; detail?: string };

type HostRemoteOptions = {
  /** The station's state directory (PF_STATION_STATE), the launcher's too: components/control.sock, tailscale/. */
  state: string;
  /** The station's origins (origins.ts): every status read sets or clears the remote one. */
  origins: RemoteOrigins;
  /** config.remoteHttp (PF_STATION_TAILSCALE_SERVE=http, the Headscale e2e): serve plain HTTP on :80. */
  serveHttp?: boolean;
  /** The bootstrap whose presence marks a Bundle host; tests point it at a fake. */
  bootstrap?: string;
  /** Where PF_STATION_TAILSCALE_LOGIN_SERVER, PF_STATION_TAILSCALE_PKGS, PF_STATION_MACHINE_NAME and the proxies come from. */
  env?: NodeJS.ProcessEnv;
  /** The install's fetch; default pkgs.tailscale.com (or the test mirror). */
  request?: typeof fetch;
  /** distsign root keys; tests sign their own release. */
  roots?: string[];
  timeouts?: Partial<RemoteTimeouts>;
  platform?: string;
  arch?: string;
  home?: string;
  /** How often the remote origin is read again without a page asking (ms); 0 never. */
  refreshMs?: number;
};

export function createHostRemote({ state, origins, serveHttp = false, bootstrap = bundleBootstrap, env: baseEnv = process.env,
  request, roots, timeouts: overrides = {}, platform = process.platform, arch = process.arch, home = homedir(),
  refreshMs = 15_000 }: HostRemoteOptions) {
  const timeouts = { ...defaultTimeouts, ...overrides };
  const paths = tailscalePaths(state);
  const control = join(state, 'components', 'control.sock');
  const pidFile = join(state, pidFileName);
  const fetchPkgs = request ?? pkgsRequest(baseEnv);
  // As given (Tailscale takes it as the base of its own paths), once it is an http(s) URL.
  const loginServer = linkOf(baseEnv.PF_STATION_TAILSCALE_LOGIN_SERVER, true) ? baseEnv.PF_STATION_TAILSCALE_LOGIN_SERVER : undefined;
  const fallbackHostname = defaultHostname(baseEnv);
  const env = passEnv({ HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', NO_COLOR: '1' },
    baseEnv, proxyKeys);
  const closing = new AbortController();
  let job: Job | undefined;
  let quick: Promise<unknown> | undefined;
  let failed: Failed | undefined;
  let healBlockedUntil = 0;
  let launcherRead: { at: number; value: Promise<LauncherStatus | { error: string }> } | undefined;
  let statusRead: { at: number; version: string; value: Promise<TailscaleStatus | { error: string; detail?: string }> } | undefined;
  let serveRead: { at: number; key: string; value: Promise<boolean> } | undefined;
  let latest: { at: number; version?: string } | undefined;
  let latestRead: Promise<void> | undefined;
  /** The last published reading (undefined before the first): whether 对外访问 was on and in which state. */
  let reading: { state: RemoteState; reason?: string; enabled?: boolean; published: boolean } | undefined;
  let reconnectRead: { at: number; done: boolean } | undefined;

  const supervised = () => bundleSupervised(bootstrap, state);
  const now = () => performance.now();
  const socketArg = () => `--socket=${paths.socket}`;

  // A station that died without closing left these behind: a login's or serve's CLI and an install's scratch directory.
  function reapLeftovers(): void {
    const pid = reapRecorded(pidFile);
    if (pid) console.warn(`[remote] 结束了上次主机进程留下的 tailscale 命令（pid ${pid}）。`);
    reapInstallLeftovers(state);
  }
  reapLeftovers();

  function readRecord(): StationRecord {
    let doc: Data | undefined;
    try { doc = record(JSON.parse(readSmallFile(paths.station, 4096) ?? 'null')); } catch { doc = undefined; }
    const login = printable(doc?.login, 512);
    const address = linkOf(doc?.address, serveHttp);
    return { allowTailnet: doc?.allowTailnet === true, ...(login ? { login } : {}), ...(address ? { address: address.replace(/\/$/, '') } : {}) };
  }

  /** Every station.json change runs in one chain and starts from the file as it is then. */
  let recordChain: Promise<unknown> = Promise.resolve();
  /** Counts the starts and ends of actions and jobs: a read they overtook is too old to publish or record. */
  let changes = 0;
  function changeRecord(change: (saved: StationRecord) => StationRecord | undefined): Promise<StationRecord> {
    const next = recordChain.then(async () => {
      const saved = readRecord();
      const value = change(saved);
      if (!value) return saved;
      await writeRecord(value);
      return value;
    });
    recordChain = next.catch(() => undefined);
    return next;
  }

  async function writeRecord(value: StationRecord): Promise<void> {
    await mkdir(paths.root, { recursive: true, mode: 0o700 });
    await chmod(paths.root, 0o700).catch(() => {});
    writeFileAtomic(paths.station, `${JSON.stringify(value)}\n`, { tempName: `.station.${randomUUID()}` });
  }

  function forget(): void {
    launcherRead = undefined;
    statusRead = undefined;
    serveRead = undefined;
  }

  /** One request to the launcher: its status, or a StepFailure with its fixed code. */
  async function ask(action: 'status' | 'start' | 'stop' | 'restart', timeoutMs: number, extra: Data = {}): Promise<LauncherStatus> {
    let answer: Data;
    try { answer = await askSupervisor(control, { command: 'tailscale', action, ...extra }, timeoutMs); }
    catch (error) {
      const code = messageOf(error);
      fail(reasonPattern.test(code) ? code : 'supervisor-unavailable', codeText[code] ?? codeText['supervisor-unavailable']);
    }
    if (typeof answer.error === 'string') {
      const code = reasonPattern.test(answer.error) ? answer.error : 'daemon-failed';
      fail(code, codeText[code] ?? `主机的引导程序拒绝了这次操作（${code}）。`);
    }
    const status = launcherStatusFrom(answer.value);
    if (!status) fail('supervisor-response-invalid', codeText['supervisor-response-invalid']);
    return status;
  }

  function launcherStatus(fresh = false): Promise<LauncherStatus | { error: string }> {
    if (!fresh && launcherRead && now() - launcherRead.at < timeouts.cacheMs) return launcherRead.value;
    const value = ask('status', timeouts.launcherStatusMs).catch((error: unknown) =>
      ({ error: error instanceof StepFailure ? error.reason : 'supervisor-unavailable' }));
    launcherRead = { at: now(), value };
    return value;
  }

  function cli(version: string, args: string[], signal?: AbortSignal, maxBuffer?: number) {
    return runFile(tailscaleBinary(state, version), [socketArg(), ...args], { timeoutMs: timeouts.cliMs, env,
      signal: signal ? AbortSignal.any([signal, closing.signal]) : closing.signal, maxBuffer });
  }

  /** The CLI's output for a detail, the command first. */
  function detailOf(command: string, ran: { stdout?: string; stderr?: string; output?: string; error?: string }): string {
    const output = cleanOutput(ran.output ?? `${ran.stdout ?? ''}\n${ran.stderr ?? ''}`, home);
    return [`命令：${command}`, ...(ran.error ? [`错误：${cleanOutput(ran.error, home)}`] : []),
      ...(output ? ['--- 输出末尾 ---', output] : [])].join('\n');
  }

  /** `tailscale status --json` of the installed client, shared for the cache's time. */
  function tailscaleStatus(version: string, fresh = false): Promise<TailscaleStatus | { error: string; detail?: string }> {
    if (!fresh && statusRead?.version === version && now() - statusRead.at < timeouts.cacheMs) return statusRead.value;
    // Without peers (small on a large tailnet): since 1.100 StatusWithoutPeers still adds the self user's profile
    // (ipn/ipnlocal/local.go updateStatusLocked, tailscale#19894), the host's own login D2 needs; the minimum is above it.
    const value = cli(version, ['status', '--json', '--peers=false'], undefined, maxStatusBytes).then(ran => {
      let parsed: TailscaleStatus | undefined;
      try { parsed = ran.code === 0 ? tailscaleStatusFrom(JSON.parse(ran.stdout)) : undefined; } catch { parsed = undefined; }
      return parsed ?? { error: 'daemon-failed', detail: detailOf('tailscale status --json', ran) };
    });
    statusRead = { at: now(), version, value };
    return value;
  }

  /** Whether serve publishes the ingress under `dns`, shared for the cache's time. */
  function serveStatus(version: string, dns: string, fresh = false): Promise<boolean> {
    const key = `${version}:${dns}`;
    if (!fresh && serveRead?.key === key && now() - serveRead.at < timeouts.cacheMs) return serveRead.value;
    const value = cli(version, ['serve', 'status', '--json'], undefined, maxStatusBytes).then(ran => {
      if (ran.code !== 0) return false;
      try { return serveReady(JSON.parse(ran.stdout || '{}'), dns, serveHttp); } catch { return false; }
    });
    serveRead = { at: now(), key, value };
    return value;
  }

  /** The newest stable version, read in the background at most every few hours; failures leave it unknown. */
  function refreshLatest(): void {
    if (latestRead || (latest && now() - latest.at < timeouts.latestMs)) return;
    latestRead = latestRelease({ request: fetchPkgs, signal: closing.signal, timeouts, platform, arch })
      .then(release => { latest = { at: now(), version: release.version }; },
        () => { latest = { at: now(), ...(latest?.version ? { version: latest.version } : {}) }; })
      .finally(() => { latestRead = undefined; });
  }

  /** What tailscaled and the launcher say, without a job's overlay; it self-heals serve and sets the remote origin. */
  async function live(fresh: boolean): Promise<Live> {
    if (!supervised()) return { state: 'unsupported', reason: 'not-supervised' };
    // A job that started or ended while this read ran may have served after the read saw serve missing.
    const seen = changes;
    const launcher = await launcherStatus(fresh);
    if ('error' in launcher) {
      return launcher.error === 'invalid-command' ? { state: 'unsupported', reason: 'launcher-outdated' }
        : { state: 'error', reason: launcher.error };
    }
    if (!launcher.enabled) return { state: 'off', launcher };
    if (launcher.state === 'not-installed') return { state: 'error', launcher, reason: 'tailscale-not-installed' };
    if (launcher.state === 'failed') {
      return { state: 'error', launcher, reason: launcher.reason ?? 'daemon-failed',
        ...(launcher.log ? { detail: cleanOutput(launcher.log.join('\n'), home) } : {}) };
    }
    if (launcher.state !== 'running') return { state: 'starting', launcher };
    const version = installedVersion(state);
    if (!version) return { state: 'error', launcher, reason: 'tailscale-not-installed' };
    const status = await tailscaleStatus(version, fresh);
    if ('error' in status) return { state: 'error', launcher, reason: status.error, ...(status.detail ? { detail: status.detail } : {}) };
    switch (status.backend) {
      case 'Running': {
        if (!status.dns) return { state: 'starting', launcher, status };
        if (await serveStatus(version, status.dns, fresh)) return { state: 'connected', launcher, status };
        // Self-heal: a logout and a new login drop serve's config (plan §1 2h); serve it again, once at a time, and only from
        // a reading no job overtook (the view reads again then).
        if (!job && !quick && changes === seen && !closing.signal.aborted && now() >= healBlockedUntil) launch('heal', heal);
        return { state: 'starting', launcher, status };
      }
      case 'NeedsLogin':
      case 'Stopped':
        return { state: 'needs-reauth', launcher, status, reason: status.expired ? 'key-expired' : 'logged-out' };
      case 'NeedsMachineAuth':
        return { state: 'waiting-approval', launcher, status };
      default:
        return { state: 'starting', launcher, status };
    }
  }

  /** The remote origin follows every read: set while connected, cleared otherwise. */
  function publish(current: Live, saved: StationRecord): void {
    let remote: RemoteOrigin | undefined;
    if (current.state === 'connected' && current.status?.dns) {
      try {
        remote = { origin: origins.remoteOrigin(current.status.dns), ...(current.status.login ? { login: current.status.login } : {}),
          allowAllMembers: saved.allowTailnet };
      } catch (error) {
        console.error(`[remote] tailnet 名 ${current.status.dns} 不能作为访问地址：${messageOf(error)}`);
      }
    }
    try { origins.setRemote(remote); }
    catch (error) {
      console.error(`[remote] 无法设置 tailnet 访问地址：${messageOf(error)}`);
      origins.setRemote(remote = undefined);
    }
    reading = { state: current.state, published: remote !== undefined, ...(current.reason ? { reason: current.reason } : {}),
      ...(current.launcher ? { enabled: current.launcher.enabled } : {}) };
  }

  function jobView(current: Job): RemoteJob {
    return { kind: current.kind, step: current.step, elapsedMs: Math.round(now() - current.started),
      ...(current.received !== undefined ? { download: { received: current.received, ...(current.total ? { total: current.total } : {}) } } : {}),
      ...(current.version ? { version: current.version } : {}) };
  }

  async function view(fresh = false): Promise<HostRemoteView> {
    // An action or a job that started or ended while this read was under way makes its reading too old to publish
    // (a logout's cleared origin would come back) or to record (and its forgotten login): it is read again, twice at
    // most; one still overtaken is answered but neither published nor recorded.
    let epoch = changes;
    let current = await live(fresh);
    for (let again = 0; again < 2 && epoch !== changes; again++) {
      epoch = changes;
      current = await live(true);
    }
    const timely = epoch === changes;
    let saved = readRecord();
    if (timely) publish(current, saved);
    const connected = current.state === 'connected' ? current.status : undefined;
    // Not while a short action runs, nor from a reading a logout overtook: it must not write the login back.
    if (connected?.dns && !quick && timely) {
      const address = `${serveHttp ? 'http' : 'https'}://${connected.dns}`;
      saved = await changeRecord(now => now.address === address && now.login === connected.login ? undefined
        : { allowTailnet: now.allowTailnet, ...(connected.login ? { login: connected.login } : {}), address })
        .catch(error => {
          console.error(`[remote] 无法写入 station.json：${messageOf(error)}`);
          return saved;
        });
    }
    const installed = installedVersion(state);
    if (installed && current.state !== 'unsupported') refreshLatest();
    const login = current.status?.login ?? saved.login;
    const address = connected?.dns ? `${serveHttp ? 'http' : 'https'}://${connected.dns}` : saved.address;
    const base = {
      enabled: current.launcher?.enabled ?? false, hostname: current.launcher?.hostname ?? fallbackHostname,
      allowTailnet: saved.allowTailnet, minimum: minimumTailscaleVersion,
      ...(address ? { address } : {}), ...(login ? { login } : {}),
      ...(current.status?.keyExpiry ? { keyExpiry: current.status.keyExpiry } : {}),
      ...(installed ? { installed } : {}), ...(latest?.version ? { latest: latest.version } : {}),
    };
    const approval = { ...(loginServer ? {} : { adminUrl: tailscaleAdminUrl }) };
    const running = job;
    if (running) {
      const shown = { ...base, job: jobView(running) };
      if (running.kind === 'install' || (running.kind === 'update' && running.step !== 'restart')) return { ...shown, state: 'installing' };
      if (running.kind === 'login') {
        if (running.backend === 'NeedsMachineAuth' || current.status?.backend === 'NeedsMachineAuth') {
          return { ...shown, state: 'waiting-approval', ...approval };
        }
        if (running.authUrl) return { ...shown, state: 'waiting-login', authUrl: running.authUrl };
      }
      if (running.kind === 'serve' && running.authUrl) return { ...shown, state: 'waiting-https', authUrl: running.authUrl };
      return { ...shown, state: 'starting' };
    }
    if (failed && now() - failed.at > timeouts.keepFailedMs) failed = undefined;
    // A failed job shows as `error`; on a host that is connected anyway (an update the launcher rolled back) its reason
    // rides along with the state.
    if (failed && current.state !== 'unsupported') {
      return { ...base, state: current.state === 'connected' ? 'connected' : 'error', reason: failed.reason,
        ...(failed.detail ? { detail: failed.detail } : {}) };
    }
    return { ...base, state: current.state, ...(current.state === 'waiting-approval' ? approval : {}),
      ...(current.reason ? { reason: current.reason } : {}), ...(current.detail ? { detail: current.detail } : {}) };
  }

  /** A long CLI command (`up`, `serve`) in its own process group, its pid recorded, killed on cancel, timeout and close. */
  function runLong(version: string, args: string[], current: Job, onOutput: (stdout: string, output: string) => void): Promise<Long> {
    return runGroup(tailscaleBinary(state, version), [socketArg(), ...args], { env, signal: AbortSignal.any([current.abort.signal, closing.signal]),
      timeoutMs: timeouts.loginMs, maxOutput: maxOutputBytes, pidFile, pidFileError: '[remote] 无法记录 tailscale 命令的进程', onOutput });
  }

  /** Installs the newest stable release with the job's progress; `release` when the caller already read the index. */
  async function install(current: Job, release?: TailscaleRelease): Promise<string> {
    try {
      return await installTailscale({ state, signal: AbortSignal.any([current.abort.signal, closing.signal]), request: fetchPkgs, roots,
        timeouts, platform, arch, home, ...(release ? { release } : {}), progress: update => {
          if (update.step) current.step = update.step;
          if (update.version) current.version = update.version;
          if (update.received !== undefined) current.received = update.received;
          if (update.total !== undefined) current.total = update.total;
        } });
    } finally {
      current.received = undefined;
      current.total = undefined;
    }
  }

  /** Until the launcher runs tailscaled and its socket answers `status --json`. */
  async function untilDaemon(signal: AbortSignal, version: string): Promise<TailscaleStatus> {
    const deadline = now() + timeouts.daemonMs;
    let last: { error: string; detail?: string } | undefined;
    while (true) {
      signal.throwIfAborted();
      const launcher = await launcherStatus(true);
      if ('error' in launcher) fail(launcher.error, codeText[launcher.error] ?? '主机的引导程序没有回答。');
      if (launcher.state === 'failed' || launcher.state === 'not-installed') {
        const reason = launcher.state === 'not-installed' ? 'tailscale-not-installed' : launcher.reason ?? 'tailscale-start-failed';
        fail(reason, codeText[reason] ?? 'tailscaled 没能启动。', launcher.log ? cleanOutput(launcher.log.join('\n'), home) : undefined);
      }
      if (launcher.state === 'running') {
        const status = await tailscaleStatus(version, true);
        if (!('error' in status)) return status;
        last = status;
      }
      if (now() >= deadline) fail('daemon-failed', `tailscaled 启动后 ${seconds(timeouts.daemonMs)}内没有响应。`, last?.detail);
      await delay(250, undefined, { signal });
    }
  }

  /** `tailscale up --json --hostname=<h>`: its AuthURL for the page, until it reports Running and exits. */
  async function login(current: Job, version: string, hostname: string): Promise<void> {
    current.step = 'login';
    const args = ['up', '--json', `--hostname=${hostname}`, ...(loginServer ? [`--login-server=${loginServer}`] : [])];
    const ran = await runLong(version, args, current, stdout => {
      for (const object of jsonObjects(stdout)) {
        const url = linkOf(object.AuthURL, Boolean(loginServer?.startsWith('http:')));
        if (url) current.authUrl = url;
        if (typeof object.BackendState === 'string') current.backend = object.BackendState;
      }
    });
    current.authUrl = undefined;
    current.abort.signal.throwIfAborted();
    const command = `tailscale ${args.join(' ')}`;
    if (ran.timedOut) fail('login-timeout', `登录超过 ${seconds(timeouts.loginMs)}没有完成，已中止。请重新打开。`, detailOf(command, ran));
    if (ran.overflow) fail('daemon-failed', 'tailscale up 的输出超出上限，已中止。', detailOf(command, ran));
    if (ran.code !== 0) {
      const said = jsonObjects(ran.stdout).map(object => printable(object.Error, 300)).filter(Boolean).at(-1);
      fail('daemon-failed', ran.error ? `tailscale up 无法启动：${cleanOutput(ran.error, home)}` : ran.code === null
        ? `tailscale up 被信号 ${ran.signal ?? '（未知）'} 结束。` : `Tailscale 登录没有完成（退出码 ${ran.code}）${said ? `：${cleanOutput(said, home)}` : ''}。`,
      detailOf(command, ran));
    }
  }

  /**
   * `tailscale serve --bg --https=<port> <ingress>` for each of servePorts; the first waits while Tailscale's
   * HTTPS-certificate enable link is open.
   */
  async function serve(current: Job, version: string, dns: string): Promise<void> {
    current.kind = 'serve';
    current.step = 'serve';
    for (const port of servePorts(serveHttp)) await servePort(current, version, dns, port);
  }

  async function servePort(current: Job, version: string, dns: string, port: number): Promise<void> {
    const args = ['serve', '--bg', `--${serveHttp ? 'http' : 'https'}=${port}`, remoteIngress];
    const ran = await runLong(version, args, current, (_stdout, output) => {
      // The control server's own text, then its enable link on a line of its own (serve_legacy.go
      // enableFeatureInteractive); the node's own address, printed once serve runs, is not one.
      if (current.authUrl) return;
      for (const [, link] of output.matchAll(/^\s*(https:\/\/\S+)\s*$/gm)) {
        const url = linkOf(link, false);
        if (url && new URL(url).hostname !== dns) {
          current.authUrl = url;
          return;
        }
      }
    });
    current.authUrl = undefined;
    serveRead = undefined;
    current.abort.signal.throwIfAborted();
    const command = `tailscale ${args.join(' ')}`;
    if (ran.timedOut) fail('serve-failed', `HTTPS 证书启用超过 ${seconds(timeouts.loginMs)}没有完成，已中止。`, detailOf(command, ran));
    if (ran.code !== 0 || ran.overflow) {
      fail('serve-failed', `tailscale serve 失败（${ran.code === null ? ran.error ?? `信号 ${ran.signal ?? '未知'}` : `退出码 ${ran.code}`}）。`,
        detailOf(command, ran));
    }
  }

  /** enable and relogin: install if needed, the launcher's start, the login, then serve. */
  async function enable(current: Job, hostname: string): Promise<void> {
    const { signal } = current.abort;
    let version = installedVersion(state);
    if (!version || compareVersions(version, minimumTailscaleVersion) < 0) {
      current.kind = 'install';
      version = await install(current);
      await writeCurrent(state, version);
      // A tailscaled still running an older version (one below the minimum) restarts on the new one.
      const running = await ask('status', timeouts.launcherStatusMs);
      await pruneVersions(state, [version, running.version]);
      signal.throwIfAborted();
      if (running.state === 'running' && running.version !== version) {
        current.kind = 'login';
        current.step = 'start';
        await ask('restart', timeouts.launcherRestartMs);
      }
    }
    signal.throwIfAborted();
    current.kind = 'login';
    current.step = 'start';
    forget();
    await ask('start', timeouts.launcherStartMs, { hostname });
    forget();
    let status = await untilDaemon(signal, version);
    if (status.backend !== 'Running') {
      current.backend = status.backend;
      await login(current, version, hostname);
      const after = await tailscaleStatus(version, true);
      if ('error' in after) fail(after.error, codeText[after.error] ?? 'tailscaled 没有响应。', after.detail);
      if (after.backend !== 'Running') fail('daemon-failed', `tailscale up 结束了，但 tailscaled 的状态是 ${after.backend}，不是 Running。`);
      status = after;
    }
    if (!status.dns) fail('daemon-failed', '登录后没有读到这台主机的 tailnet 名。');
    if (!(await serveStatus(version, status.dns, true))) await serve(current, version, status.dns);
    healBlockedUntil = 0;
  }

  /** Self-heal: serve again while Running. */
  async function heal(current: Job): Promise<void> {
    const version = installedVersion(state);
    if (!version) fail('tailscale-not-installed', codeText['tailscale-not-installed']);
    const status = await tailscaleStatus(version, true);
    if ('error' in status) fail(status.error, codeText[status.error] ?? 'tailscaled 没有响应。', status.detail);
    if (status.backend !== 'Running' || !status.dns) return;
    await serve(current, version, status.dns);
  }

  /** update: the newest release into its own directory, `current` to it, then the launcher's restart (its own fallback). */
  async function update(current: Job): Promise<void> {
    const before = installedVersion(state);
    current.step = 'resolve';
    const release = await latestRelease({ request: fetchPkgs, signal: AbortSignal.any([current.abort.signal, closing.signal]), timeouts, platform, arch });
    latest = { at: now(), version: release.version };
    if (before && compareVersions(release.version, before) <= 0) return;
    const version = await install(current, release);
    current.abort.signal.throwIfAborted();
    current.committed = true;
    current.step = 'restart';
    await writeCurrent(state, version);
    forget();
    // With 对外访问 off the launcher only answers its status; the next start runs the new version.
    const after = await ask('restart', timeouts.launcherRestartMs);
    forget();
    await pruneVersions(state, [installedVersion(state), before, after.version]);
  }

  function launch(purpose: Job['purpose'], body: (current: Job) => Promise<void>): Job {
    const current: Job = { id: randomUUID(), purpose, kind: purpose === 'update' ? 'update' : purpose === 'heal' ? 'serve' : 'login',
      step: purpose === 'update' ? 'resolve' : purpose === 'heal' ? 'serve' : 'start', started: now(), abort: new AbortController(),
      done: Promise.resolve() };
    job = current;
    failed = undefined;
    changes++;
    current.done = body(current).then(() => undefined, (error: unknown) => {
      if (current.abort.signal.aborted || closing.signal.aborted) return;
      const reason = error instanceof StepFailure ? error.reason
        : purpose === 'update' ? 'update-failed' : 'daemon-failed';
      const detail = error instanceof StepFailure ? error.detail : cleanOutput(messageOf(error), home);
      failed = { reason, at: now(), ...(detail ? { detail } : {}) };
      // A serve that failed is not tried again on its own at once (an enable's or a self-heal's alike).
      if (reason === 'serve-failed' || purpose === 'heal') healBlockedUntil = now() + timeouts.healBackoffMs;
      console.error(`[remote] ${purpose === 'update' ? '更新 Tailscale' : purpose === 'heal' ? '重新发布 serve' : '开启对外访问'}失败（${reason}）：${messageOf(error)}${detail ? `\n${detail}` : ''}`);
    }).finally(() => {
      if (job === current) job = undefined;
      changes++;
      forget();
      // The remote origin follows at once (an update's restart or a heal cleared it), not only at the next refresh.
      refresh();
    });
    return current;
  }

  const busyRefusal = () => new HttpError(409, '另一个对外访问的操作正在进行，请稍后再试。', { code: 'operation-in-progress' });

  /** A short action (disable, logout, cancel) under the same one-at-a-time rule as the jobs. */
  async function single<T>(work: () => Promise<T>): Promise<T> {
    if (quick) throw new HttpError(409, '另一个对外访问的操作正在进行，请稍后再试。', { code: 'operation-in-progress' });
    changes++;
    const pending = work();
    quick = pending;
    try { return await pending; }
    finally {
      quick = undefined;
      changes++;
    }
  }

  /** The launcher's refusal of a short action, as a 409/502/503 the page shows. */
  function refusal(error: unknown): HttpError {
    if (error instanceof HttpError) return error;
    if (error instanceof StepFailure) {
      const status = error.reason.startsWith('supervisor-') ? 503 : error.reason === 'operation-in-progress' ? 409 : 502;
      return new HttpError(status, error.message, { code: error.reason, ...(error.detail ? { detail: error.detail } : {}) });
    }
    return new HttpError(500, `出错：${cleanOutput(messageOf(error), home)}`);
  }

  /** Stops a running job and waits for it; an update past its install is not stopped. */
  async function stopJob(): Promise<Job | undefined> {
    const current = job;
    if (!current) return;
    if (current.committed) throw new HttpError(409, 'Tailscale 正在切换到新版本，请等它结束。', { code: 'operation-in-progress' });
    current.abort.abort();
    await current.done;
    return current;
  }

  async function act(input: Data, verify: () => void): Promise<HostRemoteView> {
    const { action } = input;
    const extra = Object.keys(input).filter(key => key !== 'action');
    if (typeof action !== 'string' || !actions.has(action) ||
        extra.some(key => !(action === 'enable' && key === 'hostname') && !(action === 'access' && key === 'allowTailnet'))) {
      throw new HttpError(400, 'Expected action enable, disable, logout, relogin, cancel, update or access.');
    }
    if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
    if (!supervised()) {
      throw new HttpError(409, '此主机不由 Bundle 引导程序运行，不能在应用内开启对外访问。', { code: 'not-supervised' });
    }
    if (action === 'access') {
      if (typeof input.allowTailnet !== 'boolean') throw new HttpError(400, 'allowTailnet must be a boolean.');
      verify();
      const allowTailnet = input.allowTailnet;
      await changeRecord(saved => ({ ...saved, allowTailnet }));
      return view(true);
    }
    const launcher = await launcherStatus(true);
    verify();
    if ('error' in launcher && launcher.error === 'invalid-command') {
      throw new HttpError(409, '主机镜像太旧，不支持对外访问，请先更新主机镜像。', { code: 'launcher-outdated' });
    }
    if ('error' in launcher) throw refusal(new StepFailure(launcher.error, codeText[launcher.error] ?? '主机的引导程序没有回答。'));
    if (action === 'enable' || action === 'relogin') {
      const given = action === 'enable' ? input.hostname : undefined;
      const hostname = typeof given === 'string' ? given.trim().toLowerCase() : given ?? launcher.hostname ?? fallbackHostname;
      if (typeof hostname !== 'string' || !hostnamePattern.test(hostname)) {
        throw new HttpError(400, codeText['tailscale-hostname-invalid'], { code: 'tailscale-hostname-invalid' });
      }
      if (quick || job?.abort.signal.aborted) throw busyRefusal();
      if (job?.purpose === 'enable') return view();
      if (job?.purpose === 'heal') await stopJob();
      if (job || quick) throw busyRefusal();
      if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
      launch('enable', current => enable(current, hostname));
      return view();
    }
    if (action === 'update') {
      if (!installedVersion(state)) throw new HttpError(409, codeText['tailscale-not-installed'], { code: 'tailscale-not-installed' });
      if (quick || job?.abort.signal.aborted) throw busyRefusal();
      if (job?.purpose === 'update') return view();
      // A self-heal may wait long on Tailscale's HTTPS link; an update goes first (the next read serves again).
      if (job?.purpose === 'heal') await stopJob();
      if (job || quick) throw busyRefusal();
      if (closing.signal.aborted) throw new HttpError(503, '主机正在关闭，请稍后再试。');
      launch('update', update);
      return view();
    }
    if (action === 'cancel') {
      await single(async () => {
        verify();
        const current = await stopJob();
        if (!current) throw new HttpError(409, '没有进行中的安装、登录或 HTTPS 启用。', { code: 'no-job' });
        // An enable or a serve given up: 对外访问 goes off as 「关闭」 does (the login, if any, stays).
        if (current.purpose !== 'update') await ask('stop', timeouts.launcherStopMs).catch(error => { throw refusal(error); });
      });
      forget();
      return view(true);
    }
    if (action === 'disable') {
      await single(async () => {
        verify();
        await stopJob();
        await ask('stop', timeouts.launcherStopMs).catch(error => { throw refusal(error); });
        failed = undefined;
      });
      forget();
      return view(true);
    }
    // logout: the node key expires at the control server and the local profile (serve's config with it) goes; then off.
    await single(async () => {
      verify();
      await stopJob();
      const version = installedVersion(state);
      if (version) {
        // From off, tailscaled runs only for the logout: a failed one leaves 对外访问 off as it was.
        const startedHere = !launcher.enabled;
        try {
          if (launcher.state !== 'running') await ask('start', timeouts.launcherStartMs, { hostname: launcher.hostname ?? fallbackHostname });
          forget();
          await untilDaemon(closing.signal, version);
          const ran = await cli(version, ['logout']);
          if (ran.code !== 0) {
            fail('logout-failed', `退出登录失败：tailscale logout ${ran.code === null ? '没有完成' : `退出码 ${ran.code}`}。对外访问保持原状。`,
              detailOf('tailscale logout', ran));
          }
        } catch (error) {
          if (startedHere) await ask('stop', timeouts.launcherStopMs).catch(() => undefined);
          throw refusal(error);
        }
      }
      await changeRecord(saved => ({ allowTailnet: saved.allowTailnet }));
      await ask('stop', timeouts.launcherStopMs).catch(error => { throw refusal(error); });
      failed = undefined;
    });
    forget();
    return view(true);
  }

  /** GET and POST `{action}` of /api/host/remote. POST is a write (station.ts admits it). */
  const handle = hostRoute(hostRemoteRoute, 'remote access route', 512, { get: () => view(), async post(input, verify) {
    verify();
    return [200, await act(input, verify)];
  } });

  /**
   * A request's Host (one header, any case) that no origin matched: true while it is the last connected address and
   * tailscaled may still come back on its own — before this station's first reading, or 对外访问 on (or the launcher
   * unknown) with tailscaled starting, being updated or not answering. The station then answers 503 with Retry-After,
   * not 403. Off, needs-reauth, waiting for a login or approval, and any other name stay 403. A true answer also reads
   * tailscaled again (at most every 500 ms), so the origin comes back without waiting for the periodic read.
   */
  function reconnecting(host: string): boolean {
    if (reading?.published || closing.signal.aborted) return false;
    const { address } = readRecord();
    let known: URL | undefined;
    try { known = address ? new URL(address) : undefined; } catch { known = undefined; }
    const asked = host.toLowerCase();
    if (!known || (asked !== known.host && asked !== `${known.hostname}:${remotePreviewPort(serveHttp)}`)) return false;
    const last = reading;
    // Stage 1 listens on its control socket only once the station it started is healthy (launcher/supervise.mjs):
    // with the bootstrap there, not-supervised is a launcher still starting.
    const launcherStarting = last?.state === 'unsupported' && last.reason === 'not-supervised' && fileThere(bootstrap);
    if (last && !launcherStarting && (last.enabled === false || !reconnectingStates.has(last.state))) return false;
    if (!reconnectRead || (reconnectRead.done && now() - reconnectRead.at >= reconnectReadMs)) {
      const read = { at: now(), done: false };
      reconnectRead = read;
      void view(true).catch(error => console.error(`[remote] 读取对外访问状态失败：${messageOf(error)}`))
        .finally(() => { read.done = true; });
    }
    return true;
  }

  // The remote origin from the start (a station replaced by a Bundle switch answers the tailnet at once), then kept
  // current without a page asking: a key that expired or a serve that went away clears it.
  const refresh = () => { if (!closing.signal.aborted) void view().catch(error => console.error(`[remote] 读取对外访问状态失败：${messageOf(error)}`)); };
  refresh();
  const timer = refreshMs > 0 ? setInterval(refresh, refreshMs) : undefined;
  timer?.unref();

  async function close(): Promise<void> {
    closing.abort();
    clearInterval(timer);
    job?.abort.abort();
    await Promise.allSettled([job?.done, quick, latestRead]);
  }

  // A self-heal of serve may wait on Tailscale's HTTPS enable link for long; it does not hold off a host update.
  return { handle, view, act, close, reconnecting, get busy() { return (job !== undefined && job.purpose !== 'heal') || quick !== undefined; } };
}
