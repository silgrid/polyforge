import { backgroundId, contextUsage, subagentWorktree, waitingTaskLimit } from '../../index.ts';
import type { BackgroundTask, SubagentRun, SubagentWorktree, ToolArgs, ToolDiff, WaitingTask } from '../../index.ts';
import type { Dialog, Event, HistoryImage, HistoryNotice, HistoryTool, Message, ToolDetail } from './contract.ts';
import type { BackgroundOutput, BackgroundTranscript, TranscriptRow } from './contract.ts';
import type { SubagentWorktreeState, WorktreeChanges } from './contract.ts';

/** A JSON object: not null, not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
/** `value` if it is a JSON object, else undefined. */
export const object = (value: unknown): Record<string, unknown> | undefined => isRecord(value) ? value : undefined;
/** `value` if it is a JSON object, else an empty one. */
export const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
/** A non-negative safe integer: a count or a size. */
export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
/** A positive safe integer: a time in epoch milliseconds. */
export const epochMs = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * A random RFC 4122 version 4 UUID. Not crypto.randomUUID: browsers offer it only in a secure context, and a host page
 * served over plain HTTP on another address than loopback is none; crypto.getRandomValues works in every context.
 */
export function randomUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const pixels = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** A history image block as the host writes it (packages/session/src/history-images.ts): kept, or left out with its reason. */
export function historyImage(value: unknown): HistoryImage | undefined {
  const { type, sha256, mimeType, size, width, height, omitted } = record(value);
  if (type !== 'image') return;
  if (typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256) && typeof mimeType === 'string' && imageTypes.has(mimeType) && pixels(size)) {
    return { sha256, mimeType: mimeType as Extract<HistoryImage, { sha256: string }>['mimeType'], size,
      ...(pixels(width) && pixels(height) ? { width, height } : {}) };
  }
  if (omitted === 'too-large' || omitted === 'session-limit') return { omitted };
}

const historyImages = (value: unknown): HistoryImage[] =>
  Array.isArray(value) ? value.flatMap(item => historyImage(item) ?? []).slice(0, 16) : [];

/**
 * A message's text blocks by content index; an image is 「[图片]」, unless `images` collects the pictures the host kept
 * (and the reasons it left one out): those leave no text.
 */
export function textBlocks(value: unknown, images?: HistoryImage[]): Record<number, string> {
  if (typeof value === 'string') return { 0: value };
  const blocks: Record<number, string> = {};
  if (!Array.isArray(value)) return blocks;
  value.forEach((item, index) => {
    const block = record(item);
    if (block.type === 'text' && typeof block.text === 'string') blocks[index] = block.text;
    if (block.type !== 'image') return;
    const image = images && historyImage(block);
    if (image) images.push(image);
    else blocks[index] = '[图片]';
  });
  return blocks;
}

/** A reply's thinking blocks with words by content index, and how long they took where the harness said. */
export function thinkingBlocks(value: unknown): { blocks: Record<number, string>; ms: number } {
  const blocks: Record<number, string> = {};
  let ms = 0;
  if (!Array.isArray(value)) return { blocks, ms };
  value.forEach((item, index) => {
    const block = record(item);
    if (block.type !== 'thinking' || typeof block.thinking !== 'string' || !block.thinking.trim()) return;
    blocks[index] = block.thinking;
    if (typeof block.durationMs === 'number' && Number.isSafeInteger(block.durationMs) && block.durationMs > 0) ms += block.durationMs;
  });
  return { blocks, ms };
}

const thinkingOpen = '<thinking>', thinkingClose = '</thinking>';

/** `text` without an ending that begins `tag`. */
function withoutTagStart(text: string, tag: string): string {
  for (let length = tag.length - 1; length > 0; length--) if (text.endsWith(tag.slice(0, length))) return text.slice(0, -length);
  return text;
}

/**
 * A text block's thinking apart from its text: some models write their thinking as text, in a `<thinking>` tag the block
 * begins with; a tag further on is text. While the reply is `streaming` a tag left open is thinking, and a tag half
 * written shows nowhere; once it ended, a tag left open is dropped and the block is text.
 */
function splitThinkingTag(block: string, streaming: boolean): { text?: string; thinking?: string } {
  const start = block.trimStart();
  if (streaming && thinkingOpen.startsWith(start)) return {};
  if (!start.startsWith(thinkingOpen)) return { text: block };
  const inner = start.slice(thinkingOpen.length);
  const end = inner.indexOf(thinkingClose);
  if (end >= 0) return { thinking: inner.slice(0, end).trim(), text: inner.slice(end + thinkingClose.length).trimStart() || undefined };
  return streaming ? { thinking: withoutTagStart(inner, thinkingClose).trim() } : { text: inner.trimStart() };
}

/**
 * A reply's text and thinking as the page shows them, from its blocks by content index: a finished reply (`message`) and
 * one still written (StreamedReply, `streaming`) read alike. Each text block is read alone, as an open tag in one takes
 * nothing of the next.
 */
export function replyParts(texts: Record<number, string>, thoughts: Record<number, string>, streaming = false): { text: string; thinking: string } {
  const shown: string[] = [];
  const thinking = { ...thoughts };
  for (const [index, block] of Object.entries(texts)) {
    const part = splitThinkingTag(block, streaming);
    if (part.text !== undefined) shown.push(part.text);
    if (part.thinking) thinking[Number(index)] = part.thinking;
  }
  return { text: shown.join('\n'), thinking: Object.values(thinking).join('\n\n') };
}

export function message(value: unknown): Message | null {
  const source = record(value);
  if (source.role !== 'user' && source.role !== 'assistant') return null;
  const images: HistoryImage[] = [];
  const blocks = textBlocks(source.content, images);
  const thought = source.role === 'assistant' ? thinkingBlocks(source.content) : undefined;
  const { text, thinking } = thought ? replyParts(blocks, thought.blocks) : { text: Object.values(blocks).join('\n'), thinking: '' };
  if (!text && !images.length && !thinking) return null;
  const { timestamp, model, provider, entryId, requestId } = source;
  return {
    role: source.role, text, ...(images.length ? { images } : {}), ...(epochMs(timestamp) ? { timestamp } : {}),
    ...(rowId(entryId) ? { entryId } : {}), ...(source.role === 'user' && validRequestId(requestId) ? { requestId } : {}),
    ...(thinking ? { thinking } : {}), ...(thought?.ms ? { thinkingMs: thought.ms } : {}),
    // The model that wrote a reply, as the workstation keeps it per message.
    ...(source.role === 'assistant' && modelName(model) ? { model } : {}),
    ...(source.role === 'assistant' && modelName(provider) ? { provider } : {}),
  };
}

const rowId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const modelName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value);

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}

function dialogRequest(event: Record<string, unknown>): Dialog | undefined {
  if (!validRequestId(event.id) || typeof event.title !== 'string') return;
  if (event.expiresAt !== undefined && (typeof event.expiresAt !== 'number' || !Number.isFinite(event.expiresAt))) return;
  const agent = typeof event.agent === 'string' && event.agent.trim() ? event.agent.trim().slice(0, 200) : undefined;
  const base = { id: event.id, title: event.title, expiresAt: event.expiresAt as number | undefined, ...(agent && { agent }) };
  switch (event.method) {
    case 'confirm':
      if (typeof event.message === 'string') return { ...base, method: 'confirm', message: event.message };
      return;
    case 'select':
      if (Array.isArray(event.options) && event.options.every(option => typeof option === 'string')) {
        return { ...base, method: 'select', options: event.options as string[] };
      }
      return;
    case 'input': return { ...base, method: 'input', placeholder: typeof event.placeholder === 'string' ? event.placeholder : undefined };
    case 'editor': return { ...base, method: 'editor', prefill: typeof event.prefill === 'string' ? event.prefill : undefined };
  }
}

function toolOutput(value: unknown): string | undefined {
  const content = typeof value === 'string' ? value : record(value).content;
  const limit = 16_000;
  const clipped = (text: string) => text.length > limit ? `${text.slice(0, limit)}\n…（输出已截断）` : text;
  if (typeof content === 'string') return clipped(content);
  if (!Array.isArray(content)) return;
  let output = '';
  for (const item of content) {
    const block = record(item);
    const text = block.type === 'text' && typeof block.text === 'string' ? block.text : block.type === 'image' ? '[图片]' : '';
    if (!text) continue;
    if (output) output += '\n';
    output += text.slice(0, limit + 1 - output.length);
    if (output.length > limit) break;
  }
  return clipped(output);
}

const validToolKey = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

// The workstation bounds these fields; the client only refuses what exceeds its own display limits.
function toolArgs(value: unknown, limit = 8_192): ToolArgs | undefined {
  if (!isRecord(value) || !Object.keys(value).length) return;
  return JSON.stringify(value).length <= limit ? value : undefined;
}

function toolDiff(value: unknown): ToolDiff | undefined {
  if (!isRecord(value) || typeof value.patch !== 'string' || !isCount(value.added) ||
      (value.removed !== undefined && !isCount(value.removed))) return;
  const limit = 32_000;
  const patch = value.patch.length > limit ? `${value.patch.slice(0, limit)}\n…（diff 已截断）` : value.patch;
  return { patch, added: value.added, ...(isCount(value.removed) ? { removed: value.removed } : {}) };
}

function subagent(value: unknown): SubagentRun | undefined {
  if (!isRecord(value) || !['running', 'completed', 'failed', 'stopped'].includes(value.status as string) ||
      !isCount(value.toolCount) || !Array.isArray(value.tools)) return;
  const tools: SubagentRun['tools'] = [];
  for (const item of value.tools.slice(-20)) {
    if (!isRecord(item) || !validRequestId(item.name) || !['running', 'success', 'error'].includes(item.status as string)) return;
    const args = toolArgs(item.args, 2_048);
    tools.push({ name: item.name, status: item.status as SubagentRun['tools'][number]['status'], ...(args ? { args } : {}) });
  }
  const result = typeof value.result === 'string' && value.result ? value.result.slice(0, 4_000) : undefined;
  return {
    status: value.status as SubagentRun['status'], toolCount: value.toolCount, tools, ...(result ? { result } : {}),
    ...(epochMs(value.startedAt) ? { startedAt: value.startedAt } : {}), ...(value.background === true ? { background: true } : {}),
    ...(backgroundId(value.agentId) ? { agentId: value.agentId } : {}),
  };
}

/** `GET|POST …/background/<agentId>/worktree`: the worktree now, undefined unless it answers for `agentId`. */
export function subagentWorktreeState(value: unknown, agentId: string): SubagentWorktreeState | undefined {
  const response = record(value);
  const worktree = subagentWorktree(response);
  if (!worktree || response.agentId !== agentId || typeof response.base !== 'string' || !/^[0-9a-f]{40,64}$/.test(response.base)) return;
  const changes = record(response.changes);
  const counts = ['commits', 'dirty', 'untracked', 'files', 'insertions', 'deletions'] as const;
  return {
    agentId, path: worktree.path, branch: worktree.branch, base: response.base, state: worktree.state,
    ...(counts.every(key => isCount(changes[key])) && typeof changes.stat === 'string'
      ? { changes: { ...Object.fromEntries(counts.map(key => [key, changes[key]])) as Omit<WorktreeChanges, 'stat'>, stat: changes.stat.slice(0, 8_000) } } : {}),
    ...(typeof response.branchDeleted === 'boolean' ? { branchDeleted: response.branchDeleted } : {}),
    ...(isCount(response.branchCommits) ? { branchCommits: response.branchCommits } : {}),
  };
}

const taskKinds = new Set(['bash', 'monitor', 'agent', 'cron']);
const taskStates = new Set(['running', 'completed', 'failed', 'stopped']);

/** A `background_task` event: background work outside a call's own frames, bounded as the workstation sends it. */
export function backgroundTask(value: unknown): BackgroundTask | undefined {
  const event = record(value);
  if (!validRequestId(event.taskId) || event.taskId.length > 128 || !taskKinds.has(event.kind as string) ||
      !taskStates.has(event.status as string) || typeof event.label !== 'string') return;
  return {
    taskId: event.taskId, kind: event.kind as BackgroundTask['kind'], status: event.status as BackgroundTask['status'],
    label: event.label.slice(0, 500),
    ...(epochMs(event.startedAt) ? { startedAt: event.startedAt } : {}),
    ...(epochMs(event.nextAt) ? { nextAt: event.nextAt } : {}),
    ...(validToolKey(event.toolKey) ? { toolKey: event.toolKey } : {}),
    ...(event.detail === 'output' || event.detail === 'transcript' ? { detail: event.detail } : {}),
    ...(event.steerable === true && event.kind === 'agent' && event.status === 'running' ? { steerable: true as const } : {}),
    ...withWorktree(event.kind === 'agent' ? subagentWorktree(event.worktree) : undefined),
    ...(event.kind === 'agent' && event.status === 'running' ? waitingOf(event.waiting) : {}),
  };
}

/** A waiting sub-agent's commands as the host reports them (BackgroundTask.waiting), bounded. */
function waitingOf(value: unknown): { waiting?: BackgroundTask['waiting'] } {
  const { since, tasks } = record(value);
  if (!epochMs(since) || !Array.isArray(tasks)) return {};
  return { waiting: { since, tasks: tasks.slice(0, waitingTaskLimit).flatMap((item): WaitingTask[] => {
    const { taskId, label, startedAt, status } = record(item);
    if (!backgroundId(taskId) || typeof label !== 'string' || !taskStates.has(status as string)) return [];
    return [{ taskId, label: label.slice(0, 500), status: status as WaitingTask['status'], ...(epochMs(startedAt) ? { startedAt } : {}) }];
  }) } };
}

/**
 * A background task's log excerpt (`GET /api/sessions/<id>/background/<taskId>/output`), pi-web's `BgTaskOutput`: the
 * text of bytes `startByte`–`endByte` of the `totalBytes` written. The host sends at most 8 KiB.
 */
export function backgroundOutput(value: unknown): BackgroundOutput | undefined {
  const { text, startByte, endByte, totalBytes } = record(value);
  if (typeof text !== 'string' || text.length > 16_384 || !isCount(startByte) || !isCount(endByte) || !isCount(totalBytes) ||
      startByte > endByte || endByte > totalBytes) return;
  return { text, startByte, endByte, totalBytes };
}

/**
 * A background sub-agent's own session (`GET /api/sessions/<id>/background/<agentId>/transcript`): its latest rows in
 * the history's projection (prompts, replies, tool rows), read only; undefined unless it answers for `agentId`.
 */
export function backgroundTranscript(value: unknown, agentId: string): BackgroundTranscript | undefined {
  const response = record(value);
  const context = record(response.context);
  if (response.agentId !== agentId || !Array.isArray(context.messages)) return;
  const rows: TranscriptRow[] = [];
  for (const item of context.messages.slice(-200)) {
    const text = message(item);
    // A sub-agent's thinking is not shown: a reply of thinking alone leaves no row.
    if (text && !text.text && !text.images) continue;
    if (text) {
      rows.push({ kind: 'message', message: { ...text, text: text.text.slice(0, 16_000) } });
      continue;
    }
    const tool = record(item);
    if (tool.type !== 'tool' || !validRequestId(tool.toolName)) continue;
    const args = toolArgs(tool.args, 2_048);
    const status = tool.ended !== true ? 'running' : tool.isError === true ? 'error' : tool.isError === false ? 'success' : 'unknown';
    rows.push({ kind: 'tool', name: tool.toolName.slice(0, 128), status, ...(args ? { args } : {}) });
  }
  const { subagentType } = response;
  return { rows, hasMore: context.hasMore === true || context.messages.length > 200,
    ...(typeof subagentType === 'string' && /^[A-Za-z0-9][\w.-]{0,63}$/.test(subagentType) ? { subagentType } : {}) };
}

/**
 * A notice row of the history (`role: 'notice'`): background work that ended and woke the agent, a compaction, or the
 * mark of a round the runtime began with nothing to note (`wake`, which the page does not show), or why a turn failed.
 */
export function historyNotice(value: unknown, entryId: string): HistoryNotice | undefined {
  const row = record(value);
  if (row.role !== 'notice' || !['background_task', 'subagent', 'compaction', 'wake', 'error', 'account'].includes(row.source as string)) return;
  const text = Object.values(textBlocks(row.content)).join('\n').trim();
  if (!text) return;
  return { entryId, source: row.source as HistoryNotice['source'], text: text.slice(0, 4_000), ...(epochMs(row.timestamp) ? { timestamp: row.timestamp } : {}) };
}

function toolDetail(row: Record<string, unknown>): ToolDetail {
  const args = toolArgs(row.args);
  const diff = toolDiff(row.diff);
  const agent = subagent(row.agent);
  // A tool row's worktree names its agent: the card asks the host about it.
  const worktree = subagentWorktree(row.worktree);
  const images = historyImages(row.images);
  return { ...(args ? { args } : {}), ...(diff ? { diff } : {}), ...(agent ? { agent } : {}), ...(worktree?.agentId ? { worktree } : {}),
    ...(images.length ? { images } : {}) };
}

/** A background task's worktree, without the agent id (the task id is the agent's). */
const withWorktree = (worktree: SubagentWorktree | undefined) =>
  worktree ? { worktree: { path: worktree.path, branch: worktree.branch, state: worktree.state } } : {};


function queuePreview(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 20 || !value.every(item => typeof item === 'string')) return;
  return value.map(text => text.slice(0, 500));
}

export function historyTool(value: unknown, entryId: string): HistoryTool | undefined {
  const row = record(value);
  if (row.type !== 'tool' || !validToolKey(row.toolKey) || !validRequestId(row.toolName)) return;
  const identity = { entryId, key: row.toolKey, name: row.toolName, ...toolDetail(row) };
  if (row.ended !== true) return { ...identity, status: 'unknown' };
  return {
    ...identity,
    ended: true,
    status: row.isError === true ? 'error' : row.isError === false ? 'success' : 'unknown',
    result: typeof row.output === 'string' ? toolOutput(row.output) : undefined,
  };
}

export function agentEvent(value: unknown, id: string): Event | undefined {
  const event = record(value);
  switch (event.type) {
    case 'connected':
      if (event.sessionId !== id || typeof event.isStreaming !== 'boolean') throw new Error('事件流的会话标识或状态不匹配。');
      return { type: 'connected', running: event.isStreaming, ...(event.resumed === true && { resumed: true as const }) };
    case 'extension_ui_request': {
      const dialog = dialogRequest(event);
      if (dialog) return { type: 'dialog', dialog };
      return;
    }
    case 'extension_ui_closed':
      if (validRequestId(event.id)) return { type: 'dialog-closed', id: event.id };
      return;
    case 'compaction_end': return { type: 'compaction-end', aborted: event.aborted === true };
    case 'queue_update': {
      const { steeringCount, followUpCount } = event;
      if (isCount(steeringCount) && isCount(followUpCount)) {
        const steering = queuePreview(event.steering);
        const followUp = queuePreview(event.followUp);
        return { type: 'queue', steeringCount, followUpCount, ...(steering ? { steering } : {}), ...(followUp ? { followUp } : {}) };
      }
      return;
    }
    case 'context_usage': {
      const usage = contextUsage(event);
      if (usage) return { type: 'usage', usage };
      return;
    }
    case 'agent_start': return { type: 'started' };
    case 'auto_retry_start': {
      const { attempt, maxAttempts } = event;
      return isCount(attempt) && isCount(maxAttempts) ? { type: 'retry', attempt, maxAttempts } : undefined;
    }
    case 'auto_retry_end': return { type: 'retry-end' };
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
    case 'subagent_update': {
      const { toolCallId, toolName, toolKey } = event;
      if (!validRequestId(toolCallId) || !validRequestId(toolName) || (toolKey !== undefined && !validToolKey(toolKey))) return;
      const tool = { type: 'tool' as const, toolCallId, toolName, ...(toolKey === undefined ? {} : { toolKey }) };
      const { args, diff, agent, worktree, images } = toolDetail(event);
      if (event.type === 'subagent_update') return agent ? { ...tool, phase: 'agent', agent } : undefined;
      if (event.type === 'tool_execution_start') {
        return { ...tool, phase: 'start', ...(args ? { args } : {}), ...(epochMs(event.startedAt) ? { startedAt: event.startedAt } : {}) };
      }
      if (event.type === 'tool_execution_update') return { ...tool, phase: 'update', output: toolOutput(event.partialResult) };
      return {
        ...tool, phase: 'end', output: toolOutput(event.result), isError: typeof event.isError === 'boolean' ? event.isError : undefined,
        ...(args ? { args } : {}), ...(diff ? { diff } : {}), ...(worktree ? { worktree } : {}), ...(images ? { images } : {}),
      };
    }
    case 'background_task': {
      const task = backgroundTask(event);
      if (task) return { type: 'background', task };
      return;
    }
    case 'agent_settled':
    case 'prompt_done': return { type: 'settled', aborted: event.aborted === true };
    case 'message_start': {
      const source = record(event.message);
      if (source.role !== 'assistant') return;
      const { timestamp, provider, model } = source;
      const reply = epochMs(timestamp)
        ? { timestamp, ...(modelName(provider) ? { provider } : {}), ...(modelName(model) ? { model } : {}) } : undefined;
      const thinking = thinkingBlocks(source.content).blocks;
      return { type: 'snapshot', blocks: textBlocks(source.content), ...(Object.keys(thinking).length ? { thinking } : {}), ...(reply ? { reply } : {}) };
    }
    case 'message_end': {
      const result = message(event.message);
      if (result) return { type: 'message', message: result };
      return;
    }
    case 'message_update': {
      const update = record(event.assistantMessageEvent);
      const index = update.contentIndex;
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > 10_000) return;
      if (update.type === 'text_delta' && typeof update.delta === 'string') return { type: 'delta', index, text: update.delta };
      if (update.type === 'text_end' && typeof update.content === 'string') return { type: 'text-end', index, text: update.content };
      if (update.type === 'thinking_delta' && typeof update.delta === 'string') return update.delta ? { type: 'thinking-delta', index, text: update.delta } : undefined;
      if (update.type === 'thinking_start') return { type: 'activity', index, kind: 'thinking' };
      if (update.type === 'toolcall_start' || update.type === 'toolcall_delta') {
        // A call's name and id as the harness wrote them, bounded; its size so far (none yet at its start).
        const name = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f]/.test(value);
        if (!name(update.toolName)) return;
        const bytes = update.type === 'toolcall_start' ? 0 : update.bytes;
        if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return;
        return { type: 'activity', index, kind: 'toolcall', toolName: update.toolName as string, ...(name(update.id) ? { id: update.id as string } : {}), bytes };
      }
      if (update.type === 'thinking_end' || update.type === 'toolcall_end') return { type: 'activity-end', index };
      return;
    }
    case 'prompt_error':
    case 'extension_error':
      return { type: 'notice', text: String(event.errorMessage ?? event.error ?? '主机报告了运行错误。').slice(0, 2000),
        ...(event.recorded === true ? { recorded: true as const } : {}) };
  }
}

// Parse the SSE framing before parsing JSON. CRLF and UTF-8 can split across chunks.
export async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const data: string[] = [];
  let dataLength = 0;
  const limit = 32 * 1024 * 1024;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let start = 0;
      for (let index = buffer.search(/[\r\n]/); index >= 0; index = buffer.slice(start).search(/[\r\n]/)) {
        index += start;
        if (buffer[index] === '\r' && index === buffer.length - 1) break;
        const line = buffer.slice(start, index);
        start = index + (buffer[index] === '\r' && buffer[index + 1] === '\n' ? 2 : 1);
        if (line === '') {
          if (data.length) yield JSON.parse(data.join('\n')) as unknown;
          data.length = dataLength = 0;
        } else if (line.startsWith('data:') || line === 'data') {
          const field = line.slice(5).replace(/^ /, '');
          dataLength += field.length + 1;
          if (dataLength > limit) throw new Error('单个事件超过读取上限。');
          data.push(field);
        }
      }
      buffer = buffer.slice(start);
      if (buffer.length > limit) throw new Error('单个事件超过读取上限。');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
