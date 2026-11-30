import { record } from './http.ts';
import type { Data } from './http.ts';

// Display-only projections of tool calls. Each field has a byte budget for its
// JSON encoding, in the style of toolResultText; the native transcript keeps the rest.
export type ToolArgs = Data;
/** `removed` is absent for a whole-file write: the content it replaced, if any, is unknown. */
export type ToolDiff = { patch: string; added: number; removed?: number };
export type SubagentTool = { name: string; args?: ToolArgs; status: 'running' | 'success' | 'error' };
export type SubagentProjection = {
  status: 'running' | 'completed' | 'failed' | 'stopped';
  toolCount: number;
  tools: SubagentTool[];
  result?: string;
};
export type ContextUsage = { usedTokens?: number; contextWindow?: number };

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
  return projection;
}

export function contextUsage(input: unknown): ContextUsage | undefined {
  const value = record(input);
  const usage: ContextUsage = {};
  if (count(value?.usedTokens)) usage.usedTokens = value.usedTokens;
  if (count(value?.contextWindow) && value.contextWindow > 0) usage.contextWindow = value.contextWindow;
  return usage.usedTokens === undefined && usage.contextWindow === undefined ? undefined : usage;
}
