// stepctx.ts — `pf` inside a workflow step or a task agent (polyforge#286
// dev.29 C0; Go: internal/polyforge/cli/stepctx.go and cli.go:304-378).
// Step mode = PF_WI_ID and PF_DAEMON_ID both set; task mode = PF_TASK_ID
// and PF_DAEMON_ID (a process carrying both families is a step). A step
// runs `pf step` and the non-data, non-management verbs only (doctor and
// profile refused too); a task runs recall, memory, watch, version,
// `pf task queue` and `pf task analysis-write` only; neither may name a Cell (--profile). The
// station enforces the same on its side by the step/task token; these
// refusals are the accident guard before any wire call.

import { ERROR_CODES } from '../../../../packages/contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { GroupData, GroupMgmt, type Command } from './command.ts';
import { trimSpace } from '@polyforge/contract/host';

type Env = Readonly<Record<string, string | undefined>>;

export const stepMarkerEnv = 'PF_WI_ID';
export const stepDaemonIDEnv = 'PF_DAEMON_ID';

const trim = (v: string | undefined): string => trimSpace(v ?? '');

/** Go stepWorkItem: PF_WI_ID when both markers are set, else "". */
export function stepWorkItem(env: Env): string {
  const wi = trim(env[stepMarkerEnv]);
  if (wi === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return wi;
}

/** Go taskProcessID: PF_TASK_ID when PF_DAEMON_ID is set too, else "". */
export function taskProcessID(env: Env): string {
  const id = trim(env.PF_TASK_ID);
  if (id === '' || trim(env[stepDaemonIDEnv]) === '') return '';
  return id;
}

/** Go stepModeNote. */
export function stepModeNote(env: Env): string {
  return `step mode: ${stepMarkerEnv}=${env[stepMarkerEnv] ?? ''} and ${stepDaemonIDEnv}=${env[stepDaemonIDEnv] ?? ''} are set — unset both if this is not a workflow step`;
}

/** Go stepRefused: the verbs outside the data/management groups a step may not run. */
const stepRefused = new Set(['doctor', 'profile', 'run']);

/** Go stepRefusal: DAEMON-403 for a data/management verb, doctor or profile inside a step; null = allowed. */
export function stepRefusal(cmd: Command, env: Env, action?: string): PfError | null {
  if (cmd.name === 'msg' && action === 'send') return null;
  if (cmd.group !== GroupData && cmd.group !== GroupMgmt && !stepRefused.has(cmd.name)) return null;
  return stepAccessRefusal(cmd.name, env);
}

export function stepAccessRefusal(verb: string, env: Env): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${verb} refused inside a workflow step: step agents hold no aihub access — a step's one entry is \`pf step\` (\`pf step recall\`, \`pf step memory show\`, \`pf step remember\`, \`pf step hub\`), which the daemon mediates (${stepModeNote(env)})`);
}

/** Go taskAllowed: the read verbs a task agent may run. */
const taskAllowed = new Set(['recall', 'memory', 'watch', 'version']);

/** Go taskRefusal: DAEMON-403 for every verb but the task's reads, `task queue` and `task analysis-write`; null = allowed. args = the verb and its tail. */
export function taskRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (taskAllowed.has(cmd.name)) return null;
  if (cmd.name === 'task' && args.length > 1 && (args[1] === 'analysis-write' || args[1] === 'queue')) return null;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${args.join(' ')} refused inside a task agent: a task reads memories (\`pf recall\`, \`pf memory show\`), watch snapshots (\`pf watch <wi> --once\`), its project's work items (\`pf task queue\`) and, for a running analysis task, writes its own draft (\`pf task analysis-write\`) only (PF_TASK_ID=${env.PF_TASK_ID ?? ''} is set — unset it if this is not a task)`);
}

/** The variable the butler's session runs pf under; its value names the actor. */
export const ActorEnv = 'PF_ACTOR';
export const ActorButler = 'butler';

/** Whether this pf runs as the butler. */
export function isButler(env: Env): boolean {
  return env[ActorEnv] === ActorButler;
}

/** The verbs, and the verb actions, the butler leaves to a person: the hub's own administration, the config, the
 * release, keys and users. A guard against a slip of the butler, not a security boundary. */
const butlerRefusedVerbs = new Set(['aihub', 'api-keys', 'users']);
const butlerRefusedActions: Readonly<Record<string, readonly string[]>> = { config: ['set', 'unset'], file: ['release'] };

/** DAEMON-403 for what the butler leaves to a person; null = allowed. args = the verb's tail. */
export function butlerRefusal(cmd: Command, args: readonly string[], env: Env): PfError | null {
  if (!isButler(env)) return null;
  if (!trim(env.PF_BUTLER_TOKEN)) return new PfError(ERROR_CODES.ErrDaemonForbidden, 'missing station token for the butler');
  const action = args.find((a) => !a.startsWith('-')) ?? '';
  if (!butlerRefusedVerbs.has(cmd.name) && !(butlerRefusedActions[cmd.name] ?? []).includes(action)) return null;
  const what = butlerRefusedVerbs.has(cmd.name) ? cmd.name : `${cmd.name} ${action}`;
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `pf ${what} refused to the butler (${ActorEnv}=${ActorButler}): it is a person's to run — ask the owner`);
}

/** cli.go:373-378: --profile refused inside a step or task (DAEMON-403). */
export function profileFlagRefusal(profile: string): PfError {
  return new PfError(ERROR_CODES.ErrDaemonForbidden, `--profile ${profile} refused inside a workflow step or task: an agent acts only within its owning Cell, which the daemon resolves from its own records`);
}

/** A dispatched process never chooses a different actor's identity. */
export function stationToken(env: Env): string {
  if (stepWorkItem(env)) return trim(env.PF_STEP_TOKEN);
  if (taskProcessID(env)) return trim(env.PF_TASK_TOKEN);
  return isButler(env) ? trim(env.PF_BUTLER_TOKEN) : '';
}
