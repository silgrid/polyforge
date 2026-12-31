// agy's search_web requests no permission, so `network: off` cannot be enforced and is refused.

import { permit } from './permit.ts';
import type { Access, StepAccess } from './types.ts';
import type { AcpPermissionContext, AcpPermissionDecision, AcpPolicy } from '../adapters/acp.ts';
import { ASK_IN_REPLY_RULES, rulesOf, sessionRules } from '../adapters/session-rules.ts';
import { agyManagedEnv } from '@polyforge/contract';

const str = (v: unknown): string => typeof v === 'string' ? v : '';
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

export function agyNetworkRefusal(network: 'open' | 'off' | undefined): string | undefined {
  return network === 'open' ? undefined
    : 'Antigravity cannot enforce network: off: search_web does not request permission, so it cannot be blocked';
}

export function agySessionRefusal(access: Access): string | undefined {
  return agyNetworkRefusal(access.network);
}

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
    try { const parsed: unknown = JSON.parse(args); if (isObj(parsed)) return parsed; } catch {}
    const command = /(?:CommandLine|command|cmd)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(args)?.[1] ??
      /(?:Path|path|file)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(args)?.[1];
    if (command) return { command };
  }
  return {};
}

function toolPath(args: Record<string, unknown>): string {
  for (const name of ['path', 'file_path', 'filepath', 'target_file', 'targetfile', 'file', 'filename', 'dir']) {
    for (const [key, value] of Object.entries(args)) {
      if (key.toLowerCase() === name && typeof value === 'string' && value !== '') return value;
    }
  }
  return '';
}

function toolCommand(args: Record<string, unknown>): string {
  for (const name of ['commandline', 'command', 'cmd', 'script']) {
    for (const [key, value] of Object.entries(args)) {
      if (key.toLowerCase() !== name) continue;
      if (typeof value === 'string') return value;
      if (Array.isArray(value)) return value.map(str).join(' ');
    }
  }
  return '';
}

export function agyToolClass(toolCall: Record<string, unknown>): 'read' | 'write' | 'execute' | 'web' | 'unknown' {
  const kind = toolKind(toolCall);
  if (/(search_web|web_search|web_fetch|fetch|web)/.test(kind)) return 'web';
  if (/(read|view|list|grep|search|glob|find)/.test(kind)) return 'read';
  if (/(edit|write|create|delete|remove|move|rename|patch|replace)/.test(kind)) return 'write';
  if (/(execute|command|shell|bash|run_command|run|terminal)/.test(kind)) return 'execute';
  return 'unknown';
}

export function agyPermission(ctx: AcpPermissionContext): AcpPermissionDecision {
  if (ctx.step && (ctx.step.network ?? 'off') !== 'open') return 'deny';
  const args = toolArgs(ctx.toolCall);
  return permit({ kind: agyToolClass(ctx.toolCall), paths: [toolPath(args)], command: toolCommand(args) }, ctx);
}

export const antigravityPolicy: AcpPolicy = {
  sessionRefusal: agySessionRefusal,
  stepRefusal: agyStepRefusal,
  defaultMode: 'default',
  sessionParams: ({ dispatch, kind, agentPrompt, agents, carried }) => {
    const rules = kind === 'butler' ? ASK_IN_REPLY_RULES : rulesOf('antigravity');
    const append = dispatch ? 'Follow the instructions in the prompt.' : sessionRules(kind, agentPrompt, rules, agents, carried);
    return { _meta: { antigravity: { systemPrompt: { append } } } };
  },
  launch: () => ({ env: { ...agyManagedEnv } }),
  permission: agyPermission,
  command: toolCall => toolCommand(toolArgs(toolCall)),
};
