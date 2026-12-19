// antigravity.ts — the Antigravity access policy: the internal agy ACP permission point (auth-model §1.2, §2.3).
// It evaluates each session/request_permission at the actual tool call: command actions through matchCommand, write
// file scope through the real argument path. network: off cannot be enforced because search_web does not request a
// permission (0c device probe), so session admission and start refuse it; an undeclared Step defaults to network: off
// and is refused too. Interactive requests that need approval go to the human; unattended surfaces refuse them.

import { posix } from 'node:path';
import { expandActions, matchCommand } from './actions.ts';
import type { Access, Action, StepAccess } from './types.ts';
import type { AcpPermissionContext, AcpPermissionDecision, AcpPolicy } from '../adapters/acp.ts';
import { agyManagedEnv } from '../runtime/proc/env.ts';

const str = (v: unknown): string => typeof v === 'string' ? v : '';
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Why agy cannot run a point: network off has no request point to intercept (search_web is silent). */
export function agyNetworkRefusal(network: 'open' | 'off' | undefined): string | undefined {
  return network === 'open' ? undefined
    : 'Antigravity cannot enforce network: off: search_web does not request permission, so it cannot be blocked';
}

/** Session refusal: every point except network off is offered to the permission evaluator. */
export function agySessionRefusal(access: Access): string | undefined {
  return agyNetworkRefusal(access.network);
}

/** Step refusal: an undeclared Step keeps network: off and is refused; explicit open is the isolated test lane. */
export function agyStepRefusal(access: StepAccess | undefined): string | undefined {
  return agyNetworkRefusal(access?.network ?? 'off');
}

function toolKind(toolCall: Record<string, unknown>): string {
  return (str(toolCall.kind) || str(toolCall.title)).toLowerCase();
}

function toolArgs(toolCall: Record<string, unknown>): Record<string, unknown> {
  const args = toolCall.rawInput ?? toolCall.raw_input ?? toolCall.arguments ?? toolCall.input;
  if (isObj(args)) return args;
  if (typeof args === 'string') {
    try { const parsed: unknown = JSON.parse(args); if (isObj(parsed)) return parsed; } catch { /* plain repr */ }
    const command = /(?:CommandLine|command|cmd)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(args)?.[1] ??
      /(?:Path|path|file)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(args)?.[1];
    if (command) return { command };
  }
  return {};
}

function toolPath(args: Record<string, unknown>): string {
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'target_file', 'targetFile', 'file', 'filename', 'dir']) {
    if (typeof args[key] === 'string' && args[key] !== '') return args[key] as string;
  }
  for (const [key, value] of Object.entries(args)) {
    if (/^(?:path|file_path|filepath|target_file|targetfile|file|filename|dir)$/i.test(key) && typeof value === 'string' && value !== '') return value;
  }
  return '';
}

function toolCommand(args: Record<string, unknown>): string {
  for (const key of ['CommandLine', 'command', 'cmd', 'script']) {
    if (typeof args[key] === 'string') return args[key] as string;
    if (Array.isArray(args[key])) return (args[key] as unknown[]).map(str).join(' ');
  }
  for (const [key, value] of Object.entries(args)) {
    if (!/^(?:commandline|command|cmd|script)$/i.test(key)) continue;
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(str).join(' ');
  }
  return '';
}

function within(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function insideWorkspace(cwd: string, target: string): boolean {
  if (target === '') return false;
  return within(posix.resolve(cwd), posix.resolve(cwd, target));
}

/** How a tool call classifies: read, write, execute, web or unknown. */
export function agyToolClass(toolCall: Record<string, unknown>): 'read' | 'write' | 'execute' | 'web' | 'unknown' {
  const kind = toolKind(toolCall);
  if (/(search_web|web_search|web_fetch|fetch|web)/.test(kind)) return 'web';
  if (/(read|view|list|grep|search|glob|find)/.test(kind)) return 'read';
  if (/(edit|write|create|delete|remove|move|rename|patch|replace)/.test(kind)) return 'write';
  if (/(execute|command|shell|bash|run_command|run|terminal)/.test(kind)) return 'execute';
  return 'unknown';
}

function hit(command: string, actions: readonly Action[]) {
  if (command === '' || actions.length === 0) return undefined;
  return matchCommand(command, expandActions(actions))[0];
}

/** Evaluate one permission request against the effective session point or Step declaration. */
export function agyPermission(ctx: AcpPermissionContext): AcpPermissionDecision {
  if (ctx.step && (ctx.step.network ?? 'off') !== 'open') return 'deny';
  const ask = (): AcpPermissionDecision => ctx.unattended ? 'deny' : 'confirm';
  const access = ctx.step
    ? { autonomy: 'full' as const, files: ctx.step.files ?? 'any', network: ctx.step.network ?? 'off',
        confirm: [] as readonly Action[], deny: ctx.step.deny ?? [] }
    : ctx.access;
  const kind = agyToolClass(ctx.toolCall);
  if (kind === 'web') return access.network === 'open' ? 'allow' : 'deny';
  if (kind === 'read') return 'allow';
  if (kind === 'write') {
    const target = toolPath(toolArgs(ctx.toolCall));
    if (access.files === 'read-only') {
      if (!ctx.step || !insideWorkspace(ctx.cwd, target)) return 'deny';
      const repos = posix.resolve(ctx.cwd, 'repos');
      return within(repos, posix.resolve(ctx.cwd, target)) ? 'deny' : 'allow';
    }
    if (access.files === 'workspace' && !insideWorkspace(ctx.cwd, target)) return 'deny';
    if (ctx.step) return 'allow';
    return access.autonomy === 'ask' ? ask() : 'allow';
  }
  if (kind === 'execute') {
    const command = toolCommand(toolArgs(ctx.toolCall));
    if (command === '') return ask();
    if (hit(command, access.deny)) return 'deny';
    if (hit(command, access.confirm)) return ask();
    if (ctx.step) return 'allow';
    return access.autonomy === 'full' ? 'allow' : ask();
  }
  return ask();
}

export const antigravityPolicy: AcpPolicy = {
  sessionRefusal: agySessionRefusal,
  stepRefusal: agyStepRefusal,
  defaultMode: 'default',
  sessionParams: () => ({
    _meta: { antigravity: { systemPrompt: { append: 'Follow the workspace AGENTS.md and the step instructions.' } } },
  }),
  launch: input => ({ env: input.dispatch ? { ...agyManagedEnv } : { ...agyManagedEnv } }),
  permission: agyPermission,
};
