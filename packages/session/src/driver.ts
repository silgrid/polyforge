import { applyClaudeStep, compileClaudeStep, compilePiStep, EnvStepAccess, type StepAccess } from './access/index.ts';
import { ownerEnv, stepEnv } from './runtime/proc/stepenv.ts';
import type { Harness } from './store.ts';

export type Dispatch = {
  kind: 'step' | 'task';
  env: Readonly<Record<string, string>>;
  access?: StepAccess;
  capsuleDir?: string;
  secrets?: readonly string[];
};
export type EnvPolicy = Dispatch | { kind: 'interactive'; env?: Readonly<Record<string, string>> };

export function launchEnvironment(harness: Harness, profile: EnvPolicy, base: NodeJS.ProcessEnv, variables?: Readonly<Record<string, string>>) {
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
    settings: '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}',
    tools: profile.kind === 'step' ? 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Agent' : 'Bash,Read,Edit,Write,Glob,Grep,TodoWrite',
  }, compiled);
  return ['--safe-mode', '--setting-sources', 'user', '--settings', settings,
    '--tools', tools, '--allowedTools', tools, '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--strict-mcp-config', '--disable-slash-commands'];
}

export function piDispatch(profile: Dispatch, cwd: string) {
  const compiled = compilePiStep(profile.access, { capsuleDir: profile.capsuleDir ?? cwd });
  return { ...profile, env: { ...profile.env, ...(compiled.env ? { [EnvStepAccess]: compiled.env } : {}) } };
}
