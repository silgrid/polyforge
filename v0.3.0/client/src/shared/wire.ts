import type { ContextUsage, Dialog, HistoryTool, Message, Event, SubagentRun, ToolArgs, ToolDetail, ToolDiff } from './contract.ts';

export const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function textBlocks(value: unknown): Record<number, string> {
  if (typeof value === 'string') return { 0: value };
  const blocks: Record<number, string> = {};
  if (!Array.isArray(value)) return blocks;
  value.forEach((item, index) => {
    const block = record(item);
    if (block.type === 'text' && typeof block.text === 'string') blocks[index] = block.text;
    if (block.type === 'image') blocks[index] = '[图片]';
  });
  return blocks;
}

export function message(value: unknown): Message | null {
  const source = record(value);
  if (source.role !== 'user' && source.role !== 'assistant') return null;
  const text = Object.values(textBlocks(source.content)).join('\n');
  if (!text) return null;
  const { timestamp } = source;
  return typeof timestamp === 'number' && Number.isSafeInteger(timestamp) && timestamp > 0
    ? { role: source.role, text, timestamp } : { role: source.role, text };
}

export function validRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
}

function dialogRequest(event: Record<string, unknown>): Dialog | undefined {
  if (!validRequestId(event.id) || typeof event.title !== 'string') return;
  if (event.expiresAt !== undefined && (typeof event.expiresAt !== 'number' || !Number.isFinite(event.expiresAt))) return;
  const base = { id: event.id, title: event.title, expiresAt: event.expiresAt as number | undefined };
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
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// The workstation bounds these fields; the client only refuses what exceeds its own display limits.
function toolArgs(value: unknown, limit = 8_192): ToolArgs | undefined {
  if (!isObject(value) || !Object.keys(value).length) return;
  return JSON.stringify(value).length <= limit ? value : undefined;
}

function toolDiff(value: unknown): ToolDiff | undefined {
  if (!isObject(value) || typeof value.patch !== 'string' || !isCount(value.added) ||
      (value.removed !== undefined && !isCount(value.removed))) return;
  const limit = 32_000;
  const patch = value.patch.length > limit ? `${value.patch.slice(0, limit)}\n…（diff 已截断）` : value.patch;
  return { patch, added: value.added, ...(isCount(value.removed) ? { removed: value.removed } : {}) };
}

function subagent(value: unknown): SubagentRun | undefined {
  if (!isObject(value) || !['running', 'completed', 'failed', 'stopped'].includes(value.status as string) ||
      !isCount(value.toolCount) || !Array.isArray(value.tools)) return;
  const tools: SubagentRun['tools'] = [];
  for (const item of value.tools.slice(-20)) {
    if (!isObject(item) || !validRequestId(item.name) || !['running', 'success', 'error'].includes(item.status as string)) return;
    const args = toolArgs(item.args, 2_048);
    tools.push({ name: item.name, status: item.status as SubagentRun['tools'][number]['status'], ...(args ? { args } : {}) });
  }
  const result = typeof value.result === 'string' && value.result ? value.result.slice(0, 4_000) : undefined;
  return { status: value.status as SubagentRun['status'], toolCount: value.toolCount, tools, ...(result ? { result } : {}) };
}

function toolDetail(row: Record<string, unknown>): ToolDetail {
  const args = toolArgs(row.args);
  const diff = toolDiff(row.diff);
  const agent = subagent(row.agent);
  return { ...(args ? { args } : {}), ...(diff ? { diff } : {}), ...(agent ? { agent } : {}) };
}

/** Reads `usedTokens` and `contextWindow` from a `context_usage` event or a lease's `contextUsage`. */
export function contextUsage(value: unknown): ContextUsage | undefined {
  const event = record(value);
  const usage: ContextUsage = {};
  if (isCount(event.usedTokens)) usage.usedTokens = event.usedTokens;
  if (isCount(event.contextWindow) && event.contextWindow > 0) usage.contextWindow = event.contextWindow;
  return usage.usedTokens === undefined && usage.contextWindow === undefined ? undefined : usage;
}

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
      return { type: 'connected', running: event.isStreaming };
    case 'extension_ui_request': {
      const dialog = dialogRequest(event);
      if (dialog) return { type: 'dialog', dialog };
      return;
    }
    case 'extension_ui_closed':
      if (validRequestId(event.id)) return { type: 'dialog-closed', id: event.id };
      return;
    case 'claude_force_stop_needed': {
      if (!Array.isArray(event.work) || !event.work.length) return;
      const work = event.work.map(record);
      if (work.every(item => typeof item.id === 'string' && typeof item.label === 'string')) {
        return { type: 'force-stop-needed', work: work.map(item => ({ id: item.id as string, label: item.label as string })) };
      }
      return;
    }
    case 'compaction_end': return { type: 'compaction-end', aborted: event.aborted === true };
    case 'queue_update': {
      const { steeringCount, followUpCount } = event;
      if (typeof steeringCount === 'number' && Number.isSafeInteger(steeringCount) && steeringCount >= 0 &&
          typeof followUpCount === 'number' && Number.isSafeInteger(followUpCount) && followUpCount >= 0) {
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
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
    case 'subagent_update': {
      const { toolCallId, toolName, toolKey } = event;
      if (!validRequestId(toolCallId) || !validRequestId(toolName) || (toolKey !== undefined && !validToolKey(toolKey))) return;
      const tool = { type: 'tool' as const, toolCallId, toolName, ...(toolKey === undefined ? {} : { toolKey }) };
      const { args, diff, agent } = toolDetail(event);
      if (event.type === 'subagent_update') return agent ? { ...tool, phase: 'agent', agent } : undefined;
      if (event.type === 'tool_execution_start') return { ...tool, phase: 'start', ...(args ? { args } : {}) };
      if (event.type === 'tool_execution_update') return { ...tool, phase: 'update', output: toolOutput(event.partialResult) };
      return {
        ...tool, phase: 'end', output: toolOutput(event.result), isError: typeof event.isError === 'boolean' ? event.isError : undefined,
        ...(args ? { args } : {}), ...(diff ? { diff } : {}),
      };
    }
    case 'agent_settled':
    case 'prompt_done': return { type: 'settled', aborted: event.aborted === true };
    case 'message_start': {
      const source = record(event.message);
      if (source.role === 'assistant') return { type: 'snapshot', blocks: textBlocks(source.content) };
      return;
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
      return;
    }
    case 'prompt_error':
    case 'extension_error':
      return { type: 'notice', text: String(event.errorMessage ?? event.error ?? '工作站报告了运行错误。').slice(0, 2000) };
    case 'startup_error':
      throw new Error(typeof event.errorMessage === 'string' ? event.errorMessage.slice(0, 2000) : '工作站无法启动会话。');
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
          if (dataLength > limit) throw new Error('单个事件超过客户端读取上限。');
          data.push(field);
        }
      }
      buffer = buffer.slice(start);
      if (buffer.length > limit) throw new Error('单个事件超过客户端读取上限。');
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
