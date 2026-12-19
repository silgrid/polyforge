// antigravity.ts — the internal Antigravity registration: facts, command (`agy acp`), access policy, ACP adapter factory,
// system-prompt append metadata and default mode. It is injected into the registry/factory by tests and a later
// release; the public CandidateHarness set and product candidates stay unchanged in this unit.

import type { HarnessFacts } from '@polyforge/contract';
import { createAcpAdapter, type AcpPolicy, type SelectAcp } from '../adapters/acp.ts';
import { antigravityPolicy } from '../access/antigravity.ts';
import { launchEnvironment } from '../driver.ts';
import { agyStepEnv } from '../runtime/proc/stepenv.ts';

export const antigravityId = 'antigravity' as const;
export const agyCommand = 'agy' as const;
export const AntigravitySystemPromptAppend = 'Follow the workspace AGENTS.md and the step instructions.';
export const antigravityDefaultMode = 'default';
export const antigravityModes = ['default', 'accept-edits', 'plan'] as const;

/** Static facts for the internal path: task and draft stay off until the device probes pass. */
export const antigravityFacts: HarnessFacts = Object.freeze({
  displayName: 'Antigravity', pickerName: 'Antigravity', command: agyCommand,
  efforts: Object.freeze([]), effortFlag: null,
  uses: Object.freeze({ interactive: true, step: true, butler: true, task: false, draft: false }),
  install: 'external', login: 'none',
  model: Object.freeze({ requiresProvider: false, effortTiming: 'runtime' }),
  features: Object.freeze({ fork: false, resume: true, backgroundTasks: false, subagents: false, usage: true }),
});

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
    return launchEnvironment('antigravity', { kind: 'interactive', env: input.env }, process.env, extra) as Record<string, string>;
  },
};

/** The adapter factory: inject the selected agy command and the vendor ACP policy. */
export function createAntigravityAdapter(select: SelectAcp) {
  return createAcpAdapter(select, { args: ['acp'], policy: acpPolicy });
}

/** One internal registration assembly for tests/factories, without adding it to the public candidate list. */
export function createAntigravityRegistration(select: SelectAcp): AntigravityRegistration {
  return {
    id: antigravityId, command: agyCommand, args: Object.freeze(['acp']), facts: antigravityFacts,
    policy: antigravityPolicy, defaultMode: antigravityDefaultMode, modes: antigravityModes,
    systemPromptAppend: AntigravitySystemPromptAppend, adapter: createAntigravityAdapter(select),
  };
}
