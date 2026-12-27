// What a session's transcript shows of its tool calls, sub-agents, background work and context use: the host service
// projects them from the runtimes (its tool-projection.ts bounds each field) and the page reads them (its wire.ts).

/** Bounded call arguments: long strings and lists are clipped, credential-like keys removed. */
export type ToolArgs = { readonly [key: string]: unknown };
/**
 * A unified patch of an applied edit, clipped for display; the counts cover the whole change.
 * A whole-file write has no `removed`: the content it replaced, if any, is unknown.
 */
export type ToolDiff = { patch: string; added: number; removed?: number };
export type SubagentTool = { name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' };
/**
 * A sub-agent started by a tool call: its latest tools and its result or latest text; `startedAt` when its call started
 * (epoch ms), `background` when it runs on after the call ended; `agentId` the runtime's id for it (Claude's task id,
 * which names its transcript: the `…/background/<agentId>/transcript` route reads it).
 */
export type SubagentRun = {
  status: 'running' | 'completed' | 'failed' | 'stopped'; toolCount: number; tools: SubagentTool[]; result?: string;
  startedAt?: number; background?: true; agentId?: string;
};
/** An id a runtime gives a sub-agent or a background task: one path segment, as the background routes take it. */
export const backgroundId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
/**
 * The git worktree of a Pi sub-agent started with `isolation: "worktree"` (the host's pi-extensions/PROTOCOL.md §11): its
 * path and branch, `state` as the extension last reported it (`active` while it runs in it, `kept` with changes,
 * `removed`; the worktree route reads the live one). `agentId` names the agent on a tool row.
 */
export type SubagentWorktree = { agentId?: string; path: string; branch: string; state: 'active' | 'kept' | 'removed' };
/**
 * Background work a runtime reports outside a tool call's own frames: Claude's background Bash and Monitor tasks and the
 * timers its session holds, and (from the Pi extensions) background commands and sub-agents. `toolKey` names the transcript card it belongs to;
 * `detail` says which detail route can read it.
 */
export type BackgroundTask = {
  taskId: string;
  /** `cron`: a timer of the session's (Claude's CronCreate, ScheduleWakeup) waiting for its time: it runs nothing meanwhile. */
  kind: 'bash' | 'monitor' | 'agent' | 'cron';
  label: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt?: number;
  /** When a timer next runs (epoch ms); absent when Claude does not say. */
  nextAt?: number;
  toolKey?: string;
  detail?: 'output' | 'transcript';
  /** A running Pi sub-agent that takes steers from the page (`POST …/background/<taskId>/steer`). */
  steerable?: true;
  /** An isolated Pi sub-agent's worktree (`…/background/<taskId>/worktree`). */
  worktree?: SubagentWorktree;
  /**
   * A running sub-agent that ended its turn to wait on background commands of its own: since when, and each command as
   * it stands (at most waitingTaskLimit). It runs again when they report.
   */
  waiting?: { since: number; tasks: WaitingTask[] };
};
/** A background command a waiting sub-agent started: what it runs (its description, else its command) and how it stands. */
export type WaitingTask = { taskId: string; label: string; startedAt?: number; status: 'running' | 'completed' | 'failed' | 'stopped' };
export const waitingTaskLimit = 16;
/** One row of Claude's estimated context breakdown (`/context`); `kind` decides how it is shown, `name` is Claude's. */
export type UsageCategory = { id: string; name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' };
/**
 * A runtime's session statistics next to its context usage: the model, the auto-compaction threshold (false: off),
 * Claude's estimated context categories, and the session's running token totals (sub-agents included) with the
 * list-price cost estimate. Absent parts are unknown.
 */
export type UsageStats = {
  model?: string;
  autoCompact?: number | false;
  categories?: UsageCategory[];
  totals?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };
};
/** Context window use after the latest model reply, with the statistics of that report; any part can be unknown. */
export type ContextUsage = { usedTokens?: number; contextWindow?: number; stats?: UsageStats };

const object = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** A non-negative safe integer: a count or a size. */
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const worktreeStates = new Set(['active', 'kept', 'removed']);

/** An isolated Pi sub-agent's worktree as the extension reports it and the host sends it (a tool row, a background task). */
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

/** Bounds a report's `stats`: an invalid part is left out, never an error (the host's meta.json reads it too). */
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

/** `usedTokens`, a positive `contextWindow` and `stats` (usageStats) of a report; undefined when none is known. */
export function contextUsage(input: unknown): ContextUsage | undefined {
  const value = object(input);
  const usage: ContextUsage = {};
  if (count(value?.usedTokens)) usage.usedTokens = value.usedTokens;
  if (count(value?.contextWindow) && value.contextWindow > 0) usage.contextWindow = value.contextWindow;
  const stats = usageStats(value?.stats);
  if (stats) usage.stats = stats;
  return Object.keys(usage).length ? usage : undefined;
}

/** Where a session command comes from: a Pi extension, a skill, or one of Claude Code's own and custom commands. */
export type SessionCommandSource = 'extension' | 'skill' | 'command';

/** A command the session's Harness takes as a message that starts with `/name` (the composer's 「/」 palette lists them). */
export interface SessionCommand {
  name: string;
  description?: string;
  source: SessionCommandSource;
}

/** A session's commands; `unavailable` says why the Harness's own are not offered (a butler session). */
export interface SessionCommands {
  commands: SessionCommand[];
  unavailable?: string;
}

export const sessionCommandLimit = 500;
const commandDescriptionLimit = 300;
const commandSources = new Set<unknown>(['extension', 'skill', 'command']);

/**
 * The commands of a report (Pi's `get_commands`, Claude's `initialize`, the host's own answer): rows with a name that
 * can follow 「/」, each name once, descriptions cut to one short paragraph. A row without a known `source` is `fallback`'s;
 * Pi's prompt templates (`source: 'prompt'`) are not offered.
 */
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

/**
 * The Claude Code commands the 「/」 palette never offers, each with its reason (pi-web's CLAUDE_COMMAND_EXCLUSIONS).
 * The host leaves them out of what it lists (claudeCommands); one typed out still goes to Claude as the text it is.
 */
export const claudeCommandExclusions: ReadonlyMap<string, string> = new Map([
  // Claude answers these with `<local-command-stdout>`, which the adapter hides: a listed command would visibly do nothing.
  ['autocompact', 'its output is hidden bookkeeping; the host tracks Claude\'s auto-compaction itself'],
  ['config', 'its output is hidden bookkeeping; the permission and model controls own what the page configures'],
  ['context', 'its output is hidden bookkeeping; the context meter answers it'],
  ['usage', 'its output is hidden bookkeeping; the session\'s usage statistics answer it'],
  ['list-agents', 'its output is hidden bookkeeping; the session\'s sub-agent cards answer it'],
  // These change state the host does not track, so its history and options would cease to match Claude's.
  ['clear', 'clears Claude\'s context in its own session: the history, 「从此处编辑」 and forks would no longer match it'],
  ['rename', 'renames Claude\'s own title: the session\'s name would no longer match it'],
  ['model', 'bypasses the guarded model change (set_harness_options) and the picker\'s state'],
  ['effort', 'bypasses the guarded Effort change (set_harness_options) and the picker\'s state'],
  ['fast', 'toggles a mode the host does not track, bypassing the model change'],
  ['output-style', 'changes a Claude setting the host does not track'],
  ['agents', 'Claude itself marks it "(removed)"'],
  ['mcp', 'Claude\'s MCP servers are Claude\'s own to manage, not the session\'s'],
  ['__remote-workflow', 'workflow plumbing a server launches, not a session command'],
  ['workflow-launch-exec', 'workflow plumbing a server launches, not a session command'],
]);

/**
 * The Claude Code commands a session's 「/」 palette lists: Claude's report (its `initialize` answer, or an init frame's
 * `slash_commands`) less the exclusion table, less `compact` (the page's own /compact sends it), less the names Claude
 * itself says only a terminal runs (an init frame's `terminal_slash_commands`; none known before the first one).
 */
export function claudeCommands(commands: readonly SessionCommand[], terminal: readonly unknown[] = []): SessionCommand[] {
  return commands.filter(({ name }) => name !== 'compact' && !claudeCommandExclusions.has(name) && !terminal.includes(name));
}
