import { compareHostVersions, parseHostVersion } from '@polyforge/shared';
import { keyIssue, nameIssue } from './workstation-install.ts';
import { isRecord } from './wire.ts';

const installDir = '/opt/polyforge';
const stateDir = '/var/lib/polyforge/station';
const releases = `${installDir}/releases`;
const hostDir = `${stateDir}/host`;
export const NATIVE_MIN_HOST = '0.3.0-rc.5';
const containerLast = '0.3.0-rc.4.dev.5';
export class NativeClientError extends Error {}

export type NativeCheck = { id: string; status: 'pass' | 'warn' | 'fail'; message: string };
export type NativePreflight = { checks: NativeCheck[]; versions: string[]; previous?: NativePrevious };
export type OrdinaryNativeAccount = { user: string; uid: string; home: string };
export type NativePrevious = { version: string; current: string; snapshot: string };
export type NativeStart = { kind: 'install' | 'upgrade'; version: string } | { kind: 'rollback'; previous: NativePrevious };
type ReleaseSource = { type: 'dev' | 'channel'; sha256: string };
type DevSource = { type: 'dev'; sha256: string };
type PreparedRelease = { releaseDir: string; releaseSource: DevSource; platform: NativePlatform; minClient: string };
type NativeUpgradeObservation = { currentSource: ReleaseSource; history: string };
type UpgradePreparation = {
  live(): boolean;
  observe(current: string, candidate?: PreparedRelease): Promise<NativeUpgradeObservation>;
};
export type RootUpgradeProof = Readonly<{
  version: string; current: string; currentSource: Readonly<ReleaseSource>; source: Readonly<DevSource>;
  history: string; platform: NativePlatform; minClient: string;
}>;

function requireLive(live: () => boolean) {
  if (!live()) throw new NativeClientError('原生主机会话已失效。');
}
export type NativeOp = { id: string; releaseDir: string; releaseSource: ReleaseSource; client: string } & (
  { to: string } & ({ kind: 'install'; remote: true } | { kind: 'upgrade' } | { kind: 'rollback'; snapshot: string; targetSource: ReleaseSource }) |
  { kind: 'uninstall'; from: string }
);
export type NativeRequestTarget = { id: string; attempt: number };
export type NativeRequestAction = 'force' | 'cancel';
type NativePlatform = 'linux/amd64' | 'linux/arm64';
export type NativeProgress = {
  status: 'waiting' | 'running' | 'committed' | 'rolled-back' | 'failed' | 'stuck' | 'blocked';
  reason?: string;
  events: { step: string; ev: string; detail?: string; code?: string }[];
  requestTarget?: NativeRequestTarget;
  retrySetup?: true;
  retryOperation?: true;
};
export type NativeRecovery = { id: string; step: string; attempt: number; attempts: number };
export type NativeIntent = { op: NativeOp; recovery?: NativeRecovery; ordinaryUninstallUid?: string };
export type NativeDeps = {
  exec(argv: readonly string[], stdin: string | null): Promise<{ code: number; stdout: string; stderr: string }>;
  prepare(dir: string, artifact: { version: string; platform: NativePlatform; sha256: string; source: { type: 'dev'; path: string } },
    verifyBytes?: 'verify-dev-bytes'): Promise<string>;
  start(op: NativeOp, beforeDispatch?: () => void): Promise<void>;
  poll(dir: string, op: NativeOp, recovery?: NativeRecovery): Promise<NativeProgress & { resume?: { run(): Promise<void>; recovery: NativeRecovery } }>;
  readIntent(): Promise<NativeIntent | null>;
  writeIntent(intent: NativeIntent): Promise<void>;
  restoreUndispatchedIntent?(op: NativeOp, previous: NativeIntent | null): Promise<void>;
  inspectUninstall?(): Promise<{ version: string; source: ReleaseSource } | undefined>;
  verifyUninstall?(op: Extract<NativeOp, { kind: 'uninstall' }>): Promise<void>;
  request?(hostDir: string, op: NativeOp, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
  newId(): string;
  localTailnet(): Promise<string | undefined>;
  ping(host: string): Promise<boolean | undefined>;
  version(origin: string): Promise<unknown>;
  open(origin: string, name: string, key: string): Promise<void>;
  clientVersion: string;
  minHost: string;
};

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

const normalizeDns = (value: string) => value.toLowerCase().replace(/\.$/, '');
export function tailnetName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const name = normalizeDns(value);
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/.test(name)) return name;
}

function originFromStatus(status: unknown, tailnet: string | undefined): string | undefined {
  if (!tailnet || !isRecord(status) || status.BackendState !== 'Running' || !isRecord(status.Self) ||
      typeof status.Self.DNSName !== 'string' || !Array.isArray(status.CertDomains)) return;
  const name = normalizeDns(status.Self.DNSName);
  const dot = name.indexOf('.');
  if (dot < 1 || name.slice(dot + 1) !== tailnet || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name.slice(0, dot)) ||
      !status.CertDomains.some(value => typeof value === 'string' && normalizeDns(value) === name)) return;
  return `https://${name}`;
}

function serveAvailable(config: unknown, hostname: string): boolean {
  if (!isRecord(config) || config.Foreground && (!isRecord(config.Foreground) || Object.keys(config.Foreground).length)) return false;
  const { TCP = {}, Web = {}, AllowFunnel = {} } = config;
  if (!isRecord(TCP) || !isRecord(Web) || !isRecord(AllowFunnel)) return false;
  return [[443, 30141], [8443, 30142]].every(([port, target]) => {
    const key = `${hostname}:${port}`;
    const listeners = Object.keys(Web).filter(name => name.endsWith(`:${port}`));
    if (Object.entries(AllowFunnel).some(([name, enabled]) => enabled && name.endsWith(`:${port}`))) return false;
    const tcp = TCP[port];
    if (tcp === undefined) return listeners.length === 0;
    const web = Web[key];
    if (listeners.length !== 1 || !isRecord(tcp) || tcp.HTTPS !== true || !isRecord(web) || !isRecord(web.Handlers)) return false;
    const handler = web.Handlers['/'];
    return Object.keys(web.Handlers).length === 1 && isRecord(handler) && handler.Proxy === `http://127.0.0.1:${target}`;
  });
}

export function nativeStart(value: unknown): NativeStart | undefined {
  if (!isRecord(value)) return;
  if ((value.kind === 'install' || value.kind === 'upgrade') && typeof value.version === 'string' && parseHostVersion(value.version)?.local) {
    return { kind: value.kind, version: value.version };
  }
  if (value.kind === 'rollback') {
    const previous = nativePrevious(value.previous);
    if (previous) return { kind: 'rollback', previous };
  }
}

function nativePrevious(value: unknown): NativePrevious | undefined {
  if (!isRecord(value)) return;
  const { version, current, snapshot } = value;
  if (typeof version !== 'string' || !parseHostVersion(version) || typeof current !== 'string' || !parseHostVersion(current) || current === version ||
      typeof snapshot !== 'string' || (!/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,199}$/.test(snapshot) || snapshot.endsWith('.partial'))) return;
  return { version, current, snapshot };
}

// A root operation cannot use a bundle or checksum replaceable by another account.
const rootArtifactCheck = 'check() { p=$1; while :; do ' +
  '[ ! -L "$p" ] && m=$(stat -c %u:%a -- "$p") || exit 1; ' +
  '[ "${m%%:*}" = 0 ] && [ "$((0${m#*:} & 022))" = 0 ] || exit 1; ' +
  '[ "$p" = / ] && break; p=${p%/*}; p=${p:-/}; done; }; ' +
  'for file in "$1" "$2"; do [ -f "$file" ] || exit 1; check "$file"; done; ' +
  'for dir in /opt "$3" "$3/releases" "$3/releases/.dl"; do ' +
  '[ ! -L "$dir" ] || exit 1; if [ -e "$dir" ]; then [ -d "$dir" ] || exit 1; check "$dir"; fi; done';

function releaseSource(meta: unknown): ReleaseSource | undefined {
  if (!isRecord(meta) || !isRecord(meta.source)) return;
  const { type, sha256 } = meta.source;
  if ((type === 'dev' || type === 'channel') && typeof sha256 === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(sha256)) return { type, sha256 };
}

const stationService = ['systemctl', 'show', '--property=LoadState,User', '--', 'polyforge-station.service'];
type Probe = Awaited<ReturnType<NativeDeps['exec']>>;
const isRoot = (reply: Probe) => reply.code === 0 && !reply.stderr && reply.stdout.trim() === '0';
function stationOwner(unit: Probe) {
  const owner = /^User=(.*)$/m.exec(unit.stdout)?.[1];
  const loaded = /^LoadState=(.*)$/m.exec(unit.stdout)?.[1];
  const own = unit.code === 0 && !unit.stderr && loaded === 'loaded' && (owner === '' || owner === 'root' || owner === '0');
  return { loaded, own };
}
const failed = (checks: NativeCheck[]) => checks.some(row => row.status === 'fail');

/** Accepts a transport already authenticated with the desktop's known_hosts. No lifecycle steps run here. */
export class NativeRemote {
  private readonly deps: NativeDeps;
  private readonly account?: OrdinaryNativeAccount;

  constructor(deps: NativeDeps, account?: OrdinaryNativeAccount) {
    this.deps = deps;
    this.account = account;
  }

  private get installDir() { return this.account ? `${this.account.home}/.local/lib/polyforge` : installDir; }
  private get stateDir() { return this.account ? `${this.account.home}/.local/state/polyforge/station` : stateDir; }
  private get releases() { return `${this.installDir}/releases`; }
  private get hostDir() { return `${this.stateDir}/host`; }

  private async output(...argv: string[]): Promise<string | undefined> {
    const result = await this.deps.exec(argv, null);
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  private async origin(): Promise<string | undefined> {
    const [remote, local] = await Promise.all([this.output('tailscale', 'status', '--json'), this.deps.localTailnet()]);
    return originFromStatus(json(remote ?? ''), tailnetName(local));
  }

  private async catalog(platform: NativePlatform) {
    const arch = platform.split('/')[1];
    const passwd = this.account ? undefined : (await this.output('getent', 'passwd', '0'))?.split(':');
    const home = this.account?.home ?? passwd?.[5];
    if ((!this.account && passwd?.[2] !== '0') || !home || !/^\/(?:[\w.-]+\/)*[\w.-]+$/.test(home) || home.split('/').some(part => part === '.' || part === '..')) return [];
    const dir = `${home}/.polyforge/dev-builds/host`;
    const suffix = `-linux-${arch}.tar`;
    const list = await this.output('find', dir, '-maxdepth', '1', '-type', 'f', '-name', `polyforge-host-*${suffix}`, '-printf', '%f\\n');
    return [...new Set((list ?? '').split('\n'))].flatMap(file => {
      const version = file.slice('polyforge-host-'.length, -suffix.length);
      return file.startsWith('polyforge-host-') && file.endsWith(suffix) && parseHostVersion(version)?.local
        ? [{ version, platform, path: `${dir}/${file}`, file }] : [];
    }).sort((a, b) => compareHostVersions(b.version, a.version));
  }

  private async previous(): Promise<NativePrevious | undefined> {
    const current = await this.output('readlink', '--', `${this.installDir}/current`);
    if (!current) return;
    const previous = nativePrevious(json(await this.output('cat', '--', `${this.hostDir}/previous.json`) ?? ''));
    if (!previous || current !== `releases/${previous.current}`) return;
    if (await this.output('test', '-f', `${this.stateDir}/aihub/snapshots/${previous.snapshot}/manifest.json`) === undefined) return;
    return previous;
  }

  private async gather(ordinary = this.account) {
    const [machine, account, kernel, glibc, systemd, pid1, unit] = await Promise.all([
      this.output('uname', '-sm'), this.deps.exec(['id', '-u'], null), this.output('uname', '-r'), this.output('getconf', 'GNU_LIBC_VERSION'),
      this.output('systemctl', '--version'), this.output('ps', '-p', '1', '-o', 'comm='), this.deps.exec(stationService, null),
    ]);
    const [origin, serve, ports, disk, tools, git] = await Promise.all([
      this.origin(), this.output('tailscale', 'serve', 'status', '--json'),
      this.output('ss', '-H', '-ltn', 'sport = :30141 or sport = :30142 or sport = :8420'),
      this.output('df', '-Pk', '--', ordinary?.home ?? '/opt', '/var/lib'),
      this.output('sh', '-c', this.account ? 'for tool in tar sha256sum setsid nohup; do command -v "$tool" >/dev/null || exit 1; done' :
        ordinary ? 'for tool in tar sha256sum sudo python3 setsid nohup; do command -v "$tool" >/dev/null || exit 1; done' :
        'for tool in curl tar sha256sum systemd-run; do command -v "$tool" >/dev/null || exit 1; done'), this.output('git', '--version'),
    ]);
    const platform = machine === 'Linux x86_64' ? 'linux/amd64' : machine === 'Linux aarch64' ? 'linux/arm64' : undefined;
    const checks: NativeCheck[] = [];
    const check = (id: string, ok: unknown, yes: string, no: string, severity: 'warn' | 'fail' = 'fail') =>
      checks.push({ id, status: ok ? 'pass' : severity, message: ok ? yes : no });
    const libc = /^glibc (\d+)\.(\d+)$/.exec(glibc ?? '');
    const station = stationOwner(unit);
    const { loaded } = station;
    const own = ordinary ? unit.code === 0 && !unit.stderr && loaded === 'loaded' && /^User=(.*)$/m.exec(unit.stdout)?.[1] === ordinary.user : station.own;
    const root = isRoot(account);
    const diskRows = disk?.split('\n').slice(1);
    check('linux', platform, platform ?? '', '仅支持 Linux amd64 或 arm64。');
    if (ordinary) check('account', !root && account.code === 0 && !account.stderr && account.stdout.trim() === ordinary.uid,
      `SSH 已以 ${ordinary.user} 登录。`, '无法确认普通账户。');
    else check('root', root, 'SSH 已以 root 登录。', '此入口暂只支持 root；不会从普通账户提权。');
    check('systemd', systemd?.startsWith('systemd ') && pid1 === 'systemd', 'systemd 已运行。', '需要以 systemd 启动；WSL2 请开启 [boot] systemd=true。');
    if (/microsoft/i.test(kernel ?? '')) {
      const wsl = await this.output('cat', '--', '/etc/wsl.conf');
      const boot = /(?:^|\n)\s*\[boot\]\s*\n([^]*?)(?=\n\s*\[|$)/i.exec(wsl ?? '')?.[1];
      check('wsl', /^\s*systemd\s*=\s*true\s*(?:[#;].*)?$/im.test(boot ?? ''), 'WSL2 已启用 systemd。', '请在 /etc/wsl.conf 的 [boot] 段开启 systemd=true 后重启 WSL2。');
    }
    check('glibc', libc && (+libc[1] > 2 || +libc[1] === 2 && +libc[2] >= 28), 'glibc 满足要求。', '需要 glibc 2.28 或更新版本，不支持 musl。');
    check('tools', tools !== undefined, '安装工具齐全。', this.account ? '请安装 tar、sha256sum、setsid 和 nohup。' : ordinary ? '请安装 tar、sha256sum、sudo、Python 3、setsid 和 nohup。' :
      '请安装 curl、tar、sha256sum 和 systemd-run。');
    check('git', git, 'Git 已安装。', '建议安装 Git。', 'warn');
    check('tailscale', origin, origin ?? '', '请在客户端和主机加入同一 Tailscale 网络并开启 HTTPS 证书：https://tailscale.com/kb/1153/enabling-https');
    check('serve', origin && serveAvailable(json(serve ?? ''), new URL(origin).hostname), 'Serve 443/8443 可用。', '无法确认 Serve 443/8443 可用；请检查现有映射，客户端不会改动其他服务。');
    check('owner', own || (!this.account && loaded === 'not-found'), '没有其他账户的主机单元。', '无法核实主机单元归属，或主机由其他账户安装。');
    check('ports', ports !== undefined && (ports === '' || own), '已检查 30141、30142、8420。', '请确认 30141、30142 和 8420 未被占用，并安装 iproute2。');
    check('disk', diskRows?.length === 2 && diskRows.every(line => Number(line.trim().split(/\s+/)[3]) >= 1024 * 1024), '安装与状态磁盘各有至少 1 GiB 空间。',
      ordinary ? '请在账户主目录和 /var/lib 所在磁盘各预留至少 1 GiB。' : '请在 /opt 和 /var/lib 所在磁盘各预留至少 1 GiB。');
    if (this.account) {
      const killUser = await this.output('/usr/bin/busctl', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1',
        'org.freedesktop.login1.Manager', 'KillUserProcesses');
      check('detach', killUser === 'b false', '断开 SSH 后保留主机操作。', '不能确认 SSH 退出后保留普通账户进程。');
    }
    const current = this.account && own ? await this.currentVersion() : undefined;
    const artifacts = platform && ((root && !ordinary) || current) ? await this.catalog(platform) : [];
    return { checks, artifacts: current ? artifacts.filter(item => compareHostVersions(item.version, current) > 0) : artifacts,
      previous: root || current ? await this.previous() : undefined, own };
  }

  async preflight(ordinary?: OrdinaryNativeAccount): Promise<NativePreflight> {
    const { checks, artifacts, previous } = await this.gather(ordinary);
    return { checks, versions: artifacts.map(item => item.version), ...(previous && { previous }) };
  }

  async uninstallVersion(): Promise<string | null> {
    return (await this.deps.inspectUninstall?.())?.version ?? null;
  }

  private async requireIdle() {
    const saved = await this.deps.readIntent();
    if (saved) {
      const progress = await this.deps.poll(this.hostDir, saved.op, saved.recovery);
      if (!['committed', 'rolled-back', 'failed'].includes(progress.status) || progress.resume) {
        throw new NativeClientError('上一次操作尚未结束；请先查看进度。');
      }
    }
    return saved;
  }

  async uninstall(version: string, confirm: (version: string) => Promise<boolean>): Promise<boolean> {
    await this.requireIdle();
    const release = await this.deps.inspectUninstall?.();
    if (!release || release.version !== version || !this.deps.verifyUninstall) {
      throw new NativeClientError('当前原生安装不支持卸载、已变更，或固定留档位置已占用；请重新预检。');
    }
    if (!await confirm(release.version)) return false;
    const op = { id: this.deps.newId(), kind: 'uninstall', from: release.version, client: 'desktop',
      releaseDir: `${releases}/${release.version}`, releaseSource: release.source } as const;
    await this.deps.verifyUninstall(op);
    await this.launch(op);
    return true;
  }

  async sendRequest(target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean> {
    const intent = await this.deps.readIntent();
    if (!intent || intent.op.id !== target.id || !this.deps.request) return false;
    return this.deps.request(this.hostDir, intent.op, target, action);
  }

  private async currentVersion() {
    const r = await this.deps.exec(['readlink', '--', `${this.installDir}/current`], null);
    const current = r.code === 0 && !r.stderr ? /^releases\/([^\r\n]+)\n?(?![\s\S])/.exec(r.stdout)?.[1] : undefined;
    return current && parseHostVersion(current) ? current : undefined;
  }

  private async selectDev(version: string, live?: () => boolean) {
    const { checks, artifacts, own } = await this.gather();
    if (live) requireLive(live);
    if (failed(checks) || (live && !own)) throw new NativeClientError('主机预检未通过，请重新检查。');
    const artifact = artifacts.find(item => item.version === version);
    if (!artifact) throw new NativeClientError('找不到选定的开发版，请重新检查。');
    return artifact;
  }

  private async devDigest(artifact: { path: string; file: string }) {
    const sidecar = `${artifact.path}.sha256`;
    if (!this.account && await this.output('sh', '-c', rootArtifactCheck, 'check-dev-artifact', artifact.path, sidecar, installDir) === undefined) {
      throw new NativeClientError('开发包与校验文件必须由 root 掌控，且路径不得含符号链接或其他用户可写目录。');
    }
    const digest = await this.output('cat', '--', sidecar);
    const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/.exec(digest ?? '');
    if (!match || match[2] && match[2] !== artifact.file) throw new NativeClientError('开发版的 SHA-256 文件不存在或格式无效。');
    return match[1].toLowerCase();
  }

  private async prepareDev(input: { kind: 'install' | 'upgrade'; version: string }, policy?: UpgradePreparation) {
    const live = () => { if (policy) requireLive(policy.live); };
    const to = input.version;
    const artifact = await this.selectDev(to, policy?.live);
    const from = input.kind === 'upgrade' ? await this.currentVersion() : undefined;
    if (input.kind === 'upgrade' && (!from || compareHostVersions(to, from) <= 0)) {
      throw new NativeClientError('升级需要一个比当前版本更新的开发版。');
    }
    const before = policy && from ? await policy.observe(from) : undefined;
    live();
    const sha256 = await this.devDigest(artifact);
    live();
    const releaseDir = await this.deps.prepare(this.releases, { version: to, platform: artifact.platform, sha256, source: { type: 'dev', path: artifact.path } },
      policy ? 'verify-dev-bytes' : undefined);
    live();
    if (releaseDir !== `${this.releases}/${to}`) throw new NativeClientError('包准备结果与选定版本不符。');
    const meta = json(await this.output('cat', '--', `${releaseDir}/.release.json`) ?? '');
    this.checkCompatibility(meta, to);
    const source = releaseSource(meta);
    if (source?.type !== 'dev' || source.sha256 !== sha256) throw new NativeClientError('安装记录与开发包摘要不符。');
    const prepared = { releaseDir, releaseSource: { type: source.type, sha256 } };
    let proof: RootUpgradeProof | undefined;
    if (policy && from && before) {
      if (!isRecord(meta) || typeof meta.minClient !== 'string') throw new NativeClientError('无法确认原生主机的版本声明。');
      proof = { version: to, current: from, ...before, source: prepared.releaseSource, platform: artifact.platform, minClient: meta.minClient };
      await this.recheckUpgrade(proof, policy);
    }
    return { to, ...prepared, proof };
  }

  private async recheckUpgrade(proof: RootUpgradeProof, policy: UpgradePreparation) {
    const saved = await this.requireIdle();
    requireLive(policy.live);
    const [uid, unit] = await Promise.all([this.deps.exec(['id', '-u'], null), this.deps.exec(stationService, null)]);
    requireLive(policy.live);
    if (!isRoot(uid) || !stationOwner(unit).own) throw new NativeClientError('当前安装或账户已变更。');
    const after = await policy.observe(proof.current, { releaseDir: `${releases}/${proof.version}`, releaseSource: proof.source,
      platform: proof.platform, minClient: proof.minClient });
    const current = await this.currentVersion();
    requireLive(policy.live);
    if (current !== proof.current || proof.history !== after.history || proof.currentSource.type !== after.currentSource.type ||
        proof.currentSource.sha256 !== after.currentSource.sha256) throw new NativeClientError('当前安装或操作记录已变更。');
    return saved;
  }

  /** The desktop controller must retain the proof and the same authorized login. */
  async prepareUpgrade(version: string, policy: UpgradePreparation): Promise<RootUpgradeProof> {
    requireLive(policy.live);
    if (!parseHostVersion(version)?.local) throw new NativeClientError('只可准备选定的开发版。');
    await this.requireIdle();
    requireLive(policy.live);
    const { proof } = await this.prepareDev({ kind: 'upgrade', version }, policy);
    if (!proof) throw new NativeClientError('无法确认当前原生安装。');
    return proof;
  }

  /** Main-only: the controller calls this after consuming the handle and obtaining desktop confirmation. */
  async activatePreparedUpgrade(proof: RootUpgradeProof, policy: UpgradePreparation): Promise<void> {
    const live = () => requireLive(policy.live);
    live();
    const artifact = await this.selectDev(proof.version, policy.live);
    const digest = await this.devDigest(artifact);
    live();
    if (artifact.platform !== proof.platform || digest !== proof.source.sha256) throw new NativeClientError('已准备的开发包已变更。');
    // Activation must not restage a release that disappeared or was replaced during confirmation.
    const bytes = await this.deps.exec(['sha256sum', '--', artifact.path], null);
    if (bytes.code !== 0 || bytes.stderr || bytes.stdout !== `${digest}  ${artifact.path}\n`) {
      throw new NativeClientError('无法复核已准备的开发包摘要。');
    }
    this.checkCompatibility({ version: proof.version, minClient: proof.minClient }, proof.version);
    const previous = await this.recheckUpgrade(proof, policy);
    live();
    const op = { id: this.deps.newId(), client: 'desktop', kind: 'upgrade', to: proof.version,
      releaseDir: `${releases}/${proof.version}`, releaseSource: proof.source } as const;
    let dispatched = false;
    try {
      await this.deps.writeIntent({ op });
      live();
      await this.deps.start(op, () => { live(); dispatched = true; });
    } catch (error) {
      if (!dispatched) await this.deps.restoreUndispatchedIntent?.(op, previous);
      throw error;
    }
  }

  async start(input: NativeStart, confirm?: () => Promise<boolean>): Promise<boolean> {
    await this.requireIdle();
    if (this.account && input.kind === 'install') throw new NativeClientError('此入口仅用于升级和回滚。');
    let op: NativeOp;
    const identity = { id: this.deps.newId(), client: 'desktop' };
    if (input.kind === 'rollback') {
      if (this.account ? failed((await this.gather()).checks) : await this.output('id', '-u') !== '0') {
        throw new NativeClientError(this.account ? '主机预检未通过，请重新检查。' : '需要 root SSH 登录。');
      }
      const previous = await this.previous();
      if (!previous || previous.version !== input.previous.version || previous.current !== input.previous.current || previous.snapshot !== input.previous.snapshot) {
        throw new NativeClientError('上一个版本的快照不存在或已变更，请重新检查。');
      }
      const releaseDir = `${this.releases}/${previous.current}`;
      const [currentMeta, targetMeta] = await Promise.all([previous.current, previous.version].map(async version =>
        json(await this.output('cat', '--', `${this.releases}/${version}/.release.json`) ?? '')));
      const currentSource = releaseSource(currentMeta), targetSource = releaseSource(targetMeta);
      if (!isRecord(currentMeta) || currentMeta.version !== previous.current || !isRecord(targetMeta) ||
          targetMeta.version !== previous.version || !currentSource || !targetSource) {
        throw new NativeClientError('当前或回滚版本没有可信的安装记录。');
      }
      if (this.account) this.checkCompatibility(targetMeta, previous.version);
      op = { ...identity, kind: 'rollback', to: previous.version, releaseDir, snapshot: previous.snapshot,
        releaseSource: currentSource, targetSource };
    } else {
      if (confirm && !await confirm()) return false;
      const { to, releaseDir, releaseSource } = await this.prepareDev(input);
      const candidate = { ...identity, to, releaseDir, releaseSource };
      op = input.kind === 'install' ? { ...candidate, kind: 'install', remote: true } : { ...candidate, kind: 'upgrade' };
    }
    if (input.kind === 'rollback') {
      if (confirm && !await confirm()) return false;
      if (this.account) {
        const fresh = await this.previous();
        if (!fresh || fresh.snapshot !== input.previous.snapshot || fresh.version !== input.previous.version || fresh.current !== input.previous.current) {
          throw new NativeClientError('上一个版本的快照不存在或已变更，请重新检查。');
        }
      }
    }
    await this.launch(op);
    return true;
  }

  private async launch(op: NativeOp) {
    await this.deps.writeIntent({ op });
    await this.deps.start(op);
  }

  async poll(): Promise<NativeProgress | null> {
    const intent = await this.deps.readIntent();
    if (!intent) return null;
    const { resume, status, events, reason, requestTarget, retryOperation } = await this.deps.poll(this.hostDir, intent.op, intent.recovery);
    if (resume && !this.account) {
      await this.deps.writeIntent({ ...intent, recovery: resume.recovery });
      await resume.run();
    }
    return { status, ...(reason && { reason }), ...(requestTarget && { requestTarget }), ...(retryOperation && { retryOperation }),
      events: events.slice(-40).map(({ step, ev, detail, code }) => ({ step, ev, ...(detail && { detail: detail.slice(0, 400) }),
        ...(code && /^[a-z0-9-]{1,100}$/.test(code) && { code }) })) };
  }

  async retry(confirm: (input: NativeStart) => Promise<boolean>): Promise<boolean> {
    const intent = this.account && await this.deps.readIntent();
    const op = intent && intent.op;
    if (!intent || !op || (op.kind !== 'upgrade' && op.kind !== 'rollback')) return false;
    const input: NativeStart = op.kind === 'upgrade' ? { kind: 'upgrade', version: op.to } :
      { kind: 'rollback', previous: { version: op.to, current: op.releaseDir.split('/').at(-1)!, snapshot: op.snapshot } };
    const canRetry = () => this.deps.poll(this.hostDir, op, intent.recovery);
    if (!(await canRetry()).retryOperation || !await confirm(input)) return false;
    const progress = await canRetry();
    if (!progress.retryOperation) return false;
    if (progress.resume) {
      await this.deps.writeIntent({ ...intent, recovery: progress.resume.recovery });
      await progress.resume.run();
    } else {
      const current = await this.currentVersion();
      if (!current || (op.kind === 'upgrade' && compareHostVersions(op.to, current) <= 0)) return false;
      if (op.kind === 'rollback') {
        const previous = await this.previous();
        if (!previous || previous.version !== op.to || previous.snapshot !== op.snapshot ||
            op.releaseDir !== `${this.releases}/${previous.current}`) return false;
      }
      await this.deps.start(op);
    }
    return true;
  }

  private checkCompatibility(info: unknown, expected?: string): string {
    if (!expected && isRecord(info) && typeof info.version === 'string' && parseHostVersion(info.version) &&
        !Object.hasOwn(info, 'minClient') && compareHostVersions(info.version, containerLast) <= 0) {
      throw new NativeClientError('这是旧容器主机，请按升级指南的手工切换步骤迁到原生主机后再连接。');
    }
    if (!isRecord(info) || typeof info.version !== 'string' || !parseHostVersion(info.version) ||
        typeof info.minClient !== 'string' || !parseHostVersion(info.minClient) || expected && info.version !== expected) {
      throw new NativeClientError('无法确认原生主机的版本声明。');
    }
    if (!parseHostVersion(this.deps.clientVersion)) throw new NativeClientError('无法识别客户端的构建版本。');
    if (compareHostVersions(this.deps.clientVersion, info.minClient) < 0) throw new NativeClientError(`请先更新客户端（需要 ${info.minClient} 或更新版本）。`);
    if (compareHostVersions(info.version, this.deps.minHost) < 0) throw new NativeClientError(`请先升级主机（需要 ${this.deps.minHost} 或更新版本）。`);
    return info.version;
  }

  async connect(name: string, installed?: { hostDir: string; version: string }): Promise<{ origin: string; version: string }> {
    const issue = nameIssue(name, []);
    if (issue) throw new NativeClientError(issue.message);
    const origin = await this.origin();
    if (!origin) throw new NativeClientError('无法确认同一 Tailscale 网络上的 HTTPS 证书域名。');
    let info;
    try { info = await this.deps.version(origin); }
    catch (error) {
      if (error instanceof NativeClientError) throw error;
      if (isRecord(error) && (error.kind === 'tls' || error.kind === 'redirect')) throw new NativeClientError('HTTPS 证书校验失败或收到重定向；未发送主机密钥。');
      const online = await this.deps.ping(new URL(origin).hostname);
      throw new NativeClientError(online === true ? 'Tailscale 节点可达，但主机服务未响应；请查看操作进度。' :
        online === false ? 'Tailscale 网络或机器不可达。' : '无法确认 Tailscale 网络或主机服务是否可达。');
    }
    const version = this.checkCompatibility(info, installed?.version);
    const result = await this.deps.exec(['cat', '--', `${installed?.hostDir ?? hostDir}/host-key`], null);
    const key = result.stdout.replace(/\r?\n$/, '');
    if (result.code !== 0 || keyIssue(key)) throw new NativeClientError('无法读取原生主机密钥。');
    await this.deps.open(origin, name, key);
    return { origin, version };
  }
}
