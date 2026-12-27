// antigravity.ts — the Antigravity registration: facts, command (`agy acp`), access policy, ACP adapter factory,
// system-prompt append metadata and default mode.

import { harnessFacts, type HarnessFacts } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { createAcpAdapter, type AcpCatalogCleanup, type AcpPolicy, type SelectAcp } from '../adapters/acp.ts';
import { antigravityPolicy } from '../access/antigravity.ts';
import { agyAccount } from '../agy-account.ts';
import { launchEnvironment } from '../driver.ts';
import { agyStepEnv } from '../runtime/proc/stepenv.ts';
import { runCommand } from './account/command-sign-in.ts';

export const antigravityId = 'antigravity' as const;
export const agyCommand = 'agy' as const;
export const AntigravitySystemPromptAppend = 'Follow the instructions in the prompt.';
export const antigravityDefaultMode = 'default';
export const antigravityModes = ['default', 'accept-edits', 'plan'] as const;

/** The public Antigravity facts (task stays off until its tools are verified). */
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

/** Removes the one session a model catalog read created; a failure logs one line and is not retried. */
export function agyCatalogCleanup({ sessionId, command, cwd, env, accountArgs, timeoutMs }: AcpCatalogCleanup): void {
  const { result } = runCommand(command, [...accountArgs, 'conversations', 'clean', '--yes', sessionId], {
    env, cwd, timeout: timeoutMs, signal: new AbortController().signal,
  });
  void result.then(({ code }) => {
    if (code === null) console.warn(`[antigravity] 清理模型列表会话失败：超过 ${timeoutMs / 1000} 秒没结束，已停掉`);
    else if (code !== 0) console.warn(`[antigravity] 清理模型列表会话失败：退出码 ${String(code)}`);
  }, error => {
    console.warn(`[antigravity] 清理模型列表会话失败：${error instanceof Error ? error.message : String(error)}`);
  });
}

/** The adapter factory: inject the selected agy command and the vendor ACP policy. `state`: the host's state directory. */
export function createAntigravityAdapter(select: SelectAcp, state: string, available?: () => boolean | Promise<boolean>,
  options: { cleanupTimeoutMs?: number } = {}) {
  return createAcpAdapter(select, {
    args: ['acp'], account: () => agyAccount(state), policy: acpPolicy, cleanupSession: agyCatalogCleanup,
    ...(options.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: options.cleanupTimeoutMs } : {}),
    ...(available ? { available } : {}),
  });
}

/** One registration assembly for factories and tests. */
export function createAntigravityRegistration(select: SelectAcp, state: string): AntigravityRegistration {
  return {
    id: antigravityId, command: agyCommand, args: Object.freeze(['acp']), facts: antigravityFacts,
    policy: antigravityPolicy, defaultMode: antigravityDefaultMode, modes: antigravityModes,
    systemPromptAppend: AntigravitySystemPromptAppend, adapter: createAntigravityAdapter(select, state),
  };
}
