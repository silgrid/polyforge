// antigravity.ts — the Antigravity registration: facts, command (`agy acp`), access policy, ACP adapter factory,
// system-prompt append metadata and default mode.

import { harnessFacts, type HarnessFacts } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { createAcpAdapter, type AcpPolicy, type SelectAcp } from '../adapters/acp.ts';
import { antigravityPolicy } from '../access/antigravity.ts';
import { launchEnvironment } from '../driver.ts';
import { agyStepEnv } from '../runtime/proc/stepenv.ts';

export const antigravityId = 'antigravity' as const;
export const agyCommand = 'agy' as const;
export const AntigravitySystemPromptAppend = 'Follow the instructions in the prompt.';
export const antigravityDefaultMode = 'default';
export const antigravityModes = ['default', 'accept-edits', 'plan'] as const;

/** The public Antigravity facts (task and draft stay off until their tools are verified). */
export const antigravityFacts: HarnessFacts = harnessFacts.antigravity;

export interface AntigravityRegistration {
  id: typeof antigravityId;
  command: typeof agyCommand;
  args: readonly string[];
  facts: HarnessFacts;
  policy: AcpPolicy;
  defaultMode: string;
  modes: readonly string[];
  systemPromptAppend: string;
  adapter: ReturnType<typeof createAcpAdapter>;
}

const acpPolicy: AcpPolicy = {
  ...antigravityPolicy,
  environment(input, extra) {
    if (input.dispatch?.kind === 'step') {
      return agyStepEnv({ base: process.env, secrets: input.dispatch.secrets ?? [],
        additions: { ...extra, ...input.dispatch.env } });
    }
    return { ...launchEnvironment('antigravity', { kind: 'interactive', env: input.env }, process.env, extra),
      [sessionMarker]: input.id };
  },
};

/** The adapter factory: inject the selected agy command and the vendor ACP policy. */
export function createAntigravityAdapter(select: SelectAcp, available?: () => boolean | Promise<boolean>) {
  return createAcpAdapter(select, { args: ['acp'], policy: acpPolicy, ...(available ? { available } : {}) });
}

/** One registration assembly for factories and tests. */
export function createAntigravityRegistration(select: SelectAcp): AntigravityRegistration {
  return {
    id: antigravityId, command: agyCommand, args: Object.freeze(['acp']), facts: antigravityFacts,
    policy: antigravityPolicy, defaultMode: antigravityDefaultMode, modes: antigravityModes,
    systemPromptAppend: AntigravitySystemPromptAppend, adapter: createAntigravityAdapter(select),
  };
}
