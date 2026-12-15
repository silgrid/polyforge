// The host's own userspace Tailscale node: the shared node logic (startup arguments, login, Serve and the
// status/health parsing) as pure functions over an injected CLI call. The local host's app, which owns the
// services, is the consumer; the CLI call carries the socket, so no host state lives here.

import { lstatSync } from 'node:fs';
import { join } from 'node:path';

/** userspace tailscaled 的全部启动参数（含 --tun/--statedir/--socket/--port/--no-logs-no-support）。 */
export function tailscaledArgs(state: string): string[] {
  return ['--tun=userspace-networking', `--statedir=${join(state, 'tailscale')}`, `--socket=${tailscaleSocket(state)}`,
    '--port=0', '--no-logs-no-support'];
}

export function tailscaleSocket(state: string): string {
  return join(state, 'tailscale', 'tailscaled.sock');
}

export function tailscaleCliPath(installRoot: string): string {
  return join(installRoot, 'current', 'tailscale', 'tailscale');
}

/** 一次 tailscale CLI 调用（调用方已带 --socket）；测试注入替身。 */
export type TailscaleCli = (args: readonly string[], timeoutMs?: number) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const parse = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** `status --json` 的解析：BackendState 缺了答不出就是 undefined；其余字段缺省为空。 */
export function parseTailscaleStatus(stdout: string):
  { backendState: string; authURL: string; dnsName: string; certDomains: readonly string[] } | undefined {
  const info = object(parse(stdout));
  if (typeof info.BackendState !== 'string') return undefined;
  const self = object(info.Self);
  return {
    backendState: info.BackendState,
    authURL: typeof info.AuthURL === 'string' ? info.AuthURL : '',
    dnsName: typeof self.DNSName === 'string' ? self.DNSName as string : '',
    certDomains: Array.isArray(info.CertDomains) && info.CertDomains.every(value => typeof value === 'string') ?
      info.CertDomains as string[] : [],
  };
}

export type TailscaleOpErrorCode = 'login-timeout' | 'login-failed' | 'not-ready' | 'https-unavailable' |
  'serve-status-failed' | 'port-conflict' | 'serve-failed';

export class TailscaleOpError extends Error {
  readonly code: TailscaleOpErrorCode;
  constructor(code: TailscaleOpErrorCode) {
    super(code);
    this.code = code;
  }
}

const regular = (path: string) => { try { return lstatSync(path).isFile(); } catch { return false; } };

/** 登录到 Running：authkey 路径（读后删由调用方）或 AuthURL 轮询（note 回调收 "auth-url=<url>"）。 */
export async function tailscaleLogin(cli: TailscaleCli, opts: {
  hostname?: string; authKeyFile?: string; note: (detail: string) => void;
  now(): number; sleep(ms: number): Promise<void>; timeoutMs?: number;   // 缺省 600_000
}): Promise<void> {
  const hostname = opts.hostname ? ['--hostname', opts.hostname] : [];
  const keyFile = opts.authKeyFile;
  // The key file is the caller's to remove: a resume that finds it gone takes the login-link path below.
  if (keyFile !== undefined && regular(keyFile)) {
    const r = await cli(['up', ...hostname, `--auth-key=file:${keyFile}`, '--timeout=60s'], 90_000);
    if (r.code) throw new TailscaleOpError('login-failed');
    return;
  }
  await cli(['up', ...hostname, '--timeout=2s'], 10_000);
  const deadline = opts.now() + (opts.timeoutMs ?? 600_000);
  let seen = '';
  for (;;) {
    const status = await cli(['status', '--json']);
    const info = !status.code ? parseTailscaleStatus(status.stdout) : undefined;
    if (info?.backendState === 'Running') return;
    if (info && info.authURL && info.authURL !== seen) { seen = info.authURL; opts.note(`auth-url=${info.authURL}`); }
    if (opts.now() >= deadline) throw new TailscaleOpError('login-timeout');
    await opts.sleep(2_000);
  }
}

/** Running 且 DNSName 是 *.ts.net 且 CertDomains 含它 → 归一化名（去尾点）；否则 undefined。 */
export async function tailscaleDnsName(cli: TailscaleCli): Promise<string | undefined> {
  const status = await cli(['status', '--json']);
  const info = !status.code ? parseTailscaleStatus(status.stdout) : undefined;
  if (!info || info.backendState !== 'Running') return undefined;
  if (!/^(?:[a-z0-9-]+\.){2,}ts\.net\.?$/.test(info.dnsName)) return undefined;
  const dns = info.dnsName.replace(/\.$/, '');
  return info.certDomains.includes(dns) ? dns : undefined;
}

/** 检查并补齐 443→port、8443→port+1 的 Serve 映射（冲突/未开证书按 TailscaleOpError 码拒绝）。 */
export async function applyTailscaleServe(cli: TailscaleCli, opts: { port: number; dns: string }): Promise<void> {
  const { dns, port } = opts;
  const status = await cli(['serve', 'status', '--json']);
  const config = parse(status.stdout);
  if (status.code || !config || typeof config !== 'object' || Array.isArray(config)) throw new TailscaleOpError('serve-status-failed');
  const { TCP, Web, AllowFunnel } = object(config);
  const pending: [number, string][] = [];
  for (const [external, local] of [[443, port], [8443, port + 1]] as const) {
    const target = `http://127.0.0.1:${local}`, hostPort = `${dns}:${external}`;
    const existing = Object.entries(object(Web)).filter(([key]) => key.endsWith(`:${external}`));
    const portConfig = object(TCP)[String(external)];
    if (existing.length === 0 && portConfig === undefined) { pending.push([external, target]); continue; }
    const handlers = object(object(existing[0]?.[1]).Handlers);
    if (existing.length !== 1 || existing[0][0] !== hostPort || object(portConfig).HTTPS !== true ||
        Object.keys(handlers).length !== 1 || object(handlers['/']).Proxy !== target || object(AllowFunnel)[hostPort]) throw new TailscaleOpError('port-conflict');
  }
  for (const [external, target] of pending) {
    if ((await cli(['serve', '--bg', `--https=${external}`, target])).code) throw new TailscaleOpError('serve-failed');
  }
}

export type TailscaleHealth = 'unavailable' | 'signed-out' | 'not-running' | 'no-certificate' |
  'serve-unavailable' | 'serve-not-ready' | 'serving';

const normalizeDns = (value: string) => value.toLowerCase().replace(/\.$/, '');

/** 健康探测：'missing' 不复活 —— CLI 不在或答不上来都只是不可读（unavailable）。 */
export async function tailscaleHealth(cli: TailscaleCli, opts: { port: number }): Promise<TailscaleHealth> {
  const status = await cli(['status', '--json', '--peers=false']);
  const info = !status.code ? parseTailscaleStatus(status.stdout) : undefined;
  if (!info) return 'unavailable';
  if (info.backendState === 'NeedsLogin') return 'signed-out';
  if (info.backendState === 'Stopped' || info.backendState === 'Starting' || info.backendState === 'NeedsMachineAuth') return 'not-running';
  if (info.backendState !== 'Running' || !info.dnsName) return 'unavailable';
  const dns = normalizeDns(info.dnsName);
  if (!info.certDomains.some(value => normalizeDns(value) === dns)) return 'no-certificate';
  const serve = await cli(['serve', 'status', '--json']);
  if (serve.code) return 'serve-unavailable';
  // Serve answers the literal null while nothing is set: that is configured-but-empty, not unreadable.
  if (serve.stdout.trim() === 'null') return 'serve-not-ready';
  const parsed = parse(serve.stdout);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'serve-unavailable';
  const doc = parsed as Record<string, unknown>;
  const proxies = (external: number) => object(object(object(object(doc.Web)?.[`${dns}:${external}`])?.Handlers)?.['/'])?.Proxy;
  return proxies(443) === `http://127.0.0.1:${opts.port}` && proxies(8443) === `http://127.0.0.1:${opts.port + 1}` ?
    'serving' : 'serve-not-ready';
}
