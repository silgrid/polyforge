import { posix } from 'node:path';
import { actionsVersion, expandActions } from './actions.ts';
import { absoluteDir, absolutePath } from './normalize.ts';
import type {
  Access, PiPolicyConfig, PiSessionCompiled, PiSessionContext, PiStepCompiled, PiStepPolicy, StepAccess,
  StepContext,
} from './types.ts';

export const EnvStepAccess = 'PF_STEP_ACCESS';

export const piSessionTools: readonly string[] = Object.freeze(['read', 'bash', 'grep', 'find', 'ls', 'edit', 'write', 'ask_question']);

export const piReadOnlyTools: readonly string[] = Object.freeze(['read', 'grep', 'find', 'ls', 'ask_question']);

const piWriteTools: readonly string[] = Object.freeze(['edit', 'write']);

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
    writeRoots: access.files === 'any' ? null : access.files === 'read-only' ? [] : [absolutePath('cwd', ctx.cwd)],
    network: access.network,
    confirm: expandActions(access.confirm.filter(a => !access.deny.includes(a))),
    deny: expandActions(access.deny),
    readOnlyTools: [...new Set([...piReadOnlyTools, ...(ctx.readOnlyTools ?? [])])],
    unknownTools: 'deny',
  };
  return { tools, policy };
}

export function compilePiStep(access: StepAccess | undefined, ctx: StepContext): PiStepCompiled {
  if (access === undefined) return { harness: 'pi' };
  const files = access.files ?? 'any';
  const deny = access.deny ?? [];
  if (files === 'any' && deny.length === 0) return { harness: 'pi' };
  const capsule = files === 'any' ? '' : absoluteDir('capsuleDir', ctx.capsuleDir);
  const policy: PiStepPolicy = {
    version: 1,
    actionsVersion,
    files,
    writeRoots: files === 'workspace' ? [capsule] : null,
    readOnlyRoots: files === 'read-only' ? [posix.join(capsule, 'repos')] : [],
    deny: expandActions(deny),
  };
  return { harness: 'pi', policy, env: JSON.stringify(policy) };
}
