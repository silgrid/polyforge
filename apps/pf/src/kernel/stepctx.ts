// stepctx.ts — `pf` inside a workflow step or a task agent
// (Go: internal/polyforge/cli/stepctx.go and cli.go:304-378).
// Step mode = PF_WI_ID and PF_DAEMON_ID both set; task mode = PF_TASK_ID
// and PF_DAEMON_ID (a process carrying both families is a step). A step
// cannot use data or management commands except to message its butler;
// a task runs recall, memory, watch and version only; neither may name a Cell (--profile). The
// station enforces the same on its side by the step/task token; these
// refusals are the accident guard before any wire call.

import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { GroupData, GroupMgmt, type Command } from './command.ts';
import { stepDaemonIDEnv, stepMarkerEnv, ActorButler, ActorEnv, isButler } from '@polyforge/execution';
import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

const trim = (v: string | undefined): string => trimSpace(v ?? '');

export { stepDaemonIDEnv, stepMarkerEnv };

/** The call bounds of a step's shell (claude's Bash maximum, the station's tool window), both in ms. */
const callBoundEnvs = ['BASH_MAX_TIMEOUT_MS', 'PF_TOOL_WINDOW_MS'] as const;
/** The bound of a call whose environment declares none. */
export const maxCallMs = 60 * 60_000;

/** The tightest call bound the step's environment declares (0 = none). */
export function callBoundMs(env: Env): number {
  let bound = 0;
  for (const name of callBoundEnvs) {
    const n = Number((env[name] ?? '').trim());
    if (Number.isInteger(n) && n > 0 && (bound === 0 || n < bound)) bound = n;
  }
  return bound;
}

/** Go stepModeNote. */
export function stepModeNote(env: Env): string {
  return `step mode: ${stepMarkerEnv}=${env[stepMarkerEnv] ?? ''} and ${stepDaemonIDEnv}=${env[stepDaemonIDEnv] ?? ''} are set — unset both if this is not a workflow step`;
}

const stepRefused = new Set(['doctor', 'run']);

export function stepRefusal(cmd: Command, env: Env, args: readonly string[] = []): PfError | null {
  const action = args[0] ?? '';
  if (cmd.name === 'agent') return action === 'self' || action === 'list' || action === 'show' ? null : stepAccessRefusal(cmd.name, env);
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

/** Go taskAllowed: the read verbs a task agent may run. */
const taskAllowed = new Set(['recall', 'memory', 'watch', 'version']);

/** Go taskRefusal: DAEMON-403 for every verb but the task's reads; null = allowed. args = the verb and its tail. */
export function taskRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (taskAllowed.has(cmd.name)) return null;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${args.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`) and watch snapshots (\`pf watch <wi> --once\`) only (PF_TASK_ID=${env.PF_TASK_ID ?? ''} is set — unset it if this is not a task)`);
}

/** DAEMON-403 for what the butler leaves to a person; null = allowed. args = the verb's tail. */
export function butlerRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (!isButler(env)) return null;
  if (!trim(env.PF_BUTLER_TOKEN)) return new PfError(ERROR_CODES.ErrDaemonForbidden, 'missing station token for the butler');
  const action = args.find((a) => !a.startsWith('-')) ?? '';
  const release = cmd.name === 'file' && action === 'release';
  if (cmd.name !== 'aihub' && cmd.name !== 'feedback' && !release) return null;
  const what = release ? 'file release' : cmd.name;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${what} refused to the butler (${ActorEnv}=${ActorButler}): it is a person's to run — ask the owner`);
}

/** cli.go:373-378: --profile refused inside a step or task (DAEMON-403). */
export function profileFlagRefusal(profile: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `--profile ${profile} refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records`);
}
