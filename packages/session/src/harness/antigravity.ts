import { agyManagedEnv, harnessFacts, type HarnessFacts } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { createAcpAdapter, type AcpCatalogCleanup, type AcpPolicy, type SelectAcp } from '../adapters/acp.ts';
import { agyAgents } from '../adapters/agy-subagents.ts';
import { ASK_IN_REPLY_RULES, rulesOf, sessionRules } from '../adapters/session-rules.ts';
import { agyPermission, agySessionRefusal, agyStepRefusal, agyToolCommand } from '../access/antigravity.ts';
import { agyAccount } from '../agy-account.ts';
import { launchEnvironment } from '../driver.ts';
import { agyStepEnv } from '../runtime/proc/stepenv.ts';
import { runCommand } from './account/command-sign-in.ts';

export const antigravityId = 'antigravity' as const;
export const agyCommand = 'agy' as const;
export const antigravityDefaultMode = 'default';
export const antigravityModes = ['default', 'accept-edits', 'plan'] as const;

export const antigravityFacts: HarnessFacts = harnessFacts.antigravity;

export interface AntigravityRegistration {
  id: typeof antigravityId;
  command: typeof agyCommand;
  args: readonly string[];
  facts: HarnessFacts;
  policy: AcpPolicy;
  defaultMode: string;
  modes: readonly string[];
  adapter: ReturnType<typeof createAcpAdapter>;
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
  command: agyToolCommand,
};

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

export function createAntigravityAdapter(select: SelectAcp, state: string, available?: () => boolean | Promise<boolean>,
  options: { cleanupTimeoutMs?: number } = {}) {
  return createAcpAdapter(select, {
    args: ['acp'], account: () => agyAccount(state), policy: acpPolicy, agents: agyAgents, cleanupSession: agyCatalogCleanup,
    ...(options.cleanupTimeoutMs !== undefined ? { cleanupTimeoutMs: options.cleanupTimeoutMs } : {}),
    ...(available ? { available } : {}),
  });
}

export function createAntigravityRegistration(select: SelectAcp, state: string): AntigravityRegistration {
  return {
    id: antigravityId, command: agyCommand, args: Object.freeze(['acp']), facts: antigravityFacts,
    policy: antigravityPolicy, defaultMode: antigravityDefaultMode, modes: antigravityModes,
    adapter: createAntigravityAdapter(select, state),
  };
}
