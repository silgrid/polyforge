/**
 * polyforge-policy: the access policy of a native Pi session whose authorization point is not "allow all"
 * (polyforge#286 dev.31 AUTH-PI; design auth-model §2.2; host protocol ../PROTOCOL.md §12).
 *
 * Loaded with `pi -e <station>/pi-extensions/policy/index.ts`; PF_PI_POLICY carries the policy (compilePiSession's
 * PiPolicyConfig as JSON) and PF_PI_POLICY_NONCE the launch's nonce — neither is a credential, and this extension
 * opens no route, socket or file. The idea follows Pi's permission-gate example (a `tool_call` handler that asks or
 * blocks); ./policy.ts judges each call.
 *
 * What it guarantees:
 * 1. A tool it does not know is blocked: only read-only tools pass unchecked; a command (bash, bg_run), a file write
 *    (edit, write) and the Bundle's acting tools (Agent, steer_subagent, bg_stop) are judged by the policy.
 * 2. A missing or invalid policy throws while loading, so Pi does not start (never a session without its policy).
 * 3. A subagent of the session runs it too (the child's environment carries both variables); there no one can
 *    answer a confirmation, so a call that needs one is blocked.
 * 4. The startup proof: at session_start (RPC mode) one notify `{polyforgeExtension: 'policy', nonce, digest, tools,
 *    hasUI}`; digest is the SHA-256 of PF_PI_POLICY's bytes, tools the active tool names. The host marks the point
 *    in effect only when they are what it launched.
 * 5. Without a dialog-capable UI (`ctx.hasUI` false) a call that needs a confirmation is blocked.
 *
 * Soft: a shell command can still write outside the workspace or run a denied action indirectly. It prevents
 * accidents; it is not a security boundary.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { POLICY_ENV, POLICY_NONCE_ENV, SUBAGENT_ENV, judge, parsePolicy, reasons } from './policy.ts';

/** The name the startup proof carries. */
export const POLICY_EXTENSION = 'policy';

// ---- The slice of Pi's extension API this extension uses (Pi 1.4.0 and 1.7.0 both declare it) ----------------------

export interface PolicyContext {
  cwd: string;
  mode?: string;
  hasUI: boolean;
  /** The run's abort signal: aborting the run dismisses an open confirmation. */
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
  on(event: 'session_start', handler: (event: unknown, ctx: PolicyContext) => void): unknown;
  getActiveTools(): string[];
}

/** The startup proof's notify message (JSON). */
export interface StartupProof {
  polyforgeExtension: typeof POLICY_EXTENSION;
  nonce: string;
  digest: string;
  tools: string[];
  hasUI: boolean;
}

/** The startup proof's digest of a policy: SHA-256 of the PF_PI_POLICY value's UTF-8 bytes, hex. */
export function policyDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Registers the policy on `pi`; `env` and `home` are for tests. Throws (Pi then does not start) without a valid policy. */
export function registerPolicy(pi: PolicyPi, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): void {
  const step = env.PF_STEP_ACCESS;
  const text = step ?? env[POLICY_ENV];
  const nonce = step ? 'step' : env[POLICY_NONCE_ENV];
  if (!nonce) throw new Error(`Invalid ${POLICY_NONCE_ENV}: missing`);
  const policy = step ? { ...JSON.parse(step), autonomy: 'full', confirm: [], readOnlyTools: ['read', 'grep', 'find', 'ls'] } : parsePolicy(text);
  if (step && (policy?.version !== 1 || policy.actionsVersion !== 1 || !Array.isArray(policy.deny) ||
    !Array.isArray(policy.readOnlyRoots) || !(policy.writeRoots === null || Array.isArray(policy.writeRoots)))) {
    throw new Error('Invalid PF_STEP_ACCESS');
  }
  const digest = policyDigest(text!);
  const subagent = env[SUBAGENT_ENV] === '1';

  pi.on('tool_call', async (event, ctx) => {
    const verdict = judge(policy, event.toolName, event.input, { cwd: ctx.cwd, home });
    if (verdict.kind === 'allow') return undefined;
    if (verdict.kind === 'block') return { block: true, reason: verdict.reason };
    // the parent never answers a subagent's dialog (subagents/rpc-child.ts): it would wait for ever
    if (subagent) return { block: true, reason: reasons.subagent(event.toolName) };
    if (!ctx.hasUI) return { block: true, reason: reasons.noUi(event.toolName) };
    const confirmed = await ctx.ui.confirm(verdict.title, verdict.message, ctx.signal ? { signal: ctx.signal } : undefined);
    return confirmed === true ? undefined : { block: true, reason: reasons.declined(event.toolName) };
  });

  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== undefined && ctx.mode !== 'rpc') return;
    const proof: StartupProof = { polyforgeExtension: POLICY_EXTENSION, nonce, digest, tools: pi.getActiveTools(), hasUI: ctx.hasUI };
    ctx.ui.notify(JSON.stringify(proof), 'info');
  });
}

export default function (pi: PolicyPi): void {
  registerPolicy(pi);
}
