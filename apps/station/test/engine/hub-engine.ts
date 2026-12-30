import { join } from 'node:path';

/** What `connect` needs of one AIHub, with no AIHub behind it. */
export function engine(root: string, claudeBin = 'claude', models: string[] = [], profile = 'default', bound = ['demo'], workspace = root) {
  const dataDir = join(root, 'data'), configDir = join(root, 'config'), factory = join(root, 'lanes');
  const client = {
    getWorkItem: async () => ({ id: 'wi', project: 'demo', status: 'ready' }),
    getWorkItemRaw: async () => Buffer.from('{}'),
  };
  const live = { getStepTimeout: () => 60_000_000_000n, getStallWindow: () => 0n, getDefaultModels: () => models,
    getClaudeBin: () => claudeBin, getAgentLanguage: () => 'zh', getStallWindowMs: () => 0 };
  const plan = {
    projects: () => bound, workspaces: () => [workspace], workspaceFor: () => workspace, projectsOf: (cwd: string) => cwd === workspace ? bound : [],
    matchWorkspace: (cwd: string) => cwd,
  };
  const cfg = {
    dataDir, machineID: 'm', configPath: join(configDir, 'config.toml'), hostDataDir: join(root, 'host'),
    workflowsDir: factory, hubMaxConcurrentJobs: 2, gitRemoteBase: join(root, 'remote'), harnessRoot: '',
    operatorAgentDir: '', operatorAgentDirExplicit: false, socketPath: join(root, 's'),
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, revalidateEveryMs: 0 },
  };
  return {
    profile, cfg, hub: client, live, plan: () => plan, core: { effectiveKey: 'fixture-key', pendingServer: '', ports: { hostPauseRefusal: () => null } },
    executionDisabled: () => false, execDisabledRefusal: () => null,
    sessionVerify: async () => ({ matches: false, status: 'ready' }),
  } as never;
}
