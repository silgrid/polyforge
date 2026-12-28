import { askedQuestions, object as record } from '@polyforge/contract';
import { basename, join } from 'node:path';
import type { Frame } from './parse/index.ts';
import { polyforgeDataRoot } from './pi-extensions/common.ts';
import { readSubagentSettings } from './pi-extensions/subagents/settings.ts';

export interface PiExtension {
  id: string;
  tools: readonly string[];
}

export const bundledPiExtensions: readonly PiExtension[] = [
  { id: 'bg-tasks', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] },
  { id: 'subagents', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] },
];
type Value = Record<string, unknown>;

const backgroundStatus = new Map([['running', 'running'], ['succeeded', 'completed'], ['completed', 'completed'],
  ['stopped', 'stopped'], ['failed', 'failed'], ['interrupted', 'failed']]);

export function piBackgroundTask(value: unknown): Value | undefined {
  const entry = record(value);
  const data = record(entry?.data);
  const status = backgroundStatus.get(String(data?.status));
  if (entry?.type !== 'custom' || !data || !status) return;
  const common = { type: 'background_task', status, ...(typeof data.toolCallId === 'string' ? { toolCallId: data.toolCallId } : {}),
    ...(Number.isSafeInteger(data.startedAt) ? { startedAt: data.startedAt } : {}) };
  if (entry.customType === 'polyforge.bg-task' && typeof data.id === 'string' && typeof data.command === 'string') {
    return { ...common, taskId: data.id, kind: 'bash', label: data.command, detail: 'output' };
  }
  if (entry.customType === 'polyforge.subagent' && typeof data.agentId === 'string' && typeof data.description === 'string') {
    return { ...common, taskId: data.agentId, kind: 'agent', label: data.description, detail: 'transcript',
      ...(status === 'running' ? { steerable: true } : {}),
      ...(record(data.worktree) ? { worktree: data.worktree } : {}) };
  }
}

export function piCallAgent(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' ? details : undefined;
}

export function piAgentWorktree(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  const worktree = record(details?.worktree);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && typeof details.agentId === 'string' && worktree
    ? { agentId: details.agentId, path: worktree.path, branch: worktree.branch, state: worktree.state } : undefined;
}

function ownerDisabled(): readonly string[] {
  return readSubagentSettings(polyforgeDataRoot()).enabled ? [] : ['subagents'];
}

export interface PiExtensionLaunch {
  args: string[];
  tools: string[];
}

export type PiExtensionStatus = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };

function notified(event: Frame): Frame | undefined {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify' || typeof event.message !== 'string') return;
  try {
    return record(JSON.parse(event.message));
  } catch {
    return;
  }
}

/** Pi's dialogs carry only text: `ask_question` puts its questions into an input's placeholder and reads the answers back as JSON. */
export function piQuestions(event: Frame): Frame {
  if (event.type !== 'extension_ui_request' || event.method !== 'input' || typeof event.placeholder !== 'string' ||
      !event.placeholder.startsWith('{"polyforgeQuestions":')) return event;
  const { placeholder, ...request } = event;
  let questions;
  try { questions = askedQuestions(JSON.parse(placeholder).polyforgeQuestions); } catch {}
  return { ...request, method: 'questions', questions };
}

export function piBackgroundAgent(event: Frame): Value | undefined {
  const agent = notified(event);
  return typeof agent?.polyforgeAgent === 'string' ? { type: 'subagent_update', toolCallId: agent.polyforgeAgent, toolName: 'Agent', agent } : undefined;
}

export function piExtensionHandshake(event: Frame): { id: string; protocol: unknown; tools: unknown } | undefined {
  const hello = notified(event);
  return typeof hello?.polyforgeExtension === 'string'
    ? { id: hello.polyforgeExtension, protocol: hello.protocol, tools: hello.tools } : undefined;
}

export interface PiExtensions {
  launch(bin: string): Promise<PiExtensionLaunch | undefined>;
  startFailed(bin: string, error: unknown): Promise<boolean>;
  status(bin: string): Promise<PiExtensionStatus>;
}

export function createPiExtensions({ root, disabled = ownerDisabled }: { root: string; disabled?: () => readonly string[] }): PiExtensions {
  const starts = new Map<string, PiExtensionStatus>();
  const entryOf = (extension: PiExtension) => join(root, extension.id, 'index.ts');
  const launch = (): PiExtensionLaunch => {
    const off = disabled();
    const kept = bundledPiExtensions.filter(extension => !off.includes(extension.id));
    return { args: kept.flatMap(extension => ['-e', entryOf(extension)]), tools: kept.flatMap(extension => [...extension.tools]) };
  };
  const diagnostic = (stderr: string): string => stderr.split('\n').map(line => line.trim()).filter(Boolean)
    .find(text => text.includes('Failed to load extension'))?.replaceAll(`${root}/`, `${basename(root)}/`)
    .replace(/^Error: /, '').slice(0, 300) ?? '';
  return {
    async launch(bin) {
      if (starts.get(bin)?.state === 'degraded') return undefined;
      starts.set(bin, { state: 'enabled' });
      return launch();
    },
    async startFailed(bin, error) {
      const message = error instanceof Error ? error.message : '';
      if (!message.includes('Failed to load extension')) return false;
      const entry = launch().args.find((arg, index) => index % 2 === 1 && message.includes(arg));
      if (!entry) return false;
      starts.set(bin, { state: 'degraded', reason: diagnostic(message.slice(message.indexOf('Failed to load extension'))) || message });
      return true;
    },
    async status(bin) {
      return starts.get(bin) ?? { state: 'pending' };
    },
  };
}
