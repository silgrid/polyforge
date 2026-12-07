// cellconfig.ts — one Cell's assembled configuration (Go daemon.Config) and its assembly from the launch and the
// Cell's file (Go daemon/main.go: the base Config of Main, cellConfig, unusableModelSource, hostMachineID).
// The identity half of cellConfig (daemon id, identity domain, effective connection) is E5's assembleCellIdentity.
// (polyforge#286 dev.29 E6)

import { open } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { defaultMaxConcurrentJobs, DefaultProfile, ModelSourceShared, type Config, type Plan } from '@polyforge/pf-core/config';
import { cellDir, CellsDirName } from '@polyforge/pf-core/layout';
import { assembleCellIdentity } from '../cells/index.ts';

/** The execution-disabled reasons a Cell reports (Go cells.go:51-52). */
export const execDisabledNoWorkspace = 'no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload';
export const execDisabledNoModelSource = 'no model-credential source declared — set [model] source ("shared-default" or an absolute directory) in this Cell\'s file and restart the Host';

/** Go SupervisionConfig: the launch's supervision bounds (0 = the documented default). */
export interface SupervisionConfig {
  silenceWindowMs: number;
  toolWindowMs: number;
  stepTimeoutMs: number;
  stallWindowMs: number;
  modelErrorGraceMs: number;
  askWarmWindowMs: number;
  revalidateEveryMs: number;
}

/** Go daemon.Config: one Cell's assembled configuration. */
export interface CellConfig {
  profile: string;
  displayName: string;
  socketPath: string;
  /** the [daemon]/live keys an explicit launch flag pinned (Go FlagPinned) */
  flagPinned: ReadonlySet<string>;
  workflowsDir: string;
  piBin: string;
  claudeBin: string;
  operatorAgentDir: string;
  operatorAgentDirExplicit: boolean;
  python: string;
  containerEngine: string;
  maxConcurrent: number;
  cellMaxConcurrentJobs: number;
  recallTopK: number;
  /** the initial auto switch; null = the persisted switch wins */
  auto: boolean | null;
  heartbeatEveryMs: number;
  launcher: string;
  /** the retired POLYFORGE_* variables set to a differing value (GET /status env_warnings) */
  envWarnings: string[];
  supervision: SupervisionConfig;
  /** the Cell's file */
  configPath: string;
  /** the file-only baseline the Cell started from */
  startupFile: Config;
  mapping: Plan | null;
  server: string;
  apiKey: string;
  pendingAPIKey: string;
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
export interface CellBuildInput {
  profile: string;
  /** the Cell's file config (the Host file for default) */
  file: Config;
  hostRoot: string;
  configPath: string;
  /** the Host-only [daemon] harness_root ("" = the Cell dir) */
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

/** Go unusableModelSource: why a declared model-credential source directory cannot serve a Cell ("" = usable). */
export async function unusableModelSource(dir: string): Promise<string> {
  if (!isAbsolute(dir)) return `the declared model-credential source ${JSON.stringify(dir)} is not an absolute directory — fix [model] source in this Cell's file`;
  try {
    await (await open(join(dir, 'auth.json'), 'r')).close();
  } catch (err) {
    return `the declared model-credential source ${dir} is unusable (no readable auth.json: ${(err as Error).message}) — fix [model] source in this Cell's file`;
  }
  return '';
}

/** Go flagPinned: the [daemon]/live keys an explicit launch flag fixed. */
export function flagPinned(set: ReadonlySet<string>): Set<string> {
  const map: Record<string, string> = {
    'max-concurrent-jobs': 'max_concurrent_jobs', 'step-timeout': 'step_timeout', 'stall-window': 'stall_window', 'claude-bin': 'claude_bin',
    'harness-root': 'harness_root', 'operator-agent-dir': 'operator_agent_dir', 'api-key': 'api_key', server: 'server', socket: 'daemon_socket',
  };
  const out = new Set<string>();
  for (const f of set) if (map[f] !== undefined) out.add(map[f]);
  return out;
}

/** The Host-wide part every Cell's Config starts from (Go Main's `base`). */
export type CellBase = Omit<CellConfig, 'profile' | 'configPath' | 'startupFile' | 'mapping' | 'server' | 'apiKey' | 'pendingAPIKey' | 'fileAPIKey' |
  'dataDir' | 'harnessRoot' | 'gitRemoteBase' | 'machineID' | 'executionDisabled' | 'cellMaxConcurrentJobs' | 'claudeBin'>;

/** Go cellConfig: one Cell's Config from the Host base and its file (throws the refusal; the identity half is E5's). */
export async function cellConfig(base: CellBase, inp: CellBuildInput): Promise<CellConfig> {
  const c = inp.file;
  const named = inp.profile !== DefaultProfile;
  const supervision = { ...base.supervision };
  let operatorAgentDir = base.operatorAgentDir;
  let operatorAgentDirExplicit = base.operatorAgentDirExplicit;
  let executionDisabled = '';
  let auto = base.auto;
  let envWarnings = base.envWarnings;
  let server = c.server;
  let apiKey = c.apiKey;
  let claudeBin = c.claudeBin;
  const dataDir = cellDir(inp.hostRoot, inp.profile);
  if (named) {
    // a named Cell's knobs come from its own file only
    supervision.stepTimeoutMs = Number(c.daemon.stepTimeout / 1_000_000n);
    supervision.stallWindowMs = Number(c.daemon.stallWindow / 1_000_000n);
    supervision.askWarmWindowMs = Number(c.daemon.askWarmWindow / 1_000_000n);
    auto = null;
    envWarnings = [];
    if (c.modelSource === '') {
      executionDisabled = execDisabledNoModelSource;
      operatorAgentDir = join(dataDir, 'no-model-source');
      operatorAgentDirExplicit = false;
    } else if (c.modelSource !== ModelSourceShared) {
      const why = await unusableModelSource(c.modelSource);
      if (why !== '') {
        executionDisabled = why;
        operatorAgentDir = join(dataDir, 'no-model-source');
        operatorAgentDirExplicit = false;
      } else {
        operatorAgentDir = c.modelSource;
        operatorAgentDirExplicit = true;
      }
    }
  } else {
    if (inp.flagServer !== '') server = inp.flagServer;
    if (inp.flagAPIKey !== '') apiKey = inp.flagAPIKey;
    if (inp.flagClaudeBin !== '') claudeBin = inp.flagClaudeBin;
  }
  let heartbeatEveryMs = base.heartbeatEveryMs;
  if (c.daemon.heartbeatEvery > 0n && !inp.flagHeartbeat) heartbeatEveryMs = Number(c.daemon.heartbeatEvery / 1_000_000n);
  let maxConcurrent = base.maxConcurrent > 0 ? base.maxConcurrent : defaultMaxConcurrentJobs();
  if (c.daemon.cellMaxConcurrentJobs > 0 && c.daemon.cellMaxConcurrentJobs < maxConcurrent) maxConcurrent = c.daemon.cellMaxConcurrentJobs;
  // the Cell's machine identity: the launch flag for default, [daemon] machine_id, else the hostname default
  let seed = c.daemon.machineID;
  let explicit = seed !== '';
  if (!named && inp.flagMachineID !== '') {
    seed = inp.flagMachineID;
    explicit = true;
  }
  if (seed === '') seed = hostMachineID() + (named ? `-${inp.profile}` : '');
  const id = await assembleCellIdentity({
    profile: inp.profile,
    dataDir,
    server,
    apiKey,
    flagAPIKey: named ? '' : inp.flagAPIKey,
    seed,
    explicit,
  });
  let gitRemoteBase = inp.gitRemoteBase;
  if (gitRemoteBase === '' || named) gitRemoteBase = (server.endsWith('/') ? server.slice(0, -1) : server) + '/git';
  return {
    ...base,
    profile: inp.profile,
    configPath: inp.configPath,
    startupFile: c,
    mapping: c.mapping,
    server,
    apiKey: id.apiKey,
    pendingAPIKey: id.pendingAPIKey,
    fileAPIKey: id.fileAPIKey,
    claudeBin,
    dataDir,
    harnessRoot: inp.harnessRoot !== '' ? join(inp.harnessRoot, CellsDirName, inp.profile) : '',
    supervision,
    operatorAgentDir,
    operatorAgentDirExplicit,
    executionDisabled,
    auto,
    envWarnings,
    heartbeatEveryMs,
    maxConcurrent,
    cellMaxConcurrentJobs: c.daemon.cellMaxConcurrentJobs,
    machineID: id.machineID,
    gitRemoteBase,
  };
}
