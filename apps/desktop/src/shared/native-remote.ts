import { clientMinVersion, compareHostVersions, isDevVersion, parseHostVersion, releaseVersion } from '@polyforge/contract';
import type { ChannelName } from '@polyforge/contract';
import { randomBytes } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';
import type { HostOpEvent, HostOpState, HostStartResult, HostStatus } from '@polyforge/host';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
import { keyIssue, nameIssue } from './workstation-install.ts';
import { isRecord } from '@polyforge/contract';
import { otherPfProbe, otherPfRunning } from '../main/other-pf.ts';
import { hostVersionIssue } from '../main/offline-reason.ts';
import { HOST_READY_POLL_MS, HOST_READY_TIMEOUT_MS, hostBusyMessage, hostReady } from './host-ready.ts';
import { NATIVE_CHECK_ORDER } from './native-remote-bridge.ts';
import { certExpiry } from './cert-expiry.ts';

const installDir = '/opt/polyforge';
const stateDir = '/var/lib/polyforge/station';
export const NATIVE_MIN_HOST = '0.3.0-rc.5';
const snapshotName = /^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,199}$/;

/** Newest first; one below the client's minimum host version carries the sentence its grayed card shows. */
export function nativeVersionCandidates(minHost: string,
  channel: NativeChannelCandidate | null | undefined): NativeVersionCandidate[] {
  const candidates: NativeVersionCandidate[] = channel
    ? [{ version: channel.version, source: { type: 'channel', channel: channel.channel } }] : [];
  return candidates.sort((a, b) => compareHostVersions(b.version, a.version))
    .map(item => compareHostVersions(clientMinVersion(item.version), clientMinVersion(minHost)) < 0
      ? { ...item, incompatible: WORKSTATION_COPY.check.needNewerHost(minHost) } : item);
}
export type NativeHostErrorCode = 'fetch' | 'digest' | 'layout' | 'prepare-exit' | 'launch-exit'
  | 'ssh-closed' | 'ssh-timeout';
export type NativePrepareStep = 'recheck' | 'download' | 'verify' | 'unpack';
export type NativePrepareCode = NativeHostErrorCode | 'preflight-failed';
export class NativeClientError extends Error {
  reason?: 'not-installed' | 'root-install';
  code?: NativeHostErrorCode;
  constructor(message: string, reason?: 'not-installed' | 'root-install', code?: NativeHostErrorCode) {
    super(message); this.reason = reason; this.code = code;
  }
}

export type NativeCheckStatus = 'pass' | 'warn' | 'fail';
export type NativeCheck = { id: string; status: NativeCheckStatus; message: string };
export type NativeCheckMode = 'install' | 'connect';

/** 只推给发起本次 check 的窗口。 */
export type NativeCheckProgress =
  | { run: string; kind: 'start'; mode: NativeCheckMode; ids: readonly string[] }
  | { run: string; kind: 'item'; id: string; status: NativeCheckStatus; message: string };

/** 与检查项共用同一进度通道。 */
export type NativePrepareProgress = {
  kind: 'prepare'; step: NativePrepareStep; state: 'running' | 'done' | 'fail'; code?: NativePrepareCode;
};

export type NativeRemoteProgress = NativeCheckProgress | { kind: 'starting-host' } | NativePrepareProgress;

/** For a host that does not answer on its recorded origin; `message` is the sentence the caller shows. */
export type NativeRecoverOutcome =
  | { kind: 'not-installed'; message: string }
  | { kind: 'busy'; interrupted: boolean; message: string }
  | { kind: 'started' }
  | { kind: 'port'; origin: string; port: number; message: string }
  | { kind: 'restarting'; message: string }
  | { kind: 'tls'; message: string }
  | { kind: 'unknown-status'; message: string }
  | { kind: 'start-failed'; message: string };

type CheckProgressSink = { resolve(id: string, row: NativeCheck | null): void; list(): NativeCheck[] };

function checkProgress(mode: NativeCheckMode, run: string,
  onProgress?: (event: NativeCheckProgress) => void): CheckProgressSink {
  const order = NATIVE_CHECK_ORDER[mode], rows = new Map<string, NativeCheck | null>();
  let next = 0;
  const flush = () => {
    while (next < order.length && rows.has(order[next]!)) {
      const row = rows.get(order[next++]!);
      if (row && onProgress) onProgress({ run, kind: 'item', id: row.id, status: row.status, message: row.message });
    }
  };
  return {
    resolve(id, row) {
      if (!order.includes(id)) throw new Error(`Unknown native check id: ${id}`);
      rows.set(id, row);
      flush();
    },
    list() { return order.flatMap(id => { const row = rows.get(id); return row ? [row] : []; }); },
  };
}

function checkIds(mode: NativeCheckMode, ordinary: OrdinaryNativeAccount | undefined): readonly string[] {
  const hidden = new Set(['other-pf-daemon', 'channel', 'root-install', ordinary ? 'root' : 'account']);
  return NATIVE_CHECK_ORDER[mode].filter(id => !hidden.has(id));
}
export type NativeVersionCandidate = {
  version: string;
  source: { type: 'channel'; channel: ChannelName };
    /** Why this client cannot manage it, for the grayed card; absent = installable. */
  incompatible?: string;
};
export type NativeConnectInfo = {
  version: string;
    /** host.json's origin, never derived from the SSH address. */
  origin: string;
    /** The server's `uname -n`; the origin's hostname when empty. */
  hostname: string;
    /** Which layout the logged-in account sees. */
  owner: 'root' | 'account' | 'other';
  cert?: { fingerprint256: string; validTo?: string };
    /** `clientNeed`: the host's minClient, when this client is too old for it. `reinstall`: a dev client must reinstall a non-dev host. */
  incompatible?: { installed: string; minHost: string; clientNeed?: string; clientDev?: boolean; reinstall?: true };
};
export type NativePreflight = { mode: 'install' | 'connect'; checks: NativeCheck[]; versions: NativeVersionCandidate[]; previous?: NativePrevious; port?: number;
    /** The release the host currently runs: the candidates never list it, but a same-version interruption may resume on it. */
  installed?: string;
    /** Below this client's minimum host version: shown grayed, no 「连接」. */
  installedIncompatible?: true;
    /** A development client found a non-development host installed. */
  installedReinstall?: true;
    /** Set when mode='connect', or when a full check found an installed host. */
  connect?: NativeConnectInfo;
    /** An ordinary account found a root-owned host installation. */
  rootInstall?: true; };
export type OrdinaryNativeAccount = { user: string; uid: string; home: string };
export type NativePrevious = { version: string; current: string; snapshot: string };
export type NativeStart =
  | { kind: 'install'; version: string; address: string; port?: number }
  | { kind: 'upgrade'; version: string }
  | { kind: 'rollback'; previous: NativePrevious };
type ReleaseSource = { type: 'channel'; sha256: string };
/** The newest of the client's channel it can manage. */
export type NativeChannelCandidate = { version: string; sha256: string; url: string; channel: ChannelName };
export type NativePrepared = { version: string; source: { type: 'channel'; channel: ChannelName } };
type Artifact = { version: string; sha256: string; source: { type: 'channel'; url: string } };
export type NativeOp = { id: string; releaseDir: string; releaseSource: ReleaseSource; client: string } & (
  { to: string } & ({ kind: 'install'; address: string; port: number; aihubPort: number } | { kind: 'upgrade' } | { kind: 'rollback'; snapshot: string; targetSource: ReleaseSource }) |
  { from: string } & ({ kind: 'uninstall'; deleteData?: true } | { kind: 'aihub-restore'; snapshot: string } | { kind: 'aihub-delete' | 'aihub-clear' } |
    { kind: 'readdress'; address: string; rotateCert?: true })
);
/** Adopted from a dead owner's record: its launch already happened, so the recorded `cmd` (the versioned bundle that must also
 * run its requests) stands in for the launch-only fields. */
export type NativeAdoptedOp = { id: string; kind: HostOpState['kind']; client: string; releaseDir: string;
  cmd: readonly string[]; releaseSource?: ReleaseSource; to?: string; from?: string; deleteData?: true };
export type NativeAihubKind = 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
/** The dangerous controls are enabled only once the user retypes `hostname`. */
export type NativeManage = { version: string | null; hostname: string; snapshots: string[]; origin?: string;
  cert?: { validTo: string } };
export type NativeRequestTarget = { id: string; attempt: number };
export type NativeRequestAction = 'force' | 'cancel';
type NativePlatform = 'linux/amd64' | 'linux/arm64';
export type NativeProgress = {
  status: 'waiting' | 'running' | 'committed' | 'rolled-back' | 'failed' | 'stuck' | 'blocked' | 'expired';
  reason?: string;
    /** From this client's own saved record, so a wizard can tell its install from an earlier visit's finished one; `to` is what an
     * adopted install's retry needs. */
  op?: { id: string; kind: HostOpState['kind']; to?: string };
    /** A readdress: a committed result moves the saved record, whichever session polls it. */
  readdress?: true;
    /** The host package's own download, before the operation's steps; `total` when the server names it. */
  download?: { received: number; total?: number };
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
  requestTarget?: NativeRequestTarget;
    /** The operation that holds the host, for the busy or interruption card. */
  busy?: NativeBusyOp;
    /** own 操作已自动续跑，或外来操作的属主已死（busy 卡换中断标题）。 */
  interrupted?: true;
};
/** The recorded command line stays in main. */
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
    /** For the kill line among the card's commands; the client never kills it itself. */
  pid: number;
    /** The version whose bundle recorded the command: a foreign one cannot resume. */
  release?: string;
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
};
export type NativeRecovery = { id: string; step: string; attempt: number; attempts: number };
export type NativeIntent = { op: NativeOp | NativeAdoptedOp; recovery?: NativeRecovery; /** ISO. */ savedAt?: string };
export type NativeDeps = {
  exec(argv: readonly string[], stdin: string | null): Promise<{ code: number; stdout: string; stderr: string }>;
  prepare(dir: string, artifact: Artifact,
    onStage?: (step: Exclude<NativePrepareStep, 'recheck'>, state: 'running' | 'done' | 'fail', code?: NativeHostErrorCode) => void): Promise<string>;
    /** Rejects when the channel cannot be read; null when it has nothing this client can manage. */
  catalogue(platform: NativePlatform): Promise<NativeChannelCandidate | null>;
  start(op: NativeOp): Promise<void>;
  poll(dir: string, op: NativeOp | NativeAdoptedOp, recovery?: NativeRecovery): Promise<NativeProgress & {
    resume?: { run(): Promise<void>; recovery: NativeRecovery };
  }>;
  readIntent(): Promise<NativeIntent | null>;
  writeIntent(intent: NativeIntent): Promise<void>;
    /** Missing is fine. */
  clearIntent?(): Promise<void>;
    /** Which records of an operation remain: host-op.json, its event log and the last archive. */
  hostArtifacts?(opId: string): Promise<{ state: boolean; events: boolean; archive: boolean }>;
    /** The operation host-op.json names: busy while its owner lives, an interruption once it does not. */
  activeOp?(hostDir: string): Promise<{ status: 'busy' | 'interrupted'; state: HostOpState; events: HostOpEvent[] } | null>;
    /** For an operation this client never started; false when it is not there. */
  requestActive?(hostDir: string, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
    /** Resumes a dead owner's operation with its recorded command, and answers the intent to keep polling. */
  resumeActive?(hostDir: string): Promise<NativeAdoptedOp | null>;
    /** Read-only; '' when this account cannot read the log. */
  stationLog?(): Promise<string>;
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

/** The first free pair inside fixed ranges: busy defaults move instead of failing, and a full range fails the check instead of
 * drifting outside it. A port the user named is checked as given and never swapped. The preview listener is always the page
 * port plus one. */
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

/** Kept as they are: hostop refuses an install port that differs. */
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

/** The newest of `candidates` (the earlier one on a tie) if newer than `current`, which is '' before the first install. */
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
  if (type === 'channel' && typeof sha256 === 'string' && /^[a-f0-9]{64}(?![\s\S])/.test(sha256)) return { type, sha256 };
}

const ownerStat = `[ -e "$1" ] || exit 44
stat -c %u -- "$1"`;
const legacyUnits = ['test', '-e', '/etc/systemd/system/polyforge-station.service', '-o', '-e', '/etc/systemd/system/polyforge-aihub.service'];
const toolsScript = 'for tool in curl tar sha256sum setsid nohup flock openssl; do command -v "$tool" >/dev/null || exit 1; done';
const ownerCopy = { pass: '主机文件归属正确。', fail: '主机由其他账户安装，无法确认归属。' };
type Probe = Awaited<ReturnType<NativeDeps['exec']>>;
const isRoot = (reply: Probe) => reply.code === 0 && !reply.stderr && reply.stdout.trim() === '0';
export function accountCheck(reply: Probe, ordinary: OrdinaryNativeAccount | undefined): { root: boolean; check: NativeCheck } {
  const root = isRoot(reply);
  if (ordinary) {
    const ok = !root && reply.code === 0 && !reply.stderr && reply.stdout.trim() === ordinary.uid;
    return { root, check: { id: 'account', status: ok ? 'pass' : 'fail',
      message: ok ? `SSH 已以 ${ordinary.user} 登录。` : '无法确认普通账户。' } };
  }
  return { root, check: { id: 'root', status: root ? 'pass' : 'fail',
    message: root ? 'SSH 已以 root 登录。' : '此入口暂只支持 root；不会从普通账户提权。' } };
}
const failed = (checks: NativeCheck[]) => checks.some(row => row.status === 'fail');
export const deletedReason = '已卸载并删除数据；工作空间和主机列表条目保留。';

/** Takes a transport already authenticated with the desktop's known_hosts. No lifecycle steps run here. */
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

    /** The address the station answers on; unreadable or invalid fails the connect. */
  private async origin(hostDir = this.hostDir): Promise<string | undefined> {
    const text = await this.output('cat', '--', `${hostDir}/host.json`) ?? '';
    const record = json(text);
    if (!isRecord(record) || typeof record.origin !== 'string' || !/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(record.origin)) return;
    return record.origin;
  }

    /** In the pinned normalized form; missing or unreadable is none. */
  private async cert(): Promise<string | undefined> {
    return (await this.certParsed())?.pem;
  }

  private async certParsed(hostDir = this.hostDir) {
    return parseHostCert(await this.output('cat', '--', `${hostDir}/tls/server.crt`) ?? '');
  }

    /** As a committed readdress left them, to update the saved record. */
  async readdressed(): Promise<{ origin: string; cert?: string }> {
    const origin = await this.origin();
    if (!origin) throw new NativeClientError('无法读取主机的对外地址。');
    const cert = await this.cert();
    return { origin, ...(cert !== undefined && { cert }) };
  }

  private async previous(): Promise<NativePrevious | undefined> {
    const current = await this.output('readlink', '--', `${this.installDir}/current`);
    if (!current) return;
    const previous = nativePrevious(json(await this.output('cat', '--', `${this.hostDir}/previous.json`) ?? ''));
    if (!previous || current !== `releases/${previous.current}`) return;
    if (await this.output('test', '-f', `${this.stateDir}/aihub/snapshots/${previous.snapshot}/manifest.json`) === undefined) return;
    return previous;
  }

    /** An absent host.json (not installed) passes. */
  private async ownsHost(hostDir: string, uid: string): Promise<boolean> {
    const r = await this.deps.exec(['sh', '-c', ownerStat, 'native-owner', `${hostDir}/host.json`], null);
    return r.code === 44 || r.code === 0 && !r.stderr && r.stdout.trim() === uid;
  }

  private async gather(userPort?: number, progress?: CheckProgressSink) {
    const ordinary = this.account;
    const sink = progress ?? checkProgress('install', '');
    const check = (id: string, ok: unknown, yes: string, no: string, severity: 'warn' | 'fail' = 'fail') =>
      sink.resolve(id, { id, status: ok ? 'pass' : severity, message: ok ? yes : no });
    const none = (id: string) => sink.resolve(id, null);
    const applyAccount = (reply: Probe): boolean => {
      const verdict = accountCheck(reply, ordinary);
      sink.resolve(verdict.check.id, verdict.check);
      none(ordinary ? 'root' : 'account');
      return verdict.root;
    };
    const on = async <T>(promise: Promise<T>, apply: (value: T) => void): Promise<T> => {
      const value = await promise;
      apply(value);
      return value;
    };
    let root = false;
    let platform: NativePlatform | undefined;
    let hostJson: string | undefined;
    let listeners: string | undefined;
    let hostJsonDone = false;
    let listenersDone = false;
    let picked: ReturnType<typeof pickPorts> | undefined;
    let ports: NativePorts | undefined;
    const named = userPort !== undefined && (!Number.isInteger(userPort) || userPort < 1024 || userPort > 65534);
    const settlePorts = () => {
      if (!hostJsonDone || !listenersDone) return;
      const configured = configuredPorts(json(hostJson ?? ''));
      picked = configured ?? (listeners === undefined || named ? undefined : pickPorts(listeners, userPort));
      ports = picked !== undefined && 'port' in picked ? picked : undefined;
      if (ports) {
        sink.resolve('ports', { id: 'ports', status: 'pass',
          message: `将使用 ${ports.port}、${ports.port + 1}（AIHub ${ports.aihubPort}）。` });
      } else {
        check('ports', false, '', listeners === undefined ? '请安装 iproute2。' : named ?
          '端口需为 1024–65534 之间的整数。' : (picked as { error: string }).error);
      }
    };
        // sshd's default MaxSessions allows 10 exec channels per connection, so gather runs in two batches.
    await Promise.all([
      on(this.output('uname', '-sm'), value => {
        platform = platformOf(value);
        check('linux', platform, WORKSTATION_COPY.check.linuxPass(platform === 'linux/amd64' ? 'amd64' : 'arm64'),
          '仅支持 Linux amd64 或 arm64。');
      }),
      on(this.deps.exec(['id', '-u'], null), reply => { root = applyAccount(reply); }),
      on(this.output('getconf', 'GNU_LIBC_VERSION'), glibc => {
        const libc = /^glibc (\d+)\.(\d+)$/.exec(glibc ?? '');
        check('glibc', libc && (+libc[1]! > 2 || +libc[1]! === 2 && +libc[2]! >= 28),
          'glibc 满足要求。', '需要 glibc 2.28 或更新版本，不支持 musl。');
      }),
      on(this.output('sh', '-c', toolsScript), tools =>
        check('tools', tools !== undefined, '安装工具齐全。', '请安装 curl、tar、sha256sum、setsid、nohup、flock 和 openssl。')),
      on(this.output('git', '--version'), git => check('git', git, 'Git 已安装。', '建议安装 Git。', 'warn')),
      on(this.deps.exec(['sh', '-c', otherPfProbe], null), reply => {
        sink.resolve('other-pf-daemon', otherPfRunning(reply.code)
          ? { id: 'other-pf-daemon', status: 'warn', message: WORKSTATION_COPY.check.otherPf } : null);
      }),
      on(this.output('cat', '--', `${this.hostDir}/host.json`), value => { hostJson = value; hostJsonDone = true; settlePorts(); }),
      on(this.output('ss', '-H', '-ltnp'), value => { listeners = value; listenersDone = true; settlePorts(); }),
      on(this.output('df', '-Pk', '--', ordinary?.home ?? '/opt', '/var/lib'), disk => {
        const diskRows = disk?.split('\n').slice(1);
        check('disk', diskRows?.length === 2 && diskRows.every(line => Number(line.trim().split(/\s+/)[3]) >= 1024 * 1024),
          '安装与状态磁盘各有至少 1 GiB 空间。',
          ordinary ? '请在账户主目录和 /var/lib 所在磁盘各预留至少 1 GiB。' : '请在 /opt 和 /var/lib 所在磁盘各预留至少 1 GiB。');
      }),
    ]);
    let owner: boolean | undefined;
    await Promise.all([
      on(this.deps.exec(legacyUnits, null), legacy =>
        check('legacy-units', legacy.code === 1, '没有旧的 systemd 单元。', '发现旧的 systemd 单元，请先移除后重试。')),
      on(this.ownsHost(this.hostDir, ordinary?.uid ?? '0'), value => {
        owner = value;
        check('owner', value, ownerCopy.pass, ownerCopy.fail);
      }),
    ]);
    const current = (ordinary ? owner : root) ? await this.currentVersion() : undefined;
    const usable = platform !== undefined && (root || ordinary !== undefined);
    const channel = usable ? await this.deps.catalogue(platform!).catch(() => undefined) : null;
    if (usable) check('channel', channel !== undefined, '已读取更新频道。', '暂时连不上更新频道，无法列出可安装版本。', 'warn');
    else none('channel');
    const devClient = isDevVersion(this.deps.clientVersion);
    const reinstall = devClient && current !== undefined && !isDevVersion(current);
    const parsedCurrent = current !== undefined && parseHostVersion(current) !== undefined;
    const candidate = channel && isDevVersion(channel.version) === devClient ? channel : undefined;
    const newer = (version: string) => !current || reinstall || !parsedCurrent || compareHostVersions(version, current) > 0;
    return { checks: sink.list(), channel: candidate && newer(candidate.version) ? candidate : undefined,
      previous: root || current ? await this.previous() : undefined, ports, reinstall };
  }

    /** An ordinary account sees a root-owned installation only through a resolvable /opt/polyforge/current. */
  private async rootLayoutSeen(): Promise<boolean> {
    return this.account !== undefined && await this.versionAt(installDir) !== undefined;
  }

  private async versionAt(installDir: string): Promise<string | undefined> {
    const r = await this.deps.exec(['readlink', '--', `${installDir}/current`], null);
    const current = r.code === 0 && !r.stderr ? /^releases\/([^\r\n]+)\n?(?![\s\S])/.exec(r.stdout)?.[1] : undefined;
    return current && releaseVersion.test(current) ? current : undefined;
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
    const devClient = isDevVersion(this.deps.clientVersion);
    const parsedVersion = parseHostVersion(version);
    const clientParsed = parseHostVersion(this.deps.clientVersion);
    const incompatible = devClient && !isDevVersion(version)
      ? { installed: version, minHost: this.deps.minHost, reinstall: true as const, clientDev: true }
      : !parsedVersion
        ? { installed: version, minHost: this.deps.minHost }
        : compareHostVersions(clientMinVersion(version), clientMinVersion(this.deps.minHost)) < 0
          ? { installed: version, minHost: this.deps.minHost }
          : minClient && parseHostVersion(minClient) && clientParsed &&
            compareHostVersions(clientMinVersion(this.deps.clientVersion), clientMinVersion(minClient)) < 0
            ? { installed: version, minHost: this.deps.minHost, clientNeed: minClient, clientDev: devClient } : undefined;
    return { version, origin: origin ?? '', hostname, owner, ...(cert !== undefined && { cert }),
      ...(incompatible !== undefined && { incompatible }) } satisfies NativeConnectInfo;
  }

    /** Only what the connection screen needs; never catalogue, ss, df, git or otherPfProbe. */
  private async connectPreflight(version: string, installDirUsed: string, hostDir: string,
    owner: NativeConnectInfo['owner'], rootInstall: boolean, progress: CheckProgressSink): Promise<NativePreflight> {
    const ordinary = this.account;
    const check = (id: string, ok: unknown, yes: string, no: string) =>
      progress.resolve(id, { id, status: ok ? 'pass' : 'fail', message: ok ? yes : no });
    let originOk: boolean | undefined, keyOk: boolean | undefined;
    const settleHostFiles = () => {
      if (originOk !== undefined && keyOk !== undefined)
        check('host-files', originOk && keyOk, '主机配置、证书和主机密钥可读取。', '无法读取主机的配置、证书或主机密钥。');
    };
    if (ordinary && rootInstall) {
      progress.resolve('root-install', { id: 'root-install', status: 'fail', message: WORKSTATION_COPY.wizard.rootInstallBlocked });
    } else {
      progress.resolve('root-install', null);
    }
    await Promise.all([
      this.output('uname', '-sm').then(machine => {
        const platform = platformOf(machine);
        check('linux', platform, WORKSTATION_COPY.check.linuxPass(platform === 'linux/amd64' ? 'amd64' : 'arm64'), '仅支持 Linux amd64 或 arm64。');
      }),
      this.deps.exec(['id', '-u'], null).then(account => {
        const verdict = accountCheck(account, ordinary);
        progress.resolve(verdict.check.id, verdict.check);
        progress.resolve(ordinary ? 'root' : 'account', null);
      }),
      this.output('cat', '--', `${hostDir}/host.json`).then(hostJson => {
        const record = json(hostJson ?? '');
        originOk = isRecord(record) && typeof record.origin === 'string' && /^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(record.origin);
        settleHostFiles();
      }),
      this.deps.exec(['cat', '--', `${hostDir}/host-key`], null).then(reply => {
        const key = reply.stdout.replace(/\r?\n$/, '');
        keyOk = reply.code === 0 && !keyIssue(key);
        settleHostFiles();
      }),
      this.ownsHost(hostDir, ordinary?.uid ?? '0').then(hostOwner => check('owner', hostOwner, ownerCopy.pass, ownerCopy.fail)),
    ]);
    const checks = progress.list();
    const connect = await this.connectInfo(version, installDirUsed, hostDir, owner);
    const incompatible = connect.incompatible !== undefined;
    const reinstall = connect.incompatible?.reinstall === true;
    return { mode: 'connect', checks, versions: [], installed: version,
      ...(incompatible && { installedIncompatible: true as const }), ...(reinstall && { installedReinstall: true as const }), connect,
      ...(ordinary && rootInstall && { rootInstall: true as const }) };
  }

    /** `userPort` replaces the automatic choice and is never swapped. An installed host without `full` answers only the connection
     * screen's minimum. */
  async preflight(userPort?: number, options: { full?: boolean; run?: string; onProgress?: (event: NativeCheckProgress) => void } = {}): Promise<NativePreflight> {
    const ordinary = this.account;
    const own = await this.installed();
    const ownRaw = await this.currentVersion();
    const rootSeen = await this.rootLayoutSeen();
    const rootVersion = rootSeen ? await this.versionAt(installDir) : undefined;
    const hostVersion = ownRaw ?? rootVersion;
    const run = options.run ?? randomBytes(8).toString('hex');
    const start = (mode: NativeCheckMode) => {
      if (options.onProgress) options.onProgress({ run, kind: 'start', mode, ids: checkIds(mode, ordinary) });
    };
    if (hostVersion && options.full !== true) {
      start('connect');
      return this.connectPreflight(hostVersion, ownRaw ? this.installDir : installDir, ownRaw ? this.hostDir : `${stateDir}/host`,
        ordinary ? (ownRaw ? 'account' : 'root') : 'root', !ownRaw && rootSeen,
        checkProgress('connect', run, options.onProgress));
    }
    start('install');
    const progress = checkProgress('install', run, options.onProgress);
    const { checks, channel, previous, ports, reinstall } = await this.gather(userPort, progress);
    if (ordinary && rootSeen) {
      const row: NativeCheck = { id: 'root-install', status: 'fail', message: WORKSTATION_COPY.wizard.rootInstallBlocked };
      progress.resolve('root-install', row);
      checks.push(row);
    } else {
      progress.resolve('root-install', null);
    }
    const versions = nativeVersionCandidates(this.deps.minHost, channel);
    const installedVersion = ownRaw ?? own?.version;
    const connect = installedVersion
      ? await this.connectInfo(installedVersion, this.installDir, this.hostDir, ordinary ? 'account' : 'root') : undefined;
    const incompatible = connect?.incompatible !== undefined;
    const needsReinstall = reinstall || connect?.incompatible?.reinstall === true;
    return { mode: 'install', checks, versions,
      ...(installedVersion && { installed: installedVersion, ...(incompatible && { installedIncompatible: true as const }),
        ...(needsReinstall && { installedReinstall: true as const }) }),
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

    /** A waiting intent whose host-op.json and archive are both gone is expired even if its event log remains: waiting already means
     * the events have no terminal outcome. The grace window protects fresh writes. */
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

    /** Runs the current release's script; a restore names one of the snapshots manage() lists. */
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

  async sendRequest(target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean> {
    const intent = await this.deps.readIntent();
        // The busy card ends an operation this client never started, so its target names another id (or none saved yet).
    if (intent?.op.id === target.id) return this.deps.request ? this.deps.request(intent.op, target, action) : false;
    return this.deps.requestActive ? this.deps.requestActive(this.hostDir, target, action) : false;
  }

  async stationLog(): Promise<string> {
    return await this.deps.stationLog?.() ?? '';
  }

  async hostStatus(): Promise<HostStatus> {
    const current = `${this.installDir}/current`;
    const reply = await this.deps.exec([`${current}/runtime/bin/node`, `${current}/hostop/hostop.mjs`, 'status'], null);
    if (reply.code === 127 || /No such file|not found/i.test(reply.stderr) && reply.stderr.includes(`${current}/`)) {
      if (this.account && await this.rootLayoutSeen()) {
        throw new NativeClientError(WORKSTATION_COPY.wizard.rootInstallBlocked, 'root-install');
      }
      throw new NativeClientError(WORKSTATION_COPY.check.notInstalled, 'not-installed');
    }
    const value = reply.code === 0 ? json(reply.stdout.trim()) : undefined;
    if (!isRecord(value) || value.v !== 1 || typeof value.installed !== 'boolean' || typeof value.hold !== 'boolean' ||
        !isRecord(value.services) || !isRecord(value.ports) || !isRecord(value.logs)) {
      throw new NativeClientError('无法读取主机状态。');
    }
    return value as unknown as HostStatus;
  }

    /** Refuses with the hostop result when it cannot start. */
  async startHost(): Promise<HostStartResult> {
    const reply = await this.deps.exec([`${this.installDir}/current/runtime/bin/node`, `${this.installDir}/current/hostop/hostop.mjs`, 'start-host'], null);
    const value = reply.code === 0 ? json(reply.stdout.trim()) : undefined;
    if (!isRecord(value) || typeof value.started !== 'boolean' || value.started === false && typeof value.reason !== 'string') {
      throw new NativeClientError('无法启动主机。');
    }
    return value as unknown as HostStartResult;
  }

  private recoverBusy(status: HostStatus): Extract<NativeRecoverOutcome, { kind: 'busy' }> | undefined {
    const message = hostBusyMessage(status);
    return message === undefined ? undefined : { kind: 'busy', interrupted: status.hostOp !== null && !status.hostOp.ownerAlive, message };
  }

  private portUnreachable(origin: string): Extract<NativeRecoverOutcome, { kind: 'port' }> {
    const port = this.portOf(origin);
    return { kind: 'port', origin, port, message: WORKSTATION_COPY.check.portUnreachable(origin, port) };
  }

  private startFailed(reason: 'launch-failed' | 'timeout'): Extract<NativeRecoverOutcome, { kind: 'start-failed' }> {
    return { kind: 'start-failed', message: reason === 'timeout' ? WORKSTATION_COPY.hostCheck.startTimeout : WORKSTATION_COPY.hostCheck.startReasons['launch-failed'] };
  }

    /** Reports why the recorded origin does not answer, or starts the supervisor and waits until ready. */
  async recoverRemoteHost(origin: string, onStarting?: () => void): Promise<NativeRecoverOutcome> {
    const notInstalled: NativeRecoverOutcome = { kind: 'not-installed', message: WORKSTATION_COPY.check.notInstalled };
    let status: HostStatus;
    try { status = await this.hostStatus(); }
    catch (error) {
      if (error instanceof NativeClientError && error.reason === 'not-installed') return notInstalled;
      return { kind: 'unknown-status', message: error instanceof Error ? error.message : WORKSTATION_COPY.manage.failed };
    }
    if (status.installed === false) return notInstalled;
    const busy = this.recoverBusy(status);
    if (busy) return busy;
    if (status.supervisor.running) {
      return hostReady(status) ? this.portUnreachable(origin) : { kind: 'restarting', message: WORKSTATION_COPY.check.hostRestarting };
    }
    onStarting?.();
    let started: HostStartResult;
    try { started = await this.startHost(); }
    catch (error) {
      if (error instanceof NativeClientError && error.reason === 'not-installed') return notInstalled;
      return this.startFailed('launch-failed');
    }
    if (!started.started) {
      if (started.reason === 'already-running') {
                // Another client started the supervisor meanwhile: poll for readiness like any other start.
      } else if (started.reason === 'hold' || started.reason === 'operation') {
        try {
          const again = await this.hostStatus();
          if (again.installed === false) return notInstalled;
          const nowBusy = this.recoverBusy(again);
          if (nowBusy) return nowBusy;
        } catch { /* report the recorded start refusal */ }
        return { kind: 'busy', interrupted: false, message: WORKSTATION_COPY.hostCheck.startReasons[started.reason] };
      } else return started.reason === 'not-installed' ? notInstalled : this.startFailed('launch-failed');
    }
    const deadline = Date.now() + HOST_READY_TIMEOUT_MS;
    let ready = false;
    for (let remaining = deadline - Date.now(); remaining > 0; remaining = deadline - Date.now()) {
      await new Promise(resolve => setTimeout(resolve, Math.min(HOST_READY_POLL_MS, remaining)));
      try {
        const next = await this.hostStatus();
        if (next.installed === false) return notInstalled;
        if (hostReady(next)) { ready = true; break; }
      } catch (error) {
        if (!(error instanceof NativeClientError)) return this.startFailed('launch-failed');
        if (error.reason === 'not-installed') return notInstalled;
      }
    }
    if (!ready) return this.startFailed('timeout');
    try { await this.deps.version(origin, await this.cert()); }
    catch (error) {
      if (error instanceof NativeClientError) return { kind: 'start-failed', message: error.message };
      const kind = isRecord(error) && typeof error.kind === 'string' ? error.kind : '';
      if (kind === 'tls' || kind === 'redirect') return { kind: 'tls', message: WORKSTATION_COPY.wizard.versionTls };
      return this.portUnreachable(origin);
    }
    return { kind: 'started' };
  }

    /** Replays the recorded command with --resume and adopts the operation. */
  async resumeInterrupted(): Promise<boolean> {
    const op = await this.deps.resumeActive?.(this.hostDir);
    if (!op) return false;
    await this.deps.writeIntent({ op });
    return true;
  }

  private async currentVersion() {
    return this.versionAt(this.installDir);
  }

  private async release(version: string) {
    const meta = json(await this.output('cat', '--', `${this.releases}/${version}/.release.json`) ?? '');
    const source = releaseSource(meta);
    return isRecord(meta) && meta.version === version && source ? { meta, source } : undefined;
  }

  private async fetch(artifact: Artifact, onStage?: Parameters<NativeDeps['prepare']>[2]) {
    const releaseDir = await this.deps.prepare(this.releases, artifact, onStage);
    if (releaseDir !== `${this.releases}/${artifact.version}`) throw new NativeClientError('包准备结果与选定版本不符。', undefined, 'layout');
    const release = await this.release(artifact.version);
    this.checkCompatibility(release?.meta, artifact.version);
    return { releaseDir, releaseSource: release!.source };
  }

  private async prepareRelease(input: { kind: 'install' | 'upgrade'; version: string; port?: number },
    onProgress?: (event: NativePrepareProgress) => void) {
    const to = input.version;
    const emit = (step: NativePrepareStep, state: 'running' | 'done' | 'fail', code?: NativePrepareCode) =>
      onProgress?.({ kind: 'prepare', step, state, ...(code !== undefined && { code }) });
    emit('recheck', 'running');
    let gathered: Awaited<ReturnType<NativeRemote['gather']>>;
    try {
      if (input.kind === 'upgrade') {
        const from = await this.currentVersion();
        if (!from) throw new NativeClientError('升级需要一个比当前版本更新的版本。');
        const devClient = isDevVersion(this.deps.clientVersion);
        const reinstall = devClient && !isDevVersion(from);
        if (reinstall ? !isDevVersion(to) : compareHostVersions(to, from) <= 0) {
          throw new NativeClientError(reinstall ? '需要重新安装开发版主机。' : '升级需要一个比当前版本更新的版本。');
        }
                // An upgrade reuses a release already unpacked on the host.
        const found = await this.release(to);
        if (found) {
          this.checkCompatibility(found.meta, to);
          emit('recheck', 'done');
          for (const step of ['download', 'verify', 'unpack'] as const) emit(step, 'done');
          return { to, releaseDir: `${this.releases}/${to}`, releaseSource: found.source, ports: undefined };
        }
      }
      gathered = await this.gather(input.kind === 'install' ? input.port : undefined);
      if (failed(gathered.checks)) throw new NativeClientError('主机预检未通过，请重新检查。');
      if (gathered.channel?.version !== to) throw new NativeClientError('找不到选定的版本，请重新检查。');
    } catch (error) {
      emit('recheck', 'fail', 'preflight-failed');
      throw error;
    }
    emit('recheck', 'done');
    const channel = gathered.channel!;
    const artifact: Artifact = { version: to, sha256: channel.sha256, source: { type: 'channel', url: channel.url } };
    return { to, ...await this.fetch(artifact, emit), ports: gathered.ports };
  }

  async start(input: NativeStart, onProgress?: (event: NativePrepareProgress) => void): Promise<void> {
    await this.requireIdle();
    let op: NativeOp;
    const identity = { id: this.deps.newId(), client: 'desktop' };
    if (input.kind === 'rollback') {
      onProgress?.({ kind: 'prepare', step: 'recheck', state: 'running' });
      try {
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
        if (this.account) {
          const fresh = await this.previous();
          if (!fresh || fresh.snapshot !== input.previous.snapshot || fresh.version !== input.previous.version || fresh.current !== input.previous.current) {
            throw new NativeClientError('上一个版本的快照不存在或已变更，请重新检查。');
          }
        }
      } catch (error) {
        onProgress?.({ kind: 'prepare', step: 'recheck', state: 'fail', code: 'preflight-failed' });
        throw error;
      }
      onProgress?.({ kind: 'prepare', step: 'recheck', state: 'done' });
    } else {
      const { to, releaseDir, releaseSource, ports } = await this.prepareRelease(input, onProgress);
      const candidate = { ...identity, to, releaseDir, releaseSource };
            // Unreachable in practice: preflight already fails without a choice; the type needs the pair on every install.
      if (input.kind === 'install' && !ports) throw new NativeClientError('主机预检未通过，请重新检查。');
            // The install names the address and its port together, so the preview listener is the port hostop adds.
      op = input.kind === 'install'
        ? { ...candidate, kind: 'install', address: `${input.address}:${ports!.port}`, port: ports!.port, aihubPort: ports!.aihubPort }
        : { ...candidate, kind: 'upgrade' };
    }
    await this.launch(op);
  }

  private async launch(op: NativeOp) {
    await this.deps.writeIntent({ op });
    try { await this.deps.start(op); } catch (error) {
      if (error instanceof NativeClientError && error.code === 'launch-exit') throw error;
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { intentWritten: true as const });
    }
  }

    /** Rewrites the host's external address and restarts the station; `rotateCert` signs a fresh certificate pair. */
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
    const { resume, status, events, reason, requestTarget, busy, interrupted } = observed;
    if (resume) {
      await this.deps.writeIntent({ ...intent, recovery: resume.recovery });
      await resume.run();
    }
        // A committed readdress keeps its intent until main has applied it to the saved record: a failed update then retries on
        // the next poll instead of leaving the record behind.
    const pendingReaddress = intent.op.kind === 'readdress' && status === 'committed';
    if (['committed', 'rolled-back', 'failed'].includes(status) && !pendingReaddress) {
      await this.deps.clearIntent?.();
    } else if (!pendingReaddress && await this.expiredIntent(intent, observed)) {
      await this.deps.clearIntent?.();
      return { status: 'expired', events: [] };
    }
        // A saved intent already at its end must not hide a fresh foreign operation.
    const afterEnd = ['committed', 'rolled-back', 'failed'].includes(status) ? await this.foreign(intent.op.id) : undefined;
    return afterEnd ?? { status, ...(reason && { reason }), ...(requestTarget && { requestTarget }),
      ...(busy && { busy }), ...(interrupted && { interrupted }), ...(intent.op.kind === 'readdress' && { readdress: true as const }),
      ...(!afterEnd && { op: { id: intent.op.id, kind: intent.op.kind,
        ...(intent.op.kind === 'install' && { to: intent.op.to }) } }),
      events: trimHostOpEvents(events) };
  }

    /** 「放弃这条记录」: the wizard can then start checking fresh. */
  async abandon(): Promise<void> {
    await this.deps.clearIntent?.();
  }

    /** Called after a committed readdress has been applied to the saved record; until then poll() keeps the intent. */
  async clearIntent(): Promise<void> {
    await this.deps.clearIntent?.();
  }

    /** The active operation when this client has none to follow, or its own has ended. */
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
    const issue = hostVersionIssue(info, this.deps.clientVersion, this.deps.minHost);
    if (issue?.issue === 'client-outdated') {
      const dev = isDevVersion(this.deps.clientVersion);
      throw new NativeClientError(WORKSTATION_COPY.wizard.clientUpdate(issue.need, dev));
    }
    if (issue?.issue === 'host-outdated') throw new NativeClientError(`请先升级主机（需要 ${this.deps.minHost} 或更新版本）。`);
    if (issue !== undefined) throw new NativeClientError('无法确认原生主机的版本声明。');
    return info.version;
  }

  async connect(name: string, savedId?: string,
    options: { recover?: boolean; onStarting?: () => void } = {}): Promise<{ origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }> {
    const issue = nameIssue(name, []);
    if (issue) throw new NativeClientError(issue.message);
    const origin = await this.origin();
    if (!origin) throw new NativeClientError('无法读取主机的对外地址。');
    const parsedCert = await this.certParsed();
    const cert = parsedCert?.pem;
    let info;
    for (let attempt = 0; ; attempt++) {
      try { info = await this.deps.version(origin, cert); break; }
      catch (error) {
        if (error instanceof NativeClientError) throw error;
        const detail = error instanceof Error ? error.message : String((error as { detail?: unknown } | null)?.detail ?? '');
        const kind = isRecord(error) && typeof error.kind === 'string' ? error.kind : '';
        if (kind === 'tls' || kind === 'redirect') throw new NativeClientError(WORKSTATION_COPY.wizard.versionTls);
        if (attempt > 0) throw new NativeClientError(this.portUnreachable(origin).message);
        if (options.recover === true) {
          const outcome = await this.recoverRemoteHost(origin, options.onStarting);
          if (outcome.kind === 'started') continue;
          if (outcome.kind === 'not-installed') throw new NativeClientError(WORKSTATION_COPY.check.notInstalled, 'not-installed');
          if (outcome.kind === 'tls') throw new NativeClientError(WORKSTATION_COPY.wizard.versionTls);
          if (outcome.kind === 'unknown-status') throw new NativeClientError(this.versionFailure(origin, kind, detail));
          throw new NativeClientError(outcome.message);
        }
        throw new NativeClientError(this.versionFailure(origin, kind, detail));
      }
    }
    const version = this.checkCompatibility(info);
    const result = await this.deps.exec(['cat', '--', `${this.hostDir}/host-key`], null);
    const key = result.stdout.replace(/\r?\n$/, '');
    if (result.code !== 0 || keyIssue(key)) throw new NativeClientError('无法读取原生主机密钥。');
    await this.deps.open(origin, name, key, cert, savedId);
    const certInfo = parsedCert && { fingerprint256: parsedCert.fingerprint256, ...certExpiry(parsedCert.pem) };
    return { origin, version, ...(certInfo !== undefined && { cert: certInfo }) };
  }

  private portOf(origin: string): number {
    try { return Number(new URL(origin).port) || 443; } catch { return 443; }
  }

  private versionFailure(origin: string, kind: string, detail: string): string {
    const port = this.portOf(origin);
    if (kind === 'timeout' || /ERR_(?:CONNECTION_)?TIMED_OUT/.test(detail)) return WORKSTATION_COPY.wizard.versionTimeout(origin, port);
    if (/ERR_CONNECTION_REFUSED/.test(detail)) return WORKSTATION_COPY.wizard.versionRefused(origin, port);
    return WORKSTATION_COPY.wizard.versionUnreachable(origin, port);
  }
}

/** The last lines, details cut short. Each keeps its attempt: the step list finalizes by the last one. */
export function trimHostOpEvents(events: readonly { step: string; ev: string; detail?: string; code?: string; t?: string;
  attempt?: number }[]): NativeProgress['events'] {
  return events.slice(-40).map(({ step, ev, detail, code, t, attempt }) => ({ step, ev, t,
    ...(attempt !== undefined && { attempt }), ...(detail && { detail: detail.slice(0, 400) }),
    ...(code && /^[a-z0-9-]{1,100}$/.test(code) && { code }) }));
}

export function nativeBusyOf(state: HostOpState, events: NativeProgress['events']): NativeBusyOp {
    // cmd[1] is <releases>/<version>/hostop/hostop.mjs: the third path element from the end names the release.
  const release = state.cmd[1]?.split('/').at(-3);
  return { kind: state.kind, client: state.client, startedAt: state.startedAt, step: state.step, phase: state.phase,
    pid: state.pid, id: state.id, attempt: state.attempt, events,
    ...(state.requestsClosed && { requestsClosed: true as const }),
    ...(release !== undefined && { release }),
    ...(state.to !== undefined && { to: state.to }), ...(state.from !== undefined && { from: state.from }) };
}
