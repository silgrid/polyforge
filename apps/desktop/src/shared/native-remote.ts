import type { ChannelName } from '@polyforge/contract';
import type { HostOpEvent, HostOpState } from '@polyforge/host';

export type NativeHostErrorCode = 'fetch' | 'digest' | 'layout' | 'prepare-exit' | 'launch-exit'
  | 'ssh-closed' | 'ssh-timeout';
export type NativePrepareStep = 'recheck' | 'download' | 'verify' | 'unpack';
export type NativePrepareCode = NativeHostErrorCode | 'preflight-failed';

export type NativeCheckStatus = 'pass' | 'warn' | 'fail';
export type NativeCheck = { id: string; status: NativeCheckStatus; message: string };
export type NativeCheckMode = 'install' | 'connect';

export type NativeCheckProgress =
  | { run: string; kind: 'start'; mode: NativeCheckMode; ids: readonly string[] }
  | { run: string; kind: 'item'; id: string; status: NativeCheckStatus; message: string };

export type NativePrepareProgress = {
  kind: 'prepare'; step: NativePrepareStep; state: 'running' | 'done' | 'fail'; code?: NativePrepareCode;
};

export type NativeRemoteProgress = NativeCheckProgress | { kind: 'starting-host' } | NativePrepareProgress;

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
  incompatible?: string;
};
export type NativeConnectInfo = {
  version: string;
  origin: string;
  hostname: string;
  owner: 'root' | 'account' | 'other';
  cert?: { fingerprint256: string; validTo?: string };
  incompatible?: { installed: string; minHost: string; clientNeed?: string; clientDev?: boolean; reinstall?: true };
};
export type NativePreflight = { mode: 'install' | 'connect'; checks: NativeCheck[]; versions: NativeVersionCandidate[]; previous?: NativePrevious; port?: number;
  installed?: string;
  installedIncompatible?: true;
  installedReinstall?: true;
  connect?: NativeConnectInfo;
  rootInstall?: true; };
export type OrdinaryNativeAccount = { user: string; uid: string; home: string };
export type NativePrevious = { version: string; current: string; snapshot: string };
export type NativeStart =
  | { kind: 'install'; version: string; address: string; port?: number }
  | { kind: 'upgrade'; version: string }
  | { kind: 'rollback'; previous: NativePrevious };
export type ReleaseSource = { type: 'channel'; sha256: string };
export type NativeChannelCandidate = { version: string; sha256: string; url: string; channel: ChannelName };
export type NativePrepared = { version: string; source: { type: 'channel'; channel: ChannelName } };
export type Artifact = { version: string; sha256: string; source: { type: 'channel'; url: string } };
export type NativeOp = { id: string; releaseDir: string; releaseSource: ReleaseSource; client: string } & (
  { to: string } & ({ kind: 'install'; address: string; port: number; aihubPort: number } | { kind: 'upgrade' } | { kind: 'rollback'; snapshot: string; targetSource: ReleaseSource }) |
  { from: string } & ({ kind: 'uninstall'; deleteData?: true } | { kind: 'aihub-restore'; snapshot: string } | { kind: 'aihub-delete' | 'aihub-clear' } |
    { kind: 'readdress'; address: string; rotateCert?: true })
);
export type NativeAdoptedOp = { id: string; kind: HostOpState['kind']; client: string; releaseDir: string;
  cmd: readonly string[]; releaseSource?: ReleaseSource; to?: string; from?: string; deleteData?: true };
export type NativeAihubKind = 'aihub-restore' | 'aihub-delete' | 'aihub-clear';
export type NativeManage = { version: string | null; hostname: string; snapshots: string[]; origin?: string;
  cert?: { validTo: string } };
export type NativeRequestTarget = { id: string; attempt: number };
export type NativeRequestAction = 'force' | 'cancel';
export type NativePlatform = 'linux/amd64' | 'linux/arm64';
export type NativeProgress = {
  status: 'waiting' | 'running' | 'committed' | 'rolled-back' | 'failed' | 'stuck' | 'blocked' | 'expired';
  reason?: string;
  op?: { id: string; kind: HostOpState['kind']; to?: string };
  readdress?: true;
  download?: { received: number; total?: number };
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
  requestTarget?: NativeRequestTarget;
  busy?: NativeBusyOp;
  interrupted?: true;
};
export type NativeBusyOp = {
  kind: HostOpState['kind'];
  client: string;
  startedAt: string;
  step: string;
  phase: HostOpState['phase'];
  to?: string; from?: string;
  id: string; attempt: number;
  requestsClosed?: true;
  pid: number;
  release?: string;
  events: { step: string; ev: string; detail?: string; code?: string; t?: string; attempt?: number }[];
};
export type NativeRecovery = { id: string; step: string; attempt: number; attempts: number };
export type NativeIntent = { op: NativeOp | NativeAdoptedOp; recovery?: NativeRecovery; savedAt?: string };
export type NativeDeps = {
  exec(argv: readonly string[], stdin: string | null): Promise<{ code: number; stdout: string; stderr: string }>;
  prepare(dir: string, artifact: Artifact,
    onStage?: (step: Exclude<NativePrepareStep, 'recheck'>, state: 'running' | 'done' | 'fail', code?: NativeHostErrorCode) => void): Promise<string>;
  catalogue(platform: NativePlatform): Promise<NativeChannelCandidate | null>;
  start(op: NativeOp): Promise<void>;
  poll(dir: string, op: NativeOp | NativeAdoptedOp, recovery?: NativeRecovery): Promise<NativeProgress & {
    resume?: { run(): Promise<void>; recovery: NativeRecovery };
  }>;
  readIntent(): Promise<NativeIntent | null>;
  writeIntent(intent: NativeIntent): Promise<void>;
  clearIntent?(): Promise<void>;
  hostArtifacts?(opId: string): Promise<{ state: boolean; events: boolean; archive: boolean }>;
  activeOp?(hostDir: string): Promise<{ status: 'busy' | 'interrupted'; state: HostOpState; events: HostOpEvent[] } | null>;
  requestActive?(hostDir: string, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
  resumeActive?(hostDir: string): Promise<NativeAdoptedOp | null>;
  stationLog?(): Promise<string>;
  request?(op: NativeOp | NativeAdoptedOp, target: NativeRequestTarget, action: NativeRequestAction): Promise<boolean>;
  newId(): string;
  version(origin: string, cert?: string): Promise<unknown>;
  open(origin: string, name: string, key: string, cert?: string, savedId?: string): Promise<void>;
  clientVersion: string;
  minHost: string;
};
