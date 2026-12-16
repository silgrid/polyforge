import { compareHostVersions, parseHostVersion } from '@polyforge/contract';
import { X509Certificate } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';
import type { HostOpEvent, HostOpState } from '@polyforge/host';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { keyIssue, nameIssue } from './workstation-install.ts';
import { isRecord } from '@polyforge/contract';
import { otherPfProbe, otherPfRunning } from '../main/other-pf.ts';

/** What an install's failure codes tell the user (main classifies, the step list shows); unknown codes show as-is. */
const installDir = '/opt/polyforge';
const stateDir = '/var/lib/polyforge/station';
export const NATIVE_MIN_HOST = '0.3.0-rc.5';
const snapshotName = /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,199}$/;

/** The install candidates a preflight lists, newest first: every dev build of the host's directory and the
 * channel's signed one, each marked with the sentence the grayed card shows when it is below the client's
 * minimum host version (the channel catalogue has already dropped what this client's build cannot manage). */
export function nativeVersionCandidates(minHost: string, dev: readonly string[],
  channel: NativeChannelCandidate | null | undefined): NativeVersionCandidate[] {
  const candidates: NativeVersionCandidate[] = [...new Set(dev)].map(version => ({ version, source: { type: 'dev' as const } }));
  if (channel && !candidates.some(item => item.version === channel.version))
    candidates.push({ version: channel.version, source: { type: 'channel', channel: channel.channel } });
  return candidates.sort((a, b) => compareHostVersions(b.version, a.version))
    .map(item => compareHostVersions(item.version, minHost) < 0
      ? { ...item, incompatible: WORKSTATION_COPY.check.needNewerHost(minHost) } : item);
}
export class NativeClientError extends Error {}

export type NativeCheck = { id: string; status: 'pass' | 'warn' | 'fail'; message: string };
/** An install candidate a preflight lists: its source for the version card and, when this client cannot manage
 * it, the sentence the grayed card shows. */
export type NativeVersionCandidate = {
  version: string;
  source: { type: 'dev' } | { type: 'channel'; channel: 'release' | 'rc' };
  /** The reason this one is below the minimum host version this client can manage; absent = installable. */
  incompatible?: string;
};
export type NativeConnectInfo = {
  version: string;
  /** host.json's origin, never derived from the SSH address. */
  origin: string;
  /** The server's `uname -n`, fallback to origin's hostname when empty. */
  hostname: string;
  /** Which layout the logged-in account sees. */
  owner: 'root' | 'account' | 'other';
  cert?: { fingerprint256: string; validTo?: string };
  /** `clientNeed` is the host's minClient when this client is too old for it; `clientDev` says whether this client is a dev build. */
  incompatible?: { installed: string; minHost: string; clientNeed?: string; clientDev?: boolean };
};
export type NativePreflight = { mode: 'install' | 'connect'; checks: NativeCheck[]; versions: NativeVersionCandidate[]; previous?: NativePrevious; port?: number;
  /** The release the host currently runs: the candidates never list it, but a same-version interruption may resume on it. */
  installed?: string;
  /** The installed release is below this client's minimum host version: shown grayed, no 「连接」. */
  installedIncompatible?: true;
  /** Minimum connection-screen details when mode='connect' (or an installed host was found during a full check). */
  connect?: NativeConnectInfo;
  /** An ordinary account found a root-owned host installation. */
  rootInstall?: true; };
export type OrdinaryNativeAccount = { user: string; uid: string; home: string };
export type NativePrevious = { version: string; current: string; snapshot: string };
export type NativeStart =
  | { kind: 'install'; version: string; address: string; port?: number }
  | { kind: 'upgrade'; version: string }
  | { kind: 'rollback'; previous: NativePrevious };
type ReleaseSource = { type: 'dev' | 'channel'; sha256: string };
/** The newest signed host bundle of the client's channel and the steadier ones that this client can manage. */
export type NativeChannelCandidate = { version: string; sha256: string; url: string; channel: 'release' | 'rc' };
/** What the card shows: a version unpacked on the host, waiting for the user's click. */
export type NativePrepared = { version: string; source: { type: 'dev' } | { type: 'channel'; channel: 'release' | 'rc' } };
type Artifact = { version: string; sha256: string; source: { type: 'dev'; path: string } | { type: 'channel'; url: string } };
export type NativeOp = { id: string; releaseDir: string; releaseSource: ReleaseSource; client: string } & (
  { to: string } & ({ kind: 'install'; address: string; port: number; aihubPort: number } | { kind: 'upgrade' } | { kind: 'rollback'; snapshot: string; targetSource: ReleaseSource }) |
  { from: string } & ({ kind: 'uninstall'; deleteData?: true } | { kind: 'aihub-restore'; snapshot: string } | { kind: 'aihub-delete' | 'aihub-clear' } |
    { kind: 'readdress'; address: string; rotateCert?: true })
);
/** An operation adopted from a dead owner's record: its launch already happened, so the recorded command line
 * (``cmd``, the versioned bundle that must also run its requests) stands in for the launch-only fields. */
export type NativeAdoptedOp = { id: string; kind: HostOpState['kind']; client: string; releaseDir: string;
  cmd: readonly string[]; releaseSource?: ReleaseSource; to?: string; from?: string; deleteData?: true };
export type NativeAihubKind = 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
/** What the uninstall and AIHub controls show; the dangerous ones are enabled only once the user retypes `hostname`. */
export type NativeManage = { version: string | null; hostname: string; snapshots: string[]; origin?: string;
  /** The certificate the station serves, as the access section's expiry line shows it. */
  cert?: { validTo: string } };
export type NativeRequestTarget = { id: string; attempt: number };
export type NativeRequestAction = 'force' | 'cancel';
type NativePlatform = 'linux/amd64' | 'linux/arm64';
export type NativeProgress = {
  status: 'waiting' | 'running' | 'committed' | 'rolled-back' | 'failed' | 'stuck' | 'blocked' | 'expired';
  reason?: string;
  /** The operation this client's own saved record names, so a wizard can tell its install from an earlier visit's
   * finished record: which operation it is, and an install's target version (an adopted progress's retry needs it). */
  op?: { id: string; kind: HostOpState['kind']; to?: string };
  /** The polled operation is a readdress: a committed result moves the saved record, whichever session polls it. */
  readdress?: true;
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
  requestTarget?: NativeRequestTarget;
  /** The operation now holding the host, with its own event log — the busy or interruption card a blocked client shows. */
  busy?: NativeBusyOp;
  /** 中断语义：own 操作已自动续跑（现有 resume 语义），或外来操作的属主已死（busy 卡换中断标题）。 */
  interrupted?: true;
  /** An ordinary uninstall waits for the root uninstall program, run with the account's sudo password. */
  needsSudo?: true;
};
/** The operation host-op.json names, as the busy card shows it (the recorded command line stays in main). */
export type NativeBusyOp = {
  kind: HostOpState['kind'];
  client: string;
  startedAt: string;
  step: string;
  phase: HostOpState['phase'];
  to?: string; from?: string;
  id: string; attempt: number;
  /** 「结束这个操作」只在 running 且未关闭请求时提供。 */
  requestsClosed?: true;
  /** The kill line of the busy card's commands names this process; the client never kills it itself. */
  pid: number;
  /** The version whose bundle recorded the command; the resume offer keys on it, and a foreign one cannot resume. */
  release?: string;
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
};
export type NativeRecovery = { id: string; step: string; attempt: number; attempts: number };
export type NativeIntent = { op: NativeOp | NativeAdoptedOp; recovery?: NativeRecovery; /** When this intent was saved (ISO). */ savedAt?: string };
export type NativeDeps = {
  exec(argv: readonly string[], stdin: string | null): Promise<{ code: number; stdout: string; stderr: string }>;
  prepare(dir: string, artifact: Artifact): Promise<string>;
  /** Rejects when the channel cannot be read; null when it has nothing this client can manage. */
  catalogue(platform: NativePlatform): Promise<NativeChannelCandidate | null>;
  start(op: NativeOp): Promise<void>;
  poll(dir: string, op: NativeOp | NativeAdoptedOp, recovery?: NativeRecovery): Promise<NativeProgress & {
    resume?: { run(): Promise<void>; recovery: NativeRecovery }; afterSudo?(): Promise<void>;
  }>;
  readIntent(): Promise<NativeIntent | null>;
  writeIntent(intent: NativeIntent): Promise<void>;
  /** Deletes the saved intent (terminal / expired / abandoned); missing is fine. */
  clearIntent?(): Promise<void>;
  /** Which records of an operation remain on the host: host-op.json, its event log and the last archive.
   * A waiting intent with no state record and no archive is expired even when its event log alone remains. */
  hostArtifacts?(opId: string): Promise<{ state: boolean; events: boolean; archive: boolean }>;
  /** The operation host-op.json names, probed: busy while its owner lives, an interruption once it does not. */
  activeOp?(hostDir: string): Promise<{ status: 'busy' | 'interrupted'; state: HostOpState; events: HostOpEvent[] } | null>;
  /** Cancels an operation this client never started (the busy card's 「结束这个操作」); false when it is not there. */
  requestActive?(hostDir: string, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
  /** Resumes a dead owner's foreign operation with its recorded command, and answers the intent to keep polling. */
  resumeActive?(hostDir: string): Promise<NativeAdoptedOp | null>;
  /** The station service's last log lines, read-only over SSH; '' when this account cannot read them. */
  stationLog?(): Promise<string>;
  /** Ordinary accounts only: the one sudo call of a first install (system files) and of an uninstall. */
  setup?(archive: string, sha256: string): Promise<void>;
  removeSystem?(): Promise<void>;
  request?(op: NativeOp | NativeAdoptedOp, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
  newId(): string;
  version(origin: string, cert?: string): Promise<unknown>;
  open(origin: string, name: string, key: string, cert?: string, savedId?: string): Promise<void>;
  clientVersion: string;
  minHost: string;
};

function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** A fresh install's listeners: the first free adjacent page pair and AIHub port inside fixed ranges, so busy defaults
 * move instead of failing; a full range fails the check instead of drifting outside it. A port the user named is
 * checked as given and never swapped; the preview listener is always the page port plus one. */
type NativePorts = { port: number; aihubPort: number };

function portHolders(listeners: string): { busy: Set<number>; names: Map<number, string> } {
  const busy = new Set<number>();
  const names = new Map<number, string>();
  for (const line of listeners.split('\n')) {
    const found = /:(\d+)$/.exec(line.trim().split(/\s+/)[3] ?? '')?.[1];
    if (!found) continue;
    busy.add(Number(found));
    // ss names the listening process when it can; root sees every one, an ordinary account only its own.
    const held = [...line.matchAll(/users:\(\("([^"]+)"/g)].map(match => match[1]);
    if (held.length) names.set(Number(found), [...new Set(held)].join('、'));
  }
  return { busy, names };
}

function pickPorts(listeners: string, userPort?: number): NativePorts | { error: string } {
  const { busy, names } = portHolders(listeners);
  let port: number | undefined;
  if (userPort === undefined) {
    for (let candidate = 8443; candidate <= 8500; candidate++) {
      if (!busy.has(candidate) && !busy.has(candidate + 1)) { port = candidate; break; }
    }
  } else {
    const taken = [userPort, userPort + 1].filter(candidate => busy.has(candidate));
    if (taken.length) {
      const held = taken.map(candidate => names.get(candidate) ? `${candidate} 已被 ${names.get(candidate)} 占用` : `${candidate} 已被占用`);
      return { error: `指定的端口对不空闲：${held.join('；')}。不会自动换端口，请释放后重试。` };
    }
    port = userPort;
  }
  let aihubPort: number | undefined;
  if (port !== undefined) for (let candidate = 8420; candidate <= 8459; candidate++) {
    if (!busy.has(candidate) && candidate !== port && candidate !== port + 1) { aihubPort = candidate; break; }
  }
  if (port === undefined || aihubPort === undefined) return { error: userPort === undefined ?
    '8443–8501 内没有相邻的空闲端口对，或 8420–8459 内没有空闲的 AIHub 端口；请释放端口后重试。' :
    `8420–8459 内没有不与 ${userPort}、${userPort + 1} 重叠的空闲 AIHub 端口；请释放端口后重试。` };
  return { port, aihubPort };
}

/** An installed host keeps the ports its own services already listen on; hostop refuses an install port that differs. */
function configuredPorts(config: unknown): { port: number; aihubPort: number } | undefined {
  if (!isRecord(config) || typeof config.port !== 'number') return;
  return { port: config.port, aihubPort: typeof config.aihubPort === 'number' ? config.aihubPort : 8420 };
}

export function nativeStart(value: unknown): NativeStart | undefined {
  if (!isRecord(value)) return;
  if (value.kind === 'upgrade' && typeof value.version === 'string' && parseHostVersion(value.version)) {
    return { kind: 'upgrade', version: value.version };
  }
  if (value.kind === 'install' && typeof value.version === 'string' && parseHostVersion(value.version) &&
      typeof value.address === 'string' && value.address !== '' &&
      (value.port === undefined || typeof value.port === 'number' && Number.isInteger(value.port))) {
    return { kind: 'install', version: value.version, address: value.address,
      ...(value.port !== undefined && { port: value.port }) };
  }
  if (value.kind === 'rollback') {
    const previous = nativePrevious(value.previous);
    if (previous) return { kind: 'rollback', previous };
  }
}

/**
 * The version to offer: the newest of `candidates` (the earlier one on a tie), when it is newer than `current` ('' before
 * the first install). The local Mac host and a remote host's update card both choose this way.
 */
export function pickOffer<T extends { version: string }>(current: string, ...candidates: (T | null | undefined)[]): T | undefined {
  const best = candidates.filter((c): c is T => !!c).sort((a, b) => compareHostVersions(b.version, a.version))[0];
  return best && (!current || compareHostVersions(best.version, current) > 0) ? best : undefined;
}

function nativePrevious(value: unknown): NativePrevious | undefined {
  if (!isRecord(value)) return;
  const { version, current, snapshot } = value;
  if (typeof version !== 'string' || !parseHostVersion(version) || typeof current !== 'string' || !parseHostVersion(current) || current === version ||
      typeof snapshot !== 'string' || (!snapshotName.test(snapshot) || snapshot.endsWith('.partial'))) return;
  return { version, current, snapshot };
}

const platformOf = (machine: string | undefined): NativePlatform | undefined =>
  machine === 'Linux x86_64' ? 'linux/amd64' : machine === 'Linux aarch64' ? 'linux/arm64' : undefined;

function releaseSource(meta: unknown): ReleaseSource | undefined {
  if (!isRecord(meta) || !isRecord(meta.source)) return;
  const { type, sha256 } = meta.source;
  if ((type === 'dev' || type === 'channel') && typeof sha256 === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(sha256)) return { type, sha256 };
}

// Replaces <state>/host/prepared.json atomically, then removes the previous unclicked release unless it is current,
// previous, or named by an operation record (the host keeps at most one prepared version besides those).
const writePrepared = `set -eu
old=$(sed -n 's/^{"v":1,"version":"\\([^"]*\\)".*/\\1/p' "$1/prepared.json" 2>/dev/null || true)
printf '%s\\n' "$2" > "$1/prepared.json.tmp"
mv -f -- "$1/prepared.json.tmp" "$1/prepared.json"
case $old in ''|"$4"|*[!A-Za-z0-9.+-]*) exit 0 ;; esac
[ "$(readlink -- "$3/current" || true)" != "releases/$old" ] || exit 0
! grep -qsF "\\"$old\\"" "$1/previous.json" "$1/host-op.json" "$1/host-op.last.json" || exit 0
rm -rf -- "$3/releases/$old" "$3/releases/.dl/$old.tar"`;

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
export const deletedReason = '已卸载并删除数据；工作空间和主机列表条目保留。';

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

  /** The host's recorded origin (host.json): the address its station answers on; unreadable or invalid fails the connect. */
  private async origin(hostDir = this.hostDir): Promise<string | undefined> {
    const text = await this.output('cat', '--', `${hostDir}/host.json`) ?? '';
    const record = json(text);
    if (!isRecord(record) || typeof record.origin !== 'string' || !/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(record.origin)) return;
    return record.origin;
  }

  /** The certificate its station serves (host/tls/server.crt), in the pinned normalized form; missing or unreadable is none. */
  private async cert(): Promise<string | undefined> {
    return (await this.certParsed())?.pem;
  }

  /** The same certificate as the completion page pins it: parsed once, its parts read separately. */
  private async certParsed(hostDir = this.hostDir) {
    return parseHostCert(await this.output('cat', '--', `${hostDir}/tls/server.crt`) ?? '');
  }

  /** After a readdress committed: the host's origin and certificate as the operation left them, to update the saved record. */
  async readdressed(): Promise<{ origin: string; cert?: string }> {
    const origin = await this.origin();
    if (!origin) throw new NativeClientError('无法读取主机的对外地址。');
    const cert = await this.cert();
    return { origin, ...(cert !== undefined && { cert }) };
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

  private async gather(userPort?: number) {
    const ordinary = this.account;
    const [machine, account, kernel, glibc, systemd, pid1, unit] = await Promise.all([
      this.output('uname', '-sm'), this.deps.exec(['id', '-u'], null), this.output('uname', '-r'), this.output('getconf', 'GNU_LIBC_VERSION'),
      this.output('systemctl', '--version'), this.output('ps', '-p', '1', '-o', 'comm='), this.deps.exec(stationService, null),
    ]);
    const [listeners, hostJson, disk, tools, git, otherPf] = await Promise.all([
      this.output('ss', '-H', '-ltnp'), this.output('cat', '--', `${this.hostDir}/host.json`),
      this.output('df', '-Pk', '--', ordinary?.home ?? '/opt', '/var/lib'),
      this.output('sh', '-c', ordinary ? 'for tool in tar sha256sum sudo setsid nohup openssl; do command -v "$tool" >/dev/null || exit 1; done' :
        'for tool in curl tar sha256sum systemd-run openssl; do command -v "$tool" >/dev/null || exit 1; done'), this.output('git', '--version'),
      this.deps.exec(['sh', '-c', otherPfProbe], null),
    ]);
    const configured = configuredPorts(json(hostJson ?? ''));
    const named = userPort !== undefined && (!Number.isInteger(userPort) || userPort < 1024 || userPort > 65534);
    const picked = configured ?? (listeners === undefined || named ? undefined : pickPorts(listeners, userPort));
    const ports = picked !== undefined && 'port' in picked ? picked : undefined;
    const platform = platformOf(machine);
    const checks: NativeCheck[] = [];
    const check = (id: string, ok: unknown, yes: string, no: string, severity: 'warn' | 'fail' = 'fail') =>
      checks.push({ id, status: ok ? 'pass' : severity, message: ok ? yes : no });
    const libc = /^glibc (\d+)\.(\d+)$/.exec(glibc ?? '');
    const station = stationOwner(unit);
    const { loaded } = station;
    const own = ordinary ? unit.code === 0 && !unit.stderr && loaded === 'loaded' && /^User=(.*)$/m.exec(unit.stdout)?.[1] === ordinary.user : station.own;
    const root = isRoot(account);
    const diskRows = disk?.split('\n').slice(1);
    check('linux', platform, WORKSTATION_COPY.check.linuxPass(platform === 'linux/amd64' ? 'amd64' : 'arm64'), '仅支持 Linux amd64 或 arm64。');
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
    check('tools', tools !== undefined, '安装工具齐全。', ordinary ? '请安装 tar、sha256sum、sudo、setsid、nohup 和 openssl。' :
      '请安装 curl、tar、sha256sum、systemd-run 和 openssl。');
    check('git', git, 'Git 已安装。', '建议安装 Git。', 'warn');
    check('owner', own || loaded === 'not-found', '没有其他账户的主机单元。', '无法核实主机单元归属，或主机由其他账户安装。');
    // A pf of the account's own (an interactive install) runs beside the host's own directories; warn, never block.
    if (otherPfRunning(otherPf.code)) checks.push({ id: 'other-pf-daemon', status: 'warn', message: WORKSTATION_COPY.check.otherPf });
    checks.push(ports
      ? { id: 'ports', status: 'pass', message: `将使用 ${ports.port}、${ports.port + 1}（AIHub ${ports.aihubPort}）。` }
      : { id: 'ports', status: 'fail', message: listeners === undefined ? '请安装 iproute2。' : named ?
        '端口需为 1024–65534 之间的整数。' : (picked as { error: string }).error });
    check('disk', diskRows?.length === 2 && diskRows.every(line => Number(line.trim().split(/\s+/)[3]) >= 1024 * 1024), '安装与状态磁盘各有至少 1 GiB 空间。',
      ordinary ? '请在账户主目录和 /var/lib 所在磁盘各预留至少 1 GiB。' : '请在 /opt 和 /var/lib 所在磁盘各预留至少 1 GiB。');
    if (ordinary) {
      const killUser = await this.output('/usr/bin/busctl', 'get-property', 'org.freedesktop.login1', '/org/freedesktop/login1',
        'org.freedesktop.login1.Manager', 'KillUserProcesses');
      check('detach', killUser === 'b false', '断开 SSH 后保留主机操作。', '不能确认 SSH 退出后保留普通账户进程。');
    }
    const current = (ordinary ? own : root) ? await this.currentVersion() : undefined;
    const usable = platform && (root || ordinary);
    const [artifacts, channel] = usable ? await Promise.all([this.catalog(platform), this.deps.catalogue(platform).catch(() => undefined)]) : [[], null];
    if (usable) check('channel', channel !== undefined, '已读取更新频道。', '暂时连不上频道；仍可安装开发版。', 'warn');
    const newer = (version: string) => !current || compareHostVersions(version, current) > 0;
    return { checks, artifacts: artifacts.filter(item => newer(item.version)), channel: channel && newer(channel.version) ? channel : undefined,
      previous: root || current ? await this.previous() : undefined, ports };
  }

  /** An ordinary account sees a root-owned installation (a resolvable root current or a root station unit). A leftover
   * root host.json from a data-keeping uninstall is not an installation: the root current link is gone with it. */
  private async rootLayoutSeen(): Promise<boolean> {
    if (!this.account) return false;
    if (await this.versionAt(installDir) !== undefined) return true;
    const station = stationOwner(await this.deps.exec(stationService, null));
    return station.loaded === 'loaded' && station.own;
  }

  private async versionAt(installDir: string): Promise<string | undefined> {
    const r = await this.deps.exec(['readlink', '--', `${installDir}/current`], null);
    const current = r.code === 0 && !r.stderr ? /^releases\/([^\r\n]+)\n?(?![\s\S])/.exec(r.stdout)?.[1] : undefined;
    return current && parseHostVersion(current) ? current : undefined;
  }

  private async releaseMinClient(installDir: string, version: string): Promise<string | undefined> {
    const meta = json(await this.output('cat', '--', `${installDir}/releases/${version}/.release.json`) ?? '');
    return isRecord(meta) && meta.version === version && typeof meta.minClient === 'string' ? meta.minClient : undefined;
  }

  private async connectInfo(version: string, installDir: string, hostDir: string, owner: NativeConnectInfo['owner']) {
    const [origin, certPem, hostnameRaw] = await Promise.all([this.origin(hostDir), this.certParsed(hostDir),
      this.output('uname', '-n')]);
    const cert = certPem && { fingerprint256: certPem.fingerprint256, ...certExpiry(certPem.pem) };
    let fallback = '';
    try { fallback = new URL(origin ?? 'https://localhost').hostname; } catch { /* empty */ }
    const hostname = hostnameRaw?.replace(/\r?\n$/, '').trim() || fallback;
    const minClient = await this.releaseMinClient(installDir, version);
    const clientDev = Boolean(parseHostVersion(this.deps.clientVersion)?.local);
    const incompatible = compareHostVersions(version, this.deps.minHost) < 0
      ? { installed: version, minHost: this.deps.minHost }
      : minClient && parseHostVersion(this.deps.clientVersion) && compareHostVersions(this.deps.clientVersion, minClient) < 0
        ? { installed: version, minHost: this.deps.minHost, clientNeed: minClient, clientDev } : undefined;
    return { version, origin: origin ?? '', hostname, owner, ...(cert !== undefined && { cert }),
      ...(incompatible !== undefined && { incompatible }) } satisfies NativeConnectInfo;
  }

  /** mode='connect': only what the connection screen needs; never catalogue, ss, df, git or otherPfProbe. */
  private async connectPreflight(version: string, installDirUsed: string, hostDir: string,
    owner: NativeConnectInfo['owner'], rootInstall: boolean): Promise<NativePreflight> {
    const ordinary = this.account;
    const [machine, account, systemd, pid1, hostJson, keyResult] = await Promise.all([
      this.output('uname', '-sm'), this.deps.exec(['id', '-u'], null), this.output('systemctl', '--version'),
      this.output('ps', '-p', '1', '-o', 'comm='),
      this.output('cat', '--', `${hostDir}/host.json`), this.deps.exec(['cat', '--', `${hostDir}/host-key`], null),
    ]);
    const platform = platformOf(machine);
    const root = isRoot(account);
    const checks: NativeCheck[] = [];
    const check = (id: string, ok: unknown, yes: string, no: string) =>
      checks.push({ id, status: ok ? 'pass' : 'fail', message: ok ? yes : no });
    check('linux', platform, WORKSTATION_COPY.check.linuxPass(platform === 'linux/amd64' ? 'amd64' : 'arm64'), '仅支持 Linux amd64 或 arm64。');
    if (ordinary) check('account', !root && account.code === 0 && !account.stderr && account.stdout.trim() === ordinary.uid,
      `SSH 已以 ${ordinary.user} 登录。`, '无法确认普通账户。');
    else check('root', root, 'SSH 已以 root 登录。', '此入口暂只支持 root；不会从普通账户提权。');
    check('systemd', systemd?.startsWith('systemd ') && pid1 === 'systemd', 'systemd 已运行。', '需要以 systemd 启动；WSL2 请开启 [boot] systemd=true。');
    const record = json(hostJson ?? '');
    const originOk = isRecord(record) && typeof record.origin === 'string' && /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(record.origin);
    const key = keyResult.stdout.replace(/\r?\n$/, '');
    check('host-files', originOk && keyResult.code === 0 && !keyIssue(key), '主机配置、证书和主机密钥可读取。', '无法读取主机的配置、证书或主机密钥。');
    if (ordinary && rootInstall) checks.push({ id: 'root-install', status: 'fail', message: WORKSTATION_COPY.wizard.rootInstallBlocked });
    const connect = await this.connectInfo(version, installDirUsed, hostDir, owner);
    const incompatible = connect.incompatible !== undefined;
    return { mode: 'connect', checks, versions: [], installed: version,
      ...(incompatible && { installedIncompatible: true as const }), connect,
      ...(ordinary && rootInstall && { rootInstall: true as const }) };
  }

  /** The preflight of a fresh install; a port the user named replaces the automatic choice and is never swapped.
   * An installed host without `full` answers only the connection screen's minimal information. */
  async preflight(userPort?: number, options: { full?: boolean } = {}): Promise<NativePreflight> {
    const ordinary = this.account;
    const own = await this.installed();
    const rootSeen = await this.rootLayoutSeen();
    const rootVersion = rootSeen ? await this.versionAt(installDir) : undefined;
    const hostVersion = own?.version ?? rootVersion;
    if (hostVersion && options.full !== true) {
      return this.connectPreflight(hostVersion, own ? this.installDir : installDir, own ? this.hostDir : `${stateDir}/host`,
        ordinary ? (own ? 'account' : 'root') : 'root', !own && rootSeen);
    }
    const { checks, artifacts, channel, previous, ports } = await this.gather(userPort);
    if (ordinary && rootSeen) {
      checks.push({ id: 'root-install', status: 'fail', message: WORKSTATION_COPY.wizard.rootInstallBlocked });
    }
    const versions = nativeVersionCandidates(this.deps.minHost, artifacts.map(item => item.version), channel);
    const installedVersion = own?.version;
    const connect = installedVersion
      ? await this.connectInfo(installedVersion, this.installDir, this.hostDir, ordinary ? 'account' : 'root') : undefined;
    const incompatible = connect?.incompatible !== undefined;
    return { mode: 'install', checks, versions,
      ...(installedVersion && { installed: installedVersion, ...(incompatible && { installedIncompatible: true as const }) }),
      ...(connect !== undefined && { connect }),
      ...(ordinary && rootSeen && { rootInstall: true as const }),
      ...(previous && { previous }), ...(ports && { port: ports.port }) };
  }

  private async installed() {
    const version = await this.currentVersion();
    const source = version && releaseSource(json(await this.output('cat', '--', `${this.releases}/${version}/.release.json`) ?? ''));
    return version && source ? { version, source } : undefined;
  }

  async manage(): Promise<NativeManage> {
    const [release, hostname, list, origin, cert] = await Promise.all([this.installed(), this.output('uname', '-n'), this.output('find', `${this.stateDir}/aihub/snapshots`,
      '-mindepth', '2', '-maxdepth', '2', '-type', 'f', '-name', 'manifest.json', '-printf', '%P\\n'), this.origin(), this.certParsed()]);
    if (!hostname) throw new NativeClientError('无法读取主机名。');
    const snapshots = (list ?? '').split('\n').map(line => line.slice(0, -'/manifest.json'.length))
      .filter(name => snapshotName.test(name) && !name.endsWith('.partial')).sort().reverse();
    // The recorded origin lets the management area prefill the host's current host:port (readdress's default); the
    // certificate's expiry rides along for the same section's 「证书 … 到期」 line.
    const expiry = cert !== undefined ? certExpiry(cert.pem) : undefined;
    return { version: release?.version ?? null, hostname, snapshots,
      ...(origin !== undefined && { origin }), ...(expiry !== undefined && { cert: expiry }) };
  }

  /** An uninstall that deletes data removes <state> last; once its bundle is gone the client finishes that, and no <state> means done. */
  private async observe(intent: NativeIntent) {
    const progress = await this.deps.poll(this.hostDir, intent.op, intent.recovery);
    if (intent.op.kind !== 'uninstall' || !intent.op.deleteData) return progress;
    const gone = progress.status === 'waiting' && (await this.deps.exec(['test', '-e', this.stateDir], null)).code === 1;
    if (progress.status !== 'committed' && !gone) return progress;
    if (!gone && (await this.deps.exec(['rm', '-rf', '--', this.stateDir], null)).code !== 0) throw new NativeClientError('无法删除主机数据目录；可以重试。');
    return { ...progress, status: 'committed' as const, reason: progress.reason ?? deletedReason };
  }

  /** A waiting intent whose host-op.json and archive are both gone is expired, even if its event log alone
   * remains: waiting already means the events have no terminal outcome. The grace window protects fresh writes. */
  private async expiredIntent(intent: NativeIntent, progress: NativeProgress): Promise<boolean> {
    if (progress.status !== 'waiting' || !this.deps.hostArtifacts) return false;
    const saved = intent.savedAt;
    if (saved !== undefined && Number.isFinite(Date.parse(saved)) && Date.now() - Date.parse(saved) <= 10_000) return false;
    const records = await this.deps.hostArtifacts(intent.op.id);
    return !records.state && !records.archive;
  }

  private async requireIdle() {
    const saved = await this.deps.readIntent();
    if (saved) {
      const progress = await this.observe(saved);
      if (['committed', 'rolled-back', 'failed'].includes(progress.status) && !progress.resume) {
        await this.deps.clearIntent?.();
      } else if (await this.expiredIntent(saved, progress)) {
        await this.deps.clearIntent?.();
      } else {
        // A refused claim already ended this client's own operation; what holds the host now is the other one's.
        throw new NativeClientError(progress.status === 'blocked' && progress.busy
          ? WORKSTATION_COPY.busy.blocked : '上一次操作尚未结束；请先查看进度。');
      }
    }
    return saved;
  }

  async uninstall(version: string, confirm: (version: string) => Promise<boolean>, deleteData = false): Promise<boolean> {
    await this.requireIdle();
    const release = await this.installed();
    if (!release || release.version !== version) throw new NativeClientError('当前安装版本已变更，请重新检查。');
    if (!await confirm(release.version)) return false;
    await this.launch({ id: this.deps.newId(), kind: 'uninstall', from: release.version, client: 'desktop',
      releaseDir: `${this.releases}/${release.version}`, releaseSource: release.source, ...(deleteData && { deleteData: true as const }) });
    return true;
  }

  /** §5.6 with the current release's script; a restore names one of the snapshots manage() lists. */
  async aihub(kind: NativeAihubKind, snapshot: string | undefined, confirm: (version: string) => Promise<boolean>): Promise<boolean> {
    await this.requireIdle();
    const release = await this.installed();
    if (!release) throw new NativeClientError('未发现当前原生安装。');
    if (kind === 'aihub-restore' && (!snapshot || !(await this.manage()).snapshots.includes(snapshot))) throw new NativeClientError('快照不存在或已变更，请重新检查。');
    if (!await confirm(release.version)) return false;
    const base = { id: this.deps.newId(), from: release.version, client: 'desktop', releaseDir: `${this.releases}/${release.version}`, releaseSource: release.source };
    await this.launch(kind === 'aihub-restore' ? { ...base, kind, snapshot: snapshot! } : { ...base, kind });
    return true;
  }

  /** Runs the root uninstall program with sudo, then resumes the waiting uninstall. */
  async continueUninstall(): Promise<boolean> {
    const intent = await this.deps.readIntent();
    if (intent?.op.kind !== 'uninstall' || !this.deps.removeSystem) return false;
    const progress = await this.deps.poll(this.hostDir, intent.op, intent.recovery);
    if (!progress.afterSudo) return false;
    await this.deps.removeSystem();
    await progress.afterSudo();
    return true;
  }

  async sendRequest(target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean> {
    const intent = await this.deps.readIntent();
    // The busy card ends an operation this client never started, so its target names another id (or none saved yet).
    if (intent?.op.id === target.id) return this.deps.request ? this.deps.request(intent.op, target, action) : false;
    return this.deps.requestActive ? this.deps.requestActive(this.hostDir, target, action) : false;
  }

  /** The station service's last log lines (read-only), for an install's failure card. */
  async stationLog(): Promise<string> {
    return await this.deps.stationLog?.() ?? '';
  }

  /** The interruption card's 「续跑」: replays the recorded command with --resume and adopts the operation. */
  async resumeInterrupted(): Promise<boolean> {
    const op = await this.deps.resumeActive?.(this.hostDir);
    if (!op) return false;
    await this.deps.writeIntent({ op });
    return true;
  }

  private async currentVersion() {
    return this.versionAt(this.installDir);
  }

  private async devDigest(artifact: { path: string; file: string }) {
    const digest = await this.output('cat', '--', `${artifact.path}.sha256`);
    const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/.exec(digest ?? '');
    if (!match || match[2] && match[2] !== artifact.file) throw new NativeClientError('开发版的 SHA-256 文件不存在或格式无效。');
    return match[1].toLowerCase();
  }

  private async release(version: string) {
    const meta = json(await this.output('cat', '--', `${this.releases}/${version}/.release.json`) ?? '');
    const source = releaseSource(meta);
    return isRecord(meta) && meta.version === version && source ? { meta, source } : undefined;
  }

  /** §4.2 step 1 on the host, then the release's compatibility. */
  private async fetch(artifact: Artifact) {
    const releaseDir = await this.deps.prepare(this.releases, artifact);
    if (releaseDir !== `${this.releases}/${artifact.version}`) throw new NativeClientError('包准备结果与选定版本不符。');
    const release = await this.release(artifact.version);
    this.checkCompatibility(release?.meta, artifact.version);
    return { releaseDir, releaseSource: release!.source };
  }

  private async prepareRelease(input: { kind: 'install' | 'upgrade'; version: string; port?: number }) {
    const to = input.version;
    if (input.kind === 'upgrade') {
      const from = await this.currentVersion();
      if (!from || compareHostVersions(to, from) <= 0) throw new NativeClientError('升级需要一个比当前版本更新的版本。');
      // An upgrade reuses a release already unpacked on the host, such as the one the update card prepared.
      const found = await this.release(to);
      if (found) {
        this.checkCompatibility(found.meta, to);
        return { to, releaseDir: `${this.releases}/${to}`, releaseSource: found.source, archive: undefined, ports: undefined };
      }
    }
    const { checks, artifacts, channel, ports } = await this.gather(input.kind === 'install' ? input.port : undefined);
    if (failed(checks)) throw new NativeClientError('主机预检未通过，请重新检查。');
    const dev = artifacts.find(item => item.version === to);
    let artifact: Artifact, archive: string;
    if (dev) {
      artifact = { version: to, sha256: await this.devDigest(dev), source: { type: 'dev', path: dev.path } };
      archive = dev.path;
    } else if (channel?.version === to) {
      artifact = { version: to, sha256: channel.sha256, source: { type: 'channel', url: channel.url } };
      archive = `${this.releases}/.dl/${to}.tar`;
    } else throw new NativeClientError('找不到选定的版本，请重新检查。');
    return { to, ...await this.fetch(artifact), archive, ports };
  }

  /** The upgrade this host's last finished operation rolled back is not offered again by itself; manual upgrade still is. */
  private async rolledBack(version: string, sha256: string) {
    const last = json(await this.output('cat', '--', `${this.hostDir}/host-op.last.json`) ?? '');
    if (!isRecord(last) || last.kind !== 'upgrade' || last.to !== version || !isRecord(last.source) || last.source.sha256 !== sha256 ||
        typeof last.id !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(last.id)) return false;
    const events = (await this.output('cat', '--', `${this.hostDir}/ops/${last.id}.jsonl`))?.split('\n');
    const outcome = json(events?.at(-1) ?? '');
    return isRecord(outcome) && outcome.ev === 'rolled-back';
  }

  /**
   * §5.2 steps 1–3, run in the background: the newest version above the current one from the host's dev directory and
   * the channels, fetched and unpacked, then recorded in <state>/host/prepared.json for the update card. The record is
   * not a lock: any operation may start meanwhile, and the next preparation overwrites it.
   */
  async prepareUpdate(): Promise<NativePrepared | null> {
    const current = await this.currentVersion();
    const platform = platformOf(await this.output('uname', '-sm'));
    if (!current || !platform) return null;
    const [dev, channel] = await Promise.all([this.catalog(platform), this.deps.catalogue(platform).catch(() => null)]);
    const newest = pickOffer<NativeChannelCandidate | typeof dev[number]>(current, channel, dev[0]);
    if (!newest) return null;
    const artifact: Artifact = 'url' in newest ? { version: newest.version, sha256: newest.sha256, source: { type: 'channel', url: newest.url } }
      : { version: newest.version, sha256: await this.devDigest(newest), source: { type: 'dev', path: newest.path } };
    if (await this.rolledBack(artifact.version, artifact.sha256)) return null;
    const { releaseDir } = await this.fetch(artifact);
    const prepared: NativePrepared = { version: artifact.version, source: 'url' in newest ? { type: 'channel', channel: newest.channel } : { type: 'dev' } };
    const record = { v: 1, version: prepared.version, source: { ...prepared.source, sha256: artifact.sha256 }, release: releaseDir };
    const written = await this.deps.exec(['sh', '-c', writePrepared, 'native-prepared', this.hostDir, JSON.stringify(record), this.installDir, prepared.version], null);
    if (written.code !== 0) throw new NativeClientError('无法写入主机的准备记录。');
    return prepared;
  }

  /** The prepared version the card offers: newer than the current one and still unpacked with the recorded source. */
  async prepared(): Promise<NativePrepared | null> {
    const record = json(await this.output('cat', '--', `${this.hostDir}/prepared.json`) ?? '');
    const current = await this.currentVersion();
    if (!isRecord(record) || typeof record.version !== 'string' || !parseHostVersion(record.version) || !isRecord(record.source) || !current ||
        compareHostVersions(record.version, current) <= 0) return null;
    const { type, channel, sha256 } = record.source;
    const release = await this.release(record.version);
    if (!release || release.source.type !== type || release.source.sha256 !== sha256) return null;
    if (type === 'dev') return { version: record.version, source: { type } };
    return channel === 'release' || channel === 'rc' ? { version: record.version, source: { type: 'channel', channel } } : null;
  }

  async start(input: NativeStart): Promise<void> {
    await this.requireIdle();
    if (input.kind === 'install' && this.account && !this.deps.setup) throw new NativeClientError('普通账户安装需要一次 sudo。');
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
      const { to, releaseDir, releaseSource, archive, ports } = await this.prepareRelease(input);
      // An ordinary account's install writes its system files with one sudo before the operation starts.
      if (input.kind === 'install' && this.account) await this.deps.setup!(archive!, releaseSource.sha256);
      const candidate = { ...identity, to, releaseDir, releaseSource };
      // Unreachable in practice: preflight already fails without a choice; the type needs the pair on every install.
      if (input.kind === 'install' && !ports) throw new NativeClientError('主机预检未通过，请重新检查。');
      // The install names the address and its port together, so the preview listener is the port the hostop adds.
      op = input.kind === 'install'
        ? { ...candidate, kind: 'install', address: `${input.address}:${ports!.port}`, port: ports!.port, aihubPort: ports!.aihubPort }
        : { ...candidate, kind: 'upgrade' };
    }
    if (input.kind === 'rollback' && this.account) {
      const fresh = await this.previous();
      if (!fresh || fresh.snapshot !== input.previous.snapshot || fresh.version !== input.previous.version || fresh.current !== input.previous.current) {
        throw new NativeClientError('上一个版本的快照不存在或已变更，请重新检查。');
      }
    }
    await this.launch(op);
  }

  private async launch(op: NativeOp) {
    await this.deps.writeIntent({ op });
    await this.deps.start(op);
  }

  /** §3.2: rewrites the host's external address (optionally signing a fresh certificate pair) and restarts the station. */
  async readdress(address: string, rotateCert: boolean): Promise<void> {
    await this.requireIdle();
    const release = await this.installed();
    if (!release) throw new NativeClientError('未发现当前原生安装。');
    await this.launch({ id: this.deps.newId(), kind: 'readdress', from: release.version, address, client: 'desktop',
      releaseDir: `${this.releases}/${release.version}`, releaseSource: release.source, ...(rotateCert && { rotateCert: true as const }) });
  }

  async poll(): Promise<NativeProgress | null> {
    const intent = await this.deps.readIntent();
    if (!intent) return await this.foreign();
    const observed = await this.observe(intent);
    const { resume, status, events, reason, requestTarget, needsSudo, busy, interrupted } = observed;
    if (resume) {
      await this.deps.writeIntent({ ...intent, recovery: resume.recovery });
      await resume.run();
    }
    // A committed readdress keeps its intent until main has applied the new origin and certificate to the saved record;
    // a failed update then retries on the next poll instead of leaving the record behind.
    const pendingReaddress = intent.op.kind === 'readdress' && status === 'committed' && !needsSudo;
    if (['committed', 'rolled-back', 'failed'].includes(status) && !needsSudo && !pendingReaddress) {
      await this.deps.clearIntent?.();
    } else if (!pendingReaddress && await this.expiredIntent(intent, observed)) {
      await this.deps.clearIntent?.();
      return { status: 'expired', events: [] };
    }
    // A saved intent already at its end cannot hide a fresh foreign operation: the busy card still shows it.
    const afterEnd = ['committed', 'rolled-back', 'failed'].includes(status) ? await this.foreign(intent.op.id) : undefined;
    return afterEnd ?? { status, ...(reason && { reason }), ...(requestTarget && { requestTarget }), ...(needsSudo && { needsSudo }),
      ...(busy && { busy }), ...(interrupted && { interrupted }), ...(intent.op.kind === 'readdress' && { readdress: true as const }),
      ...(!afterEnd && { op: { id: intent.op.id, kind: intent.op.kind,
        ...(intent.op.kind === 'install' && { to: intent.op.to }) } }),
      events: trimHostOpEvents(events) };
  }

  /** 「放弃这条记录」: forget the saved intent so the wizard can start checking fresh. */
  async abandon(): Promise<void> {
    await this.deps.clearIntent?.();
  }

  /** Called after a committed readdress has been applied to the saved record; until then poll() keeps the intent. */
  async clearIntent(): Promise<void> {
    await this.deps.clearIntent?.();
  }

  /** The active operation host-op.json names when this client has none to follow (or its own has ended): the card to show. */
  private async foreign(ownId?: string): Promise<NativeProgress | null> {
    const active = await this.deps.activeOp?.(this.hostDir);
    if (!active || active.state.id === ownId) return null;
    const events = trimHostOpEvents(active.events);
    const terminal = active.events.at(-1) && ['committed', 'rolled-back', 'failed'].includes(active.events.at(-1)!.ev);
    if (terminal) return null; // finished but not yet archived; nothing to show
    return { status: 'blocked', events, busy: nativeBusyOf(active.state, events),
      ...(active.status === 'interrupted' && { interrupted: true as const }) };
  }
  private checkCompatibility(info: unknown, expected?: string): string {
    if (!isRecord(info) || typeof info.version !== 'string' || !parseHostVersion(info.version) ||
        typeof info.minClient !== 'string' || !parseHostVersion(info.minClient) || expected && info.version !== expected) {
      throw new NativeClientError('无法确认原生主机的版本声明。');
    }
    if (!parseHostVersion(this.deps.clientVersion)) throw new NativeClientError('无法识别客户端的构建版本。');
    if (compareHostVersions(this.deps.clientVersion, info.minClient) < 0) {
      const dev = Boolean(parseHostVersion(this.deps.clientVersion)?.local);
      throw new NativeClientError(WORKSTATION_COPY.wizard.clientUpdate(info.minClient, dev));
    }
    if (compareHostVersions(info.version, this.deps.minHost) < 0) throw new NativeClientError(`请先升级主机（需要 ${this.deps.minHost} 或更新版本）。`);
    return info.version;
  }

  async connect(name: string, savedId?: string): Promise<{ origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }> {
    const issue = nameIssue(name, []);
    if (issue) throw new NativeClientError(issue.message);
    const origin = await this.origin();
    if (!origin) throw new NativeClientError('无法读取主机的对外地址。');
    const parsedCert = await this.certParsed();
    const cert = parsedCert?.pem;
    let info;
    try { info = await this.deps.version(origin, cert); }
    catch (error) {
      if (error instanceof NativeClientError) throw error;
      const detail = error instanceof Error ? error.message : String((error as { detail?: unknown } | null)?.detail ?? '');
      const kind = isRecord(error) && typeof error.kind === 'string' ? error.kind : '';
      const port = (() => { try { return Number(new URL(origin).port) || 443; } catch { return 443; } })();
      if (kind === 'tls' || kind === 'redirect') throw new NativeClientError(WORKSTATION_COPY.wizard.versionTls);
      if (kind === 'timeout' || /ERR_(?:CONNECTION_)?TIMED_OUT/.test(detail)) throw new NativeClientError(WORKSTATION_COPY.wizard.versionTimeout(origin, port));
      if (/ERR_CONNECTION_REFUSED/.test(detail)) throw new NativeClientError(WORKSTATION_COPY.wizard.versionRefused(origin, port));
      throw new NativeClientError(WORKSTATION_COPY.wizard.versionUnreachable(origin, port));
    }
    const version = this.checkCompatibility(info);
    const result = await this.deps.exec(['cat', '--', `${this.hostDir}/host-key`], null);
    const key = result.stdout.replace(/\r?\n$/, '');
    if (result.code !== 0 || keyIssue(key)) throw new NativeClientError('无法读取原生主机密钥。');
    await this.deps.open(origin, name, key, cert, savedId);
    const certInfo = parsedCert && { fingerprint256: parsedCert.fingerprint256, ...certExpiry(parsedCert.pem) };
    return { origin, version, ...(certInfo !== undefined && { cert: certInfo }) };
  }
}

/** What a progress or busy card shows of an operation's event log: the last lines, details cut short, the
 * attempt each line belongs to (the step list finalizes by the last one). */
export function trimHostOpEvents(events: readonly { step: string; ev: string; detail?: string; code?: string; t?: string;
  attempt?: number }[]): NativeProgress['events'] {
  return events.slice(-40).map(({ step, ev, detail, code, t, attempt }) => ({ step, ev, t,
    ...(attempt !== undefined && { attempt }), ...(detail && { detail: detail.slice(0, 400) }),
    ...(code && /^[a-z0-9-]{1,100}$/.test(code) && { code }) }));
}

/** What the completion page shows of a certificate's expiry: the year-month its X.509 notAfter names. */
function certExpiry(pem: string): { validTo: string } | undefined {
  try {
    const date = new Date(new X509Certificate(pem).validTo);
    return Number.isNaN(date.getTime()) ? undefined : { validTo: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}` };
  } catch { return undefined; }
}

/** The busy card's detail of an active operation; shared by the poll paths and the main classification. */
export function nativeBusyOf(state: HostOpState, events: NativeProgress['events']): NativeBusyOp {
  // cmd[1] is <releases>/<version>/hostop/hostop.mjs: the third path element from the end names the release.
  const release = state.cmd[1]?.split('/').at(-3);
  return { kind: state.kind, client: state.client, startedAt: state.startedAt, step: state.step, phase: state.phase,
    pid: state.pid, id: state.id, attempt: state.attempt, events,
    ...(state.requestsClosed && { requestsClosed: true as const }),
    ...(release !== undefined && { release }),
    ...(state.to !== undefined && { to: state.to }), ...(state.from !== undefined && { from: state.from }) };
}
