import type { ChannelName } from '@polyforge/contract';
import type { HostOpEvent, HostOpState } from '@polyforge/host';

export type NativeHostErrorCode = 'fetch' | 'digest' | 'layout' | 'prepare-exit' | 'launch-exit'
  | 'ssh-closed' | 'ssh-timeout';
export type NativePrepareStep = 'recheck' | 'download' | 'verify' | 'unpack';
export type NativePrepareCode = NativeHostErrorCode | 'preflight-failed';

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
export type ReleaseSource = { type: 'channel'; sha256: string };
/** The newest of the client's channel it can manage. */
export type NativeChannelCandidate = { version: string; sha256: string; url: string; channel: ChannelName };
export type NativePrepared = { version: string; source: { type: 'channel'; channel: ChannelName } };
export type Artifact = { version: string; sha256: string; source: { type: 'channel'; url: string } };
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
export type NativePlatform = 'linux/amd64' | 'linux/arm64';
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
