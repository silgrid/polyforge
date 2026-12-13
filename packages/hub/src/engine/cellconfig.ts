// cellconfig.ts — one Cell's assembled configuration (Go daemon.Config) and its assembly from the launch and the
// Cell's file (Go daemon/main.go: the base Config of Main, cellConfig, hostMachineID).
// The identity half of cellConfig (daemon id, identity domain, effective connection) is E5's assembleCellIdentity.
// (polyforge#286 dev.29 E6)

import { hostname } from 'node:os';
import { join } from 'node:path';
import { defaultMaxConcurrentJobs, DefaultProfile, durationMs, resolveHost, type RuntimeConfig, type Plan } from '@polyforge/settings';
import { validateHub } from '../config/connection.ts';
import { assembleHubIdentity } from '../cells/index.ts';

/** Go SupervisionConfig: the launch's supervision bounds (0 = the documented default). */
export interface SupervisionConfig {
  silenceWindowMs: number;
  toolWindowMs: number;
  stepTimeoutMs: number;
  stallWindowMs: number;
  modelErrorGraceMs: number;
  revalidateEveryMs: number;
}

/** Go daemon.Config: one Cell's assembled configuration. */
export interface HubConfig {
  profile: string;
  displayName: string;
  socketPath: string;
  /** Reload must not overwrite explicit launch flags. */
  flagPinned: ReadonlySet<string>;
  workflowsDir: string;
  piBin: string;
  claudeBin: string;
  operatorAgentDir: string;
  operatorAgentDirExplicit: boolean;
  python: string;
  containerEngine: string;
  maxConcurrent: number;
  hubMaxConcurrentJobs: number;
  recallTopK: number;
  heartbeatEveryMs: number;
  defaultHeartbeatMs?: number;
  launcher: string;
  /** the retired POLYFORGE_* variables set to a differing value (GET /status env_warnings) */
  envWarnings: string[];
  supervision: SupervisionConfig;
  /** the Cell's file */
  configPath: string;
  /** the file-only baseline the Cell started from */
  startupFile: RuntimeConfig;
  mapping: Plan | null;
  server: string;
  apiKey: string;
  pendingAPIKey: string;
  /** an AIHub address change the Cell resumes draining (normalized; absent = none) */
  pendingServer?: string;
  fileAPIKey: string;
  /** cells/<profile> under the Host data dir */
  dataDir: string;
  /** "" = the Cell dir (filled by the runtime) */
  harnessRoot: string;
  gitRemoteBase: string;
  machineID: string;
  /** why the Cell's execution plane is closed ("" = open) */
  executionDisabled: string;
}

/** Go cellBuildInput: what one Cell's Config is assembled from. */
export interface HubBuildInput {
  profile: string;
  /** the Cell's file config (the Host file for default) */
  file: RuntimeConfig;
  hostRoot: string;
  configPath: string;
  /** An empty harness root uses the connection directory. */
  harnessRoot: string;
  gitRemoteBase: string;
  /** the test/dev launch flags; they address the default Cell only */
  flagServer: string;
  flagAPIKey: string;
  flagMachineID: string;
  flagClaudeBin: string;
  flagStepTimeout: boolean;
  flagStallWindow: boolean;
  flagHeartbeat: boolean;
}

/** Go hostMachineID: "m-<short hostname, lowercased, [^a-z0-9-] → ->". */
export function hostMachineID(): string {
  const host = hostname().split('.')[0] ?? '';
  return 'm-' + host.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

export function flagPinned(set: ReadonlySet<string>): Set<string> {
  const map: Record<string, string> = {
    'max-concurrent-jobs': 'host.max_jobs', 'heartbeat-every': 'heartbeat_every', 'machine-id': 'machine_id', 'step-timeout': 'step_timeout', 'stall-window': 'stall_window', 'claude-bin': 'claude_bin',
    'harness-root': 'harness_root', 'operator-agent-dir': 'operator_agent_dir', 'api-key': 'api_key', server: 'server', socket: 'socket',
  };
  const out = new Set<string>();
  for (const f of set) if (map[f] !== undefined) out.add(map[f]);
  return out;
}

/** The Host-wide part every Cell's Config starts from (Go Main's `base`). */
export type HubBase = Omit<HubConfig, 'profile' | 'configPath' | 'startupFile' | 'mapping' | 'server' | 'apiKey' | 'pendingAPIKey' | 'pendingServer' | 'fileAPIKey' |
  'dataDir' | 'harnessRoot' | 'gitRemoteBase' | 'machineID' | 'executionDisabled' | 'hubMaxConcurrentJobs' | 'claudeBin'>;

/** Go cellConfig: one Cell's Config from the Host base and its file (throws the refusal; the identity half is E5's). */
export async function hubConfig(base: HubBase, inp: HubBuildInput): Promise<HubConfig> {
  const { hub, mapping } = validateHub(inp.file, inp.profile);
  const named = inp.profile !== DefaultProfile;
  const pinned = new Set(base.flagPinned);
  if (named) for (const key of ['server', 'api_key', 'machine_id']) pinned.delete(key);
  const dataDir = join(inp.hostRoot, 'cells', inp.profile);
  let server = (!named && inp.flagServer) || hub.server;
  const apiKey = (!named && inp.flagAPIKey) || hub.api_key || '';
  const heartbeatEveryMs = hub.heartbeat_every && !inp.flagHeartbeat ? durationMs(hub.heartbeat_every) : base.heartbeatEveryMs;
  const limit = base.maxConcurrent > 0 ? base.maxConcurrent : defaultMaxConcurrentJobs();
  const maxConcurrent = Math.min(limit, hub.max_jobs || limit);
  let seed = hub.machine_id ?? '';
  let explicit = seed !== '';
  if (!named && inp.flagMachineID !== '') {
    seed = inp.flagMachineID;
    explicit = true;
  }
  if (seed === '') seed = hostMachineID() + (named ? `-${inp.profile}` : '');
  const id = await assembleHubIdentity({
    profile: inp.profile,
    dataDir,
    server,
    apiKey,
    flagAPIKey: named ? '' : inp.flagAPIKey,
    seed,
    explicit,
  });
  server = id.server; // the recorded address while an address change drains
  let gitRemoteBase = inp.gitRemoteBase;
  if (gitRemoteBase === '' || named) gitRemoteBase = (server.endsWith('/') ? server.slice(0, -1) : server) + '/git';
  return {
    ...base,
    profile: inp.profile,
    configPath: inp.configPath,
    startupFile: inp.file,
    flagPinned: pinned,
    mapping,
    server,
    apiKey: id.apiKey,
    pendingAPIKey: id.pendingAPIKey,
    ...(id.pendingServer !== '' && { pendingServer: id.pendingServer }),
    fileAPIKey: id.fileAPIKey,
    claudeBin: inp.flagClaudeBin || resolveHost(inp.file.host).claude_bin,
    dataDir,
    harnessRoot: inp.harnessRoot !== '' ? join(inp.harnessRoot, 'cells', inp.profile) : '',
    executionDisabled: '',
    envWarnings: named ? [] : base.envWarnings,
    heartbeatEveryMs,
    defaultHeartbeatMs: base.heartbeatEveryMs,
    maxConcurrent,
    hubMaxConcurrentJobs: hub.max_jobs ?? 0,
    machineID: id.machineID,
    gitRemoteBase,
  };
}
