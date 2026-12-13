import { applyClaudeStep, compileClaudeStep, compilePiStep, EnvStepAccess, type StepAccess } from './access/index.ts';
import { claudeIsolationArgs, claudeIsolationSettings, ClaudeStepTools, claudeToolArgs } from './runtime/spawn/claudespawn.ts';
import { ownerEnv, stepEnv } from './runtime/proc/stepenv.ts';
import type { StepAgentConfig } from './runtime/spawn/stepagentdir.ts';
import type { Harness } from './store.ts';
import { spawn } from 'node:child_process';

export function openClaude(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, probe = false, step = false) {
  const argv = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...args];
  const options = { cwd, env, detached: !probe };
  return step ? spawn(binary, argv, { ...options, stdio: 'pipe' })
    : spawn(binary, argv, { ...options, stdio: ['pipe', 'pipe', 'ignore'] });
}

export type Dispatch = {
  kind: 'step';
  onStartupExit?(cause: string): void;
  env: Readonly<Record<string, string>>;
  access?: StepAccess;
  capsuleDir?: string;
  stepAgent?: StepAgentConfig;
  stationPath?: string;
  commandPath?: string;
  secrets?: readonly string[];
};
export type EnvPolicy = Dispatch | { kind: 'interactive'; env?: Readonly<Record<string, string>> };

type TaskPolicy = Pick<Dispatch, 'env' | 'secrets'> & { kind: 'task' };
export function launchEnvironment(harness: Harness, profile: TaskPolicy, base: NodeJS.ProcessEnv, variables?: Readonly<Record<string, string>>): Record<string, string>;
export function launchEnvironment(harness: Harness, profile: EnvPolicy, base: NodeJS.ProcessEnv, variables?: Readonly<Record<string, string>>): NodeJS.ProcessEnv;
export function launchEnvironment(harness: Harness, profile: EnvPolicy | TaskPolicy, base: NodeJS.ProcessEnv, variables?: Readonly<Record<string, string>>) {
  if (profile.kind !== 'interactive') return stepEnv({
    base, secrets: profile.secrets ?? [], additions: { ...(harness === 'pi' ? ownerEnv(variables) : {}), ...profile.env },
  });
  const env = { ...base };
  for (const name of ['PF_STATION_PASSWORD', 'PI_WEB_PASSWORD', 'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR',
    ...(harness === 'pi' ? ['PF_PI_POLICY', 'PF_PI_POLICY_NONCE'] : ['CLAUDECODE', 'NODE_ENV', 'TMUX', 'TMUX_PANE'])]) delete env[name];
  return { ...env, ...variables, ...profile.env };
}

export function claudeDispatch(profile: Dispatch, cwd: string) {
  const compiled = compileClaudeStep(profile.access, { capsuleDir: profile.capsuleDir ?? cwd });
  const { settings, tools } = applyClaudeStep({
    settings: claudeIsolationSettings, tools: ClaudeStepTools,
  }, compiled);
  return [...claudeIsolationArgs(settings), ...claudeToolArgs(tools)];
}

export function piDispatch(profile: Dispatch, cwd: string) {
  const compiled = compilePiStep(profile.access, { capsuleDir: profile.capsuleDir ?? cwd });
  return { ...profile, env: { ...profile.env, ...(compiled.env ? { [EnvStepAccess]: compiled.env } : {}) } };
}
