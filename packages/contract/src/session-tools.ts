export type ToolArgs = { readonly [key: string]: unknown };
export type ToolDiff = { patch: string; added: number; removed?: number };
export type SubagentTool = { name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' };
export type SubagentRun = {
  status: 'running' | 'completed' | 'failed' | 'stopped'; toolCount: number; tools: SubagentTool[]; result?: string;
  startedAt?: number; background?: true; agentId?: string;
};
export const backgroundId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
export type SubagentWorktree = { agentId?: string; path: string; branch: string; state: 'active' | 'kept' | 'removed' };
export type BackgroundTask = {
  taskId: string;
  /** TODO: only Claude Code reports timers (`cron`) so far. A harness that gains them turns its own format into this in its adapter. */
  kind: 'bash' | 'monitor' | 'agent' | 'cron';
  label: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt?: number;
  nextAt?: number;
  toolKey?: string;
  detail?: 'output' | 'transcript';
  steerable?: true;
  worktree?: SubagentWorktree;
  waiting?: { since: number; tasks: WaitingTask[] };
};
export type WaitingTask = { taskId: string; label: string; startedAt?: number; status: 'running' | 'completed' | 'failed' | 'stopped' };
export const waitingTaskLimit = 16;
export type UsageCategory = { id: string; name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' };
export type UsageStats = {
  model?: string;
  autoCompact?: number | false;
  categories?: UsageCategory[];
  totals?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };
};
export type ContextUsage = { usedTokens?: number; contextWindow?: number; stats?: UsageStats };

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const worktreeStates = new Set(['active', 'kept', 'removed']);

export function subagentWorktree(input: unknown): SubagentWorktree | undefined {
  const value = object(input);
  if (!value || typeof value.path !== 'string' || !value.path.startsWith('/') || value.path.length > 4096 || /[\u0000-\u001f]/.test(value.path) ||
      typeof value.branch !== 'string' || !/^polyforge\/agent-[A-Za-z0-9-]{1,64}$/.test(value.branch) || !worktreeStates.has(value.state as string)) return;
  return {
    ...(typeof value.agentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.agentId) ? { agentId: value.agentId } : {}),
    path: value.path, branch: value.branch, state: value.state as SubagentWorktree['state'],
  };
}

const categoryKinds = new Set(['used', 'free', 'buffer', 'deferred']);
const usageCategoryLimit = 20;
const usageLabel = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f]/.test(value);

export function usageStats(input: unknown): UsageStats | undefined {
  const value = object(input);
  if (!value) return;
  const stats: UsageStats = {};
  if (usageLabel(value.model, 200)) stats.model = value.model;
  if (value.autoCompact === false || (count(value.autoCompact) && value.autoCompact > 0)) stats.autoCompact = value.autoCompact;
  if (Array.isArray(value.categories)) {
    const categories = value.categories.slice(0, usageCategoryLimit).flatMap(item => {
      const row = object(item);
      return row && usageLabel(row.id, 64) && usageLabel(row.name, 80) && count(row.tokens) && categoryKinds.has(row.kind as string)
        ? [{ id: row.id, name: row.name, tokens: row.tokens, kind: row.kind as UsageCategory['kind'] }] : [];
    });
    if (categories.length) stats.categories = categories;
  }
  const totals = object(value.totals);
  if (totals && count(totals.input) && count(totals.output) && count(totals.cacheRead) && count(totals.cacheWrite)) {
    const { input, output, cacheRead, cacheWrite, cost } = totals;
    stats.totals = { input, output, cacheRead, cacheWrite,
      ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost < 1e9 ? { cost } : {}) };
  }
  return Object.keys(stats).length ? stats : undefined;
}

export function contextUsage(input: unknown): ContextUsage | undefined {
  const value = object(input);
  const usage: ContextUsage = {};
  if (count(value?.usedTokens)) usage.usedTokens = value.usedTokens;
  if (count(value?.contextWindow) && value.contextWindow > 0) usage.contextWindow = value.contextWindow;
  const stats = usageStats(value?.stats);
  if (stats) usage.stats = stats;
  return Object.keys(usage).length ? usage : undefined;
}

export type SessionCommandSource = 'extension' | 'skill' | 'command';

export interface SessionCommand {
  name: string;
  description?: string;
  source: SessionCommandSource;
}

export interface SessionCommands {
  commands: SessionCommand[];
  unavailable?: string;
}

export const sessionCommandLimit = 500;
const commandDescriptionLimit = 300;
const commandSources = new Set<unknown>(['extension', 'skill', 'command']);

export function sessionCommands(input: unknown, fallback: SessionCommandSource = 'command'): SessionCommand[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const commands: SessionCommand[] = [];
  for (const item of input as unknown[]) {
    const row = typeof item === 'string' ? { name: item } : object(item);
    const name = typeof row?.name === 'string' ? row.name.replace(/^\//, '') : '';
    if (!row || !/^[^\s/][^\s]{0,127}$/.test(name) || seen.has(name) || row.source === 'prompt') continue;
    seen.add(name);
    const text = typeof row.description === 'string' ? row.description.replace(/\s+/g, ' ').trim() : '';
    const description = text.length > commandDescriptionLimit ? `${text.slice(0, commandDescriptionLimit).replace(/[\uD800-\uDBFF]$/u, '')}…` : text;
    commands.push({ name, ...(description ? { description } : {}),
      source: commandSources.has(row.source) ? row.source as SessionCommandSource : fallback });
    if (commands.length === sessionCommandLimit) break;
  }
  return commands;
}

export const reloadable = (harness: string): boolean => harness === 'pi' || harness === 'claude';

export const claudeCommandExclusions: ReadonlyMap<string, string> = new Map([
  // Claude answers these with `<local-command-stdout>`, which the adapter hides: a listed one would visibly do nothing.
  ['autocompact', 'its output is hidden bookkeeping; the host tracks Claude\'s auto-compaction itself'],
  ['config', 'its output is hidden bookkeeping; the permission and model controls own what the page configures'],
  ['context', 'its output is hidden bookkeeping; the context meter answers it'],
  ['usage', 'its output is hidden bookkeeping; the session\'s usage statistics answer it'],
  ['list-agents', 'its output is hidden bookkeeping; the session\'s sub-agent cards answer it'],
  // These change state the host does not track, so its history would cease to match Claude's.
  ['clear', 'clears Claude\'s context in its own session: the history, 「从此处编辑」 and forks would no longer match it'],
  ['rename', 'renames Claude\'s own title: the session\'s name would no longer match it'],
  ['model', 'bypasses the guarded model change (set_harness_options) and the picker\'s state'],
  ['effort', 'bypasses the guarded Effort change (set_harness_options) and the picker\'s state'],
  ['fast', 'toggles a mode the host does not track, bypassing the model change'],
  ['output-style', 'changes a Claude setting the host does not track'],
  ['agents', 'Claude itself marks it "(removed)"'],
  ['mcp', 'Claude\'s MCP servers are Claude\'s own to manage, not the session\'s'],
  ['reload-plugins', 'the page\'s /reload restarts the session, which also takes new MCP servers and sign-ins'],
  ['reload-skills', 'the page\'s /reload restarts the session, which also takes new skills'],
  ['__remote-workflow', 'workflow plumbing a server launches, not a session command'],
  ['workflow-launch-exec', 'workflow plumbing a server launches, not a session command'],
]);

export function claudeCommands(commands: readonly SessionCommand[], terminal: readonly unknown[] = []): SessionCommand[] {
  return commands.filter(({ name }) => name !== 'compact' && !claudeCommandExclusions.has(name) && !terminal.includes(name));
}
