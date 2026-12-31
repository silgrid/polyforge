import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { GroupData, GroupMgmt, type Command } from './command.ts';
import { stepDaemonIDEnv, stepMarkerEnv, ActorButler, ActorEnv, isButler } from '@polyforge/execution';
import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

const trim = (v: string | undefined): string => trimSpace(v ?? '');

export { stepDaemonIDEnv, stepMarkerEnv };

const callBoundEnvs = ['BASH_MAX_TIMEOUT_MS', 'PF_TOOL_WINDOW_MS'] as const;
export const maxCallMs = 60 * 60_000;

export function callBoundMs(env: Env): number {
  let bound = 0;
  for (const name of callBoundEnvs) {
    const n = Number((env[name] ?? '').trim());
    if (Number.isInteger(n) && n > 0 && (bound === 0 || n < bound)) bound = n;
  }
  return bound;
}

export function stepModeNote(env: Env): string {
  return `step mode: ${stepMarkerEnv}=${env[stepMarkerEnv] ?? ''} and ${stepDaemonIDEnv}=${env[stepDaemonIDEnv] ?? ''} are set — unset both if this is not a workflow step`;
}

const stepRefused = new Set(['doctor', 'run']), stepAgent = new Set(['self', 'list', 'show', 'start', 'stop']);

export function stepRefusal(cmd: Command, env: Env, args: readonly string[] = []): PfError | null {
  const action = args[0] ?? '';
  if (cmd.name === 'agent') return stepAgent.has(action) ? null : stepAccessRefusal(cmd.name, env);
  if (cmd.name === 'msg') {
    if (action === 'send' || action === 'reply' || action === 'status') return null;
    if (action === 'inbox' && args.some(arg => arg === '--agent' || arg.startsWith('--agent='))) return null;
    return stepAccessRefusal(cmd.name, env);
  }
  if (cmd.group !== GroupData && cmd.group !== GroupMgmt && !stepRefused.has(cmd.name)) return null;
  return stepAccessRefusal(cmd.name, env);
}

export function stepAccessRefusal(verb: string, env: Env): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (${stepModeNote(env)})`);
}

const taskAllowed = new Set(['recall', 'memory', 'watch', 'version']);

export function taskRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (taskAllowed.has(cmd.name)) return null;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${args.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) and watch snapshots (\`pf watch <wi> --once\`) only (PF_TASK_ID=${env.PF_TASK_ID ?? ''} is set — unset it if this is not a task)`);
}

export function butlerRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (!isButler(env)) return null;
  if (!trim(env.PF_BUTLER_TOKEN)) return new PfError(ERROR_CODES.ErrDaemonForbidden, '这个会话推进的工单或运行已经结束，它的 pf 用不了了：照记得的和运行目录里的文件回答，怎么结束的看那里 ledger.jsonl 的最后一行');
  const action = args.find((a) => !a.startsWith('-')) ?? '';
  const release = cmd.name === 'file' && action === 'release';
  if (cmd.name !== 'aihub' && cmd.name !== 'feedback' && !release) return null;
  const what = release ? 'file release' : cmd.name;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${what} refused to the butler (${ActorEnv}=${ActorButler}): it is a person's to run — ask the owner`);
}

export function profileFlagRefusal(profile: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `--profile ${profile} refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records`);
}
