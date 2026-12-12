// pi.ts — the Pi compilers (auth-model §2.2, §2.3).
//
// A session: the built-in `--tools` list (the native list; read-only drops edit and write) and the policy extension's
// input for any point other than allow-all — allow-all loads no policy extension, so its argv is the native one.
//
// A step: the PF_STEP_ACCESS value the step guard reads (an environment value, not a credential and not an entry
// point); nothing when the step changes nothing. network open has no Pi form: recorded as degraded (OD-WD10).

import { posix } from 'node:path';
import { actionsVersion, expandActions } from './actions.ts';
import { absoluteDir, absolutePath } from './normalize.ts';
import type {
  Access, Degradation, PiPolicyConfig, PiSessionCompiled, PiSessionContext, PiStepCompiled, PiStepPolicy, StepAccess,
  StepContext,
} from './types.ts';

/** The environment variable a Pi step's guard reads its compiled access from. */
export const EnvStepAccess = 'PF_STEP_ACCESS';

/** A native Pi session's built-in tools (dev.30 adapters/pi.ts nativeTools; the Bundle extensions' tools come on top). */
export const piSessionTools: readonly string[] = Object.freeze(['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question']);

/** The built-in tools that never change a file or run a command: they pass the policy unchecked. */
export const piReadOnlyTools: readonly string[] = Object.freeze(['read', 'grep', 'find', 'ls', 'ask_question']);

const piWriteTools: readonly string[] = Object.freeze(['edit', 'write']);

/** A session point → the Pi tool list and the policy extension's input. */
export function compilePiSession(access: Access, ctx: PiSessionContext): PiSessionCompiled {
  const tools = access.files === 'read-only' ? piSessionTools.filter(t => !piWriteTools.includes(t)) : piSessionTools;
  const allowAll = access.autonomy === 'full' && access.files === 'any' && access.network === 'open' &&
    access.confirm.length === 0 && access.deny.length === 0;
  if (allowAll) return { tools };
  const policy: PiPolicyConfig = {
    version: 1,
    actionsVersion,
    autonomy: access.autonomy,
    files: access.files,
    // a path the extension compares by its real path, never a glob: a cwd like `/workspace/demo (2)` is fine here
    writeRoots: access.files === 'any' ? null : access.files === 'read-only' ? [] : [absolutePath('cwd', ctx.cwd)],
    network: access.network,
    confirm: expandActions(access.confirm.filter(a => !access.deny.includes(a))),
    deny: expandActions(access.deny),
    readOnlyTools: [...new Set([...piReadOnlyTools, ...(ctx.readOnlyTools ?? [])])],
    unknownTools: 'deny',
  };
  return { tools, policy };
}

/** A step's access → the PF_STEP_ACCESS value. undefined or nothing to enforce: no variable. */
export function compilePiStep(access: StepAccess | undefined, ctx: StepContext): PiStepCompiled {
  const degraded: Degradation[] = [];
  if (access === undefined) return { harness: 'pi', degraded };
  // Pi has no web tool and its shell reaches the network either way: open changes nothing
  if (access.network === 'open') degraded.push({ key: 'network', value: 'open', reason: 'step-pi-network-open' });
  const files = access.files ?? 'any';
  const deny = access.deny ?? [];
  if (files === 'any' && deny.length === 0) return { harness: 'pi', degraded };
  const capsule = files === 'any' ? '' : absoluteDir('capsuleDir', ctx.capsuleDir);
  const policy: PiStepPolicy = {
    version: 1,
    actionsVersion,
    files,
    // workspace: every write under the capsule; read-only: no write under its repos/ (artifacts/ stays writable)
    writeRoots: files === 'workspace' ? [capsule] : null,
    readOnlyRoots: files === 'read-only' ? [posix.join(capsule, 'repos')] : [],
    deny: expandActions(deny),
  };
  return { harness: 'pi', policy, env: JSON.stringify(policy), degraded };
}
