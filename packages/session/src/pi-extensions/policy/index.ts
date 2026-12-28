import { homedir } from 'node:os';
import { POLICY_ENV, SUBAGENT_ENV, judge, parsePolicy, reasons } from './policy.ts';

export interface PolicyContext {
  cwd: string;
  mode?: string;
  hasUI: boolean;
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
    // The parent never answers a subagent's dialog: it would wait for ever.
    if (subagent) return { block: true, reason: reasons.subagent(event.toolName) };
    if (!ctx.hasUI) return { block: true, reason: reasons.noUi(event.toolName) };
    const confirmed = await ctx.ui.confirm(verdict.title, verdict.message, ctx.signal ? { signal: ctx.signal } : undefined);
    return confirmed === true ? undefined : { block: true, reason: reasons.declined(event.toolName) };
  });

}

export default function (pi: PolicyPi): void {
  registerPolicy(pi);
}
