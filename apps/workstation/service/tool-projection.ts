import { record } from './http.ts';
import type { Data } from './http.ts';

// Display-only projections of tool calls. Each field has a byte budget for its
// JSON encoding, in the style of toolResultText; the native transcript keeps the rest.
export type ToolArgs = Data;
/** `removed` is absent for a whole-file write: the content it replaced, if any, is unknown. */
export type ToolDiff = { patch: string; added: number; removed?: number };
export type SubagentTool = { name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' };
/** `startedAt`: when its call started (epoch ms); `background`: it runs on after its call ended. */
export type SubagentProjection = {
  status: 'running' | 'completed' | 'failed' | 'stopped';
  toolCount: number;
  tools: SubagentTool[];
  result?: string;
  startedAt?: number;
  background?: true;
};
/**
 * An isolated Pi sub-agent's git worktree (`Agent{isolation: "worktree"}`, pi-extensions/PROTOCOL.md §11): `agentId` names
 * the agent for `…/background/<agentId>/worktree` on a tool row; `state` is how the extension last reported it (the
 * route reads the live one).
 */
export type SubagentWorktree = { agentId?: string; path: string; branch: string; state: 'active' | 'kept' | 'removed' };
export type ContextUsage = { usedTokens?: number; contextWindow?: number };
export type UsageCategory = { id: string; name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' };
/**
 * A runtime's session statistics next to its context usage: the model, the auto-compaction threshold (false: off),
 * Claude's estimated context categories, and the session's running token totals with the list-price cost estimate.
 */
export type UsageStats = {
  model?: string;
  autoCompact?: number | false;
  categories?: UsageCategory[];
  totals?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost?: number };
};

export const argsBudget = 3_072;
export const subagentArgsBudget = 384;
const patchBudget = 12_288;
const subagentToolLimit = 12;
const subagentResultLimit = 1_024;
// Credentials and environment blocks never enter the projection, whatever the tool.
const privateKey = /^(env|environment|headers)$|password|passwd|secret|token|api[-_]?key|authorization|credential|cookie/i;
const steps: readonly [number, number][] = [[400, 50], [200, 50], [100, 30], [48, 20], [24, 10], [12, 5]];

const unpaired = (text: string) => text.replace(/[\uD800-\uDBFF]$/u, '');
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const validToolName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);

function clip(value: unknown, text: number, items: number, depth: number): unknown {
  if (typeof value === 'string') return value.length > text ? `${unpaired(value.slice(0, text))}…` : value;
  if (typeof value === 'boolean' || value === null) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (depth >= 4 || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    return value.slice(0, items).map(item => clip(item, text, items, depth + 1)).filter(item => item !== undefined);
  }
  const result: Data = {};
  for (const [key, item] of Object.entries(value).slice(0, 32)) {
    if (privateKey.test(key) || key.length > 64) continue;
    const clipped = clip(item, text, items, depth + 1);
    if (clipped !== undefined) result[key] = clipped;
  }
  return result;
}

/** Keeps the call's structure and drops what does not fit, never a partial JSON. */
const toolResultLimit = 8 * 1024;

/**
 * A runtime's tool result as the adapters hand it to the host: `result` when its JSON fits in 8 KiB, else one text block
 * holding the start of its `texts` (joined by newlines) and a mark that it was cut, or `omitted` when no text is left.
 */
export function boundToolResult(result: unknown, texts: () => string[], omitted?: string): unknown {
  if (Buffer.byteLength(JSON.stringify(result)) <= toolResultLimit) return result;
  let preview = '';
  for (const text of texts()) {
    if (preview) preview += '\n';
    preview += text.slice(0, toolResultLimit - preview.length);
    if (preview.length >= toolResultLimit) break;
  }
  const summary = { content: [{ type: 'text', text: '' }] };
  do {
    // A UTF-16 slice may land in the middle of a surrogate pair.
    preview = unpaired(preview);
    summary.content[0].text = preview || omitted === undefined ? `${preview}\n… [tool output truncated]` : omitted;
    if (Buffer.byteLength(JSON.stringify(summary)) <= toolResultLimit) return summary;
    preview = preview.slice(0, Math.floor(preview.length / 2));
  } while (true);
}

export function toolArgs(input: unknown, budget = argsBudget): ToolArgs | undefined {
  const source = record(input);
  if (!source) return;
  for (const [text, items] of steps) {
    const value = clip(source, text, items, 0) as ToolArgs;
    if (!Object.keys(value).length) return;
    if (Buffer.byteLength(JSON.stringify(value)) <= budget) return value;
  }
}

const hunkHeader = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * Counts a unified patch before clipping it. A hunk lasts for the line counts its header gives; lines
 * outside a hunk are file headers, before the first one and between the files of a multi-file patch.
 * A bare `@@` (argumentDiff) gives no counts and lasts until the next `@@`. A whole-file write
 * (argumentDiff: one bare `@@`, then only added lines) has no removed count.
 */
export function toolDiff(input: unknown): ToolDiff | undefined {
  if (typeof input !== 'string' || !input.includes('@@')) return;
  const lines = input.replace(/\n$/, '').split('\n');
  let added = 0;
  let removed = 0;
  let context = 0;
  let hunks = 0;
  let bare = 0;
  let before = 0;
  let after = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      const counts = hunkHeader.exec(line);
      hunks++;
      if (!counts) bare++;
      [before, after] = counts ? [Number(counts[1] ?? 1), Number(counts[2] ?? 1)] : [Infinity, Infinity];
    } else if (before <= 0 && after <= 0) continue;
    else if (line.startsWith('+')) {
      added++;
      after--;
    } else if (line.startsWith('-')) {
      removed++;
      before--;
    } else if (!line.startsWith('\\')) {
      context++;
      before--;
      after--;
    }
  }
  if (!hunks) return;
  const written = hunks === 1 && bare === 1 && !removed && !context;
  let patch = lines.join('\n');
  if (Buffer.byteLength(JSON.stringify(patch)) > patchBudget) {
    const suffix = '\n…（diff 已截断）';
    // Each kept line costs its escaped bytes plus the escaped newline before the suffix.
    let room = patchBudget - Buffer.byteLength(JSON.stringify(suffix));
    let kept = 0;
    for (const line of lines) {
      room -= Buffer.byteLength(JSON.stringify(line));
      if (room < 0) break;
      kept++;
    }
    patch = (kept ? lines.slice(0, kept).join('\n') : unpaired(lines[0].slice(0, 256))) + suffix;
  }
  return written ? { patch, added } : { patch, added, removed };
}

const baseName = (name: string) => name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, '').toLowerCase();

function replacement(before: string, after: string): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return [
    '@@',
    ...a.slice(Math.max(0, head - 2), head).map(line => ` ${line}`),
    ...a.slice(head, a.length - tail).map(line => `-${line}`),
    ...b.slice(head, b.length - tail).map(line => `+${line}`),
    ...a.slice(a.length - tail, a.length - tail + 2).map(line => ` ${line}`),
  ];
}

/**
 * A patch built from an edit or write call's own arguments, for harnesses that
 * report no patch. It has no line numbers: `@@` separates the replacements, each
 * with a removed or context line. A write is one `@@` and the written lines as
 * additions, which toolDiff reads as a whole-file write.
 */
export function argumentDiff(toolName: string, input: unknown): string | undefined {
  const args = record(input);
  if (!args) return;
  const name = baseName(toolName);
  if (/(^|_)write$/.test(name)) {
    const text = typeof args.content === 'string' ? args.content : typeof args.text === 'string' ? args.text : undefined;
    if (text === undefined) return;
    return ['@@', ...text.replace(/\n$/, '').split('\n').map(line => `+${line}`)].join('\n');
  }
  if (!/edit$/.test(name)) return;
  const pairs = typeof args.old_string === 'string' && typeof args.new_string === 'string'
    ? [[args.old_string, args.new_string]]
    : Array.isArray(args.edits) ? args.edits.map(item => {
      const edit = record(item);
      const before = edit?.old_string ?? edit?.oldText;
      const after = edit?.new_string ?? edit?.newText;
      return typeof before === 'string' && typeof after === 'string' ? [before, after] : undefined;
    }) : [];
  if (!pairs.length || pairs.some(pair => !pair)) return;
  return pairs.flatMap(pair => replacement(pair![0], pair![1])).join('\n');
}

export function subagentProjection(input: unknown): SubagentProjection | undefined {
  const value = record(input);
  if (!value || !['running', 'completed', 'failed', 'stopped'].includes(value.status as string) ||
      !count(value.toolCount) || !Array.isArray(value.tools)) return;
  const tools: SubagentTool[] = [];
  for (const item of value.tools.slice(-subagentToolLimit)) {
    const tool = record(item);
    if (!validToolName(tool?.name) || !['running', 'success', 'error'].includes(tool.status as string)) return;
    const args = toolArgs(tool.args, subagentArgsBudget);
    tools.push({ name: tool.name, status: tool.status as SubagentTool['status'], ...(args ? { args } : {}) });
  }
  const projection: SubagentProjection = {
    status: value.status as SubagentProjection['status'], toolCount: Math.max(value.toolCount, tools.length), tools,
  };
  if (typeof value.result === 'string' && value.result.trim()) {
    const result = value.result.trim();
    projection.result = result.length > subagentResultLimit ? `${unpaired(result.slice(0, subagentResultLimit))}…` : result;
  }
  if (Number.isSafeInteger(value.startedAt) && (value.startedAt as number) > 0) projection.startedAt = value.startedAt as number;
  if (value.background === true) projection.background = true;
  return projection;
}

/**
 * Background work a runtime reports outside a tool call's own frames: Claude's background Bash and Monitor tasks, and
 * (from the Pi extensions) background commands and sub-agents. `toolKey` names the transcript card it belongs to;
 * `detail` says which detail route can read it.
 */
export type BackgroundTask = {
  taskId: string;
  kind: 'bash' | 'monitor' | 'agent';
  label: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  startedAt?: number;
  toolKey?: string;
  detail?: 'output' | 'transcript';
  /** A running Pi sub-agent that takes steers from the page (`POST …/background/<taskId>/steer`). */
  steerable?: true;
  /** An isolated Pi sub-agent's worktree (`…/background/<taskId>/worktree`). */
  worktree?: SubagentWorktree;
};
const backgroundLabelLimit = 200;

export function backgroundTask(input: unknown): BackgroundTask | undefined {
  const value = record(input);
  if (!value || !validToolName(value.taskId) || value.taskId.length > 128 || !['bash', 'monitor', 'agent'].includes(value.kind as string) ||
      !['running', 'completed', 'failed', 'stopped'].includes(value.status as string) || typeof value.label !== 'string') return;
  const line = value.label.replace(/\s+/g, ' ').trim();
  const task: BackgroundTask = {
    taskId: value.taskId, kind: value.kind as BackgroundTask['kind'], status: value.status as BackgroundTask['status'],
    label: line.length > backgroundLabelLimit ? `${unpaired(line.slice(0, backgroundLabelLimit))}…` : line,
  };
  if (Number.isSafeInteger(value.startedAt) && (value.startedAt as number) > 0) task.startedAt = value.startedAt as number;
  if (typeof value.toolKey === 'string' && /^[a-f0-9-]{36}$/.test(value.toolKey)) task.toolKey = value.toolKey;
  if (value.detail === 'output' || value.detail === 'transcript') task.detail = value.detail;
  if (value.steerable === true && task.kind === 'agent' && task.status === 'running') task.steerable = true;
  const worktree = task.kind === 'agent' ? subagentWorktree(value.worktree) : undefined;
  if (worktree) task.worktree = { path: worktree.path, branch: worktree.branch, state: worktree.state };
  return task;
}

const worktreeStates = new Set(['active', 'kept', 'removed']);

export function subagentWorktree(input: unknown): SubagentWorktree | undefined {
  const value = record(input);
  if (!value || typeof value.path !== 'string' || !value.path.startsWith('/') || value.path.length > 4096 || /[\u0000-\u001f]/.test(value.path) ||
      typeof value.branch !== 'string' || !/^polyforge\/agent-[A-Za-z0-9-]{1,64}$/.test(value.branch) || !worktreeStates.has(value.state as string)) return;
  return {
    ...(typeof value.agentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.agentId) ? { agentId: value.agentId } : {}),
    path: value.path, branch: value.branch, state: value.state as SubagentWorktree['state'],
  };
}

export function contextUsage(input: unknown): ContextUsage | undefined {
  const value = record(input);
  const usage: ContextUsage = {};
  if (count(value?.usedTokens)) usage.usedTokens = value.usedTokens;
  if (count(value?.contextWindow) && value.contextWindow > 0) usage.contextWindow = value.contextWindow;
  return usage.usedTokens === undefined && usage.contextWindow === undefined ? undefined : usage;
}

const categoryKinds = new Set(['used', 'free', 'buffer', 'deferred']);
const usageCategoryLimit = 20;
const label = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\u0000-\u001f]/.test(value);

/** Bounds a `context_usage` event's `stats`: an invalid part is left out, never an error (meta.json reads it too). */
export function usageStats(input: unknown): UsageStats | undefined {
  const value = record(input);
  if (!value) return;
  const stats: UsageStats = {};
  if (label(value.model, 200)) stats.model = value.model;
  if (value.autoCompact === false || (count(value.autoCompact) && value.autoCompact > 0)) stats.autoCompact = value.autoCompact;
  if (Array.isArray(value.categories)) {
    const categories = value.categories.slice(0, usageCategoryLimit).flatMap(item => {
      const row = record(item);
      return row && label(row.id, 64) && label(row.name, 80) && count(row.tokens) && categoryKinds.has(row.kind as string)
        ? [{ id: row.id, name: row.name, tokens: row.tokens, kind: row.kind as UsageCategory['kind'] }] : [];
    });
    if (categories.length) stats.categories = categories;
  }
  const totals = record(value.totals);
  if (totals && count(totals.input) && count(totals.output) && count(totals.cacheRead) && count(totals.cacheWrite)) {
    const { input, output, cacheRead, cacheWrite, cost } = totals;
    stats.totals = { input, output, cacheRead, cacheWrite,
      ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && cost < 1e9 ? { cost } : {}) };
  }
  return Object.keys(stats).length ? stats : undefined;
}
