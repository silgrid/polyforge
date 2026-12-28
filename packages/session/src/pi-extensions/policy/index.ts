/**
 * The access policy of a native Pi session whose authorization point is not allow-all (../PROTOCOL.md §12). A missing or
 * invalid policy throws while loading, so Pi does not start; a tool it does not know is blocked, and so is a call that
 * needs a confirmation where no one can answer it. PF_PI_POLICY is not a credential.
 *
 * Soft: a shell command can still write outside the workspace or run a denied action indirectly. It prevents accidents;
 * it is not a security boundary.
 */

import { homedir } from 'node:os';
import { POLICY_ENV, SUBAGENT_ENV, judge, parsePolicy, reasons } from './policy.ts';

// Only API that Pi 1.4.0 and 1.7.0 both declare.
export interface PolicyContext {
  cwd: string;
  mode?: string;
  hasUI: boolean;
  /** Aborting the run dismisses an open confirmation. */
  signal?: AbortSignal | undefined;
  ui: {
    notify(message: string, type?: 'info' | 'warning' | 'error'): void;
    confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
  };
}

export interface PolicyToolCall {
  toolName: string;
  input: unknown;
}

export type PolicyBlock = { block: true; reason: string };

export interface PolicyPi {
  on(event: 'tool_call', handler: (event: PolicyToolCall, ctx: PolicyContext) => Promise<PolicyBlock | undefined>): unknown;
}

/** `env` and `home` are for tests. */
export function registerPolicy(pi: PolicyPi, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): void {
  const step = env.PF_STEP_ACCESS;
  const text = step ?? env[POLICY_ENV];
  const policy = step ? { ...JSON.parse(step), autonomy: 'full', confirm: [], readOnlyTools: ['read', 'grep', 'find', 'ls'] } : parsePolicy(text);
  if (step && (policy?.version !== 1 || policy.actionsVersion !== 1 || !Array.isArray(policy.deny) ||
    !Array.isArray(policy.readOnlyRoots) || !(policy.writeRoots === null || Array.isArray(policy.writeRoots)))) {
    throw new Error('Invalid PF_STEP_ACCESS');
  }
  const subagent = env[SUBAGENT_ENV] === '1';

  pi.on('tool_call', async (event, ctx) => {
    const verdict = judge(policy, event.toolName, event.input, { cwd: ctx.cwd, home });
    if (verdict.kind === 'allow') return undefined;
    if (verdict.kind === 'block') return { block: true, reason: verdict.reason };
    // The parent never answers a subagent's dialog (subagents/rpc-child.ts): it would wait for ever.
    if (subagent) return { block: true, reason: reasons.subagent(event.toolName) };
    if (!ctx.hasUI) return { block: true, reason: reasons.noUi(event.toolName) };
    const confirmed = await ctx.ui.confirm(verdict.title, verdict.message, ctx.signal ? { signal: ctx.signal } : undefined);
    return confirmed === true ? undefined : { block: true, reason: reasons.declined(event.toolName) };
  });

}

export default function (pi: PolicyPi): void {
  registerPolicy(pi);
}
