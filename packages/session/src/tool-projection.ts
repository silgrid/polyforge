import { backgroundId, subagentWorktree, waitingTaskLimit } from '@polyforge/contract';
import type { BackgroundTask, SubagentRun, SubagentTool, ToolArgs, ToolDiff, WaitingTask } from '@polyforge/contract';
import { object as record } from '@polyforge/contract';

type Data = Record<string, unknown>;

// Display-only projections of tool calls (their shapes: @polyforge/contract session-tools.ts). Each field has a byte
// budget for its JSON encoding, in the style of toolResultText; the native transcript keeps the rest.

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
 * `text` as it is when its JSON encoding fits `limit` bytes, else its start with `suffix`, halved until the whole
 * fits; `room` is the first cut's size (the whole text for a caller that assembles its own bounded preview). The
 * two bounds differ in their callers: the tool result summary's 8 KiB English mark, the history's tool-result
 * text 4 KiB Chinese one.
 */
export function boundedText(text: string, limit: number, suffix: string, room = limit - suffix.length): string {
  if (Buffer.byteLength(JSON.stringify(text)) <= limit) return text;
  // A UTF-16 slice may land in the middle of a surrogate pair.
  let preview = unpaired(text.slice(0, room));
  while (Buffer.byteLength(JSON.stringify(preview + suffix)) > limit) {
    preview = unpaired(preview.slice(0, Math.floor(preview.length / 2)));
  }
  return preview + suffix;
}

/** A tool result's text pieces: the result itself when it is a string, else its content array's text blocks (an
 *  image block as its word, `images`). */
export function toolTexts(result: unknown, images = false): string[] {
  if (typeof result === 'string') return [result];
  const content = record(result)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap(item => {
    const block = record(item);
    return block?.type === 'text' && typeof block.text === 'string' && block.text ? [block.text]
      : images && block?.type === 'image' ? ['[图片]'] : [];
  });
}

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
  // The summary the page read costs its JSON wrapper's bytes too; the assembled preview is already bounded, so the
  // first cut is the whole of it; the omitted mark replaces an empty preview.
  const mark = '\n… [tool output truncated]';
  const overhead = Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: '' }] })) - 2;
  const text = preview ? boundedText(preview, toolResultLimit - overhead, mark, preview.length)
    : omitted ?? mark;
  return { content: [{ type: 'text', text }] };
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

export function subagentProjection(input: unknown): SubagentRun | undefined {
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
  const projection: SubagentRun = {
    status: value.status as SubagentRun['status'], toolCount: Math.max(value.toolCount, tools.length), tools,
  };
  if (typeof value.result === 'string' && value.result.trim()) {
    const result = value.result.trim();
    projection.result = result.length > subagentResultLimit ? `${unpaired(result.slice(0, subagentResultLimit))}…` : result;
  }
  if (Number.isSafeInteger(value.startedAt) && (value.startedAt as number) > 0) projection.startedAt = value.startedAt as number;
  if (value.background === true) projection.background = true;
  if (backgroundId(value.agentId)) projection.agentId = value.agentId;
  return projection;
}

const backgroundLabelLimit = 200;

export function backgroundTask(input: unknown): BackgroundTask | undefined {
  const value = record(input);
  if (!value || !validToolName(value.taskId) || value.taskId.length > 128 || !['bash', 'monitor', 'agent', 'cron'].includes(value.kind as string) ||
      !['running', 'completed', 'failed', 'stopped'].includes(value.status as string) || typeof value.label !== 'string') return;
  const line = value.label.replace(/\s+/g, ' ').trim();
  const task: BackgroundTask = {
    taskId: value.taskId, kind: value.kind as BackgroundTask['kind'], status: value.status as BackgroundTask['status'],
    label: line.length > backgroundLabelLimit ? `${unpaired(line.slice(0, backgroundLabelLimit))}…` : line,
  };
  if (Number.isSafeInteger(value.startedAt) && (value.startedAt as number) > 0) task.startedAt = value.startedAt as number;
  if (Number.isSafeInteger(value.nextAt)) task.nextAt = value.nextAt as number;
  if (typeof value.toolKey === 'string' && /^[a-f0-9-]{36}$/.test(value.toolKey)) task.toolKey = value.toolKey;
  if (value.detail === 'output' || value.detail === 'transcript') task.detail = value.detail;
  if (value.steerable === true && task.kind === 'agent' && task.status === 'running') task.steerable = true;
  const worktree = task.kind === 'agent' ? subagentWorktree(value.worktree) : undefined;
  if (worktree) task.worktree = { path: worktree.path, branch: worktree.branch, state: worktree.state };
  const waiting = record(value.waiting);
  if (task.kind === 'agent' && task.status === 'running' && waiting && Number.isSafeInteger(waiting.since) && (waiting.since as number) > 0
      && Array.isArray(waiting.tasks)) {
    task.waiting = { since: waiting.since as number, tasks: waiting.tasks.slice(0, waitingTaskLimit).flatMap((item): WaitingTask[] => {
      const entry = record(item);
      if (!entry || !backgroundId(entry.taskId) || typeof entry.label !== 'string'
          || !['running', 'completed', 'failed', 'stopped'].includes(entry.status as string)) return [];
      const label = entry.label.replace(/\s+/g, ' ').trim();
      return [{ taskId: entry.taskId, label: label.length > backgroundLabelLimit ? `${unpaired(label.slice(0, backgroundLabelLimit))}…` : label,
        status: entry.status as WaitingTask['status'],
        ...(Number.isSafeInteger(entry.startedAt) && (entry.startedAt as number) > 0 ? { startedAt: entry.startedAt as number } : {}) }];
    }) };
  }
  return task;
}


