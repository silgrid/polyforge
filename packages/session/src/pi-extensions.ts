import { object as record } from '@polyforge/contract';
import { basename, join } from 'node:path';
import type { Frame } from './parse/index.ts';
import { polyforgeDataRoot } from './pi-extensions/common.ts';
import { readSubagentSettings } from './pi-extensions/subagents/settings.ts';

// Only a native workstation Pi session loads the Bundle's extensions, with `-e`; nothing is installed into an agent
// directory, so terminal Pi and step agents never see them. A start that dies loading one makes that Pi's sessions start
// without them, and the Harness snapshot says why.

export interface PiExtension {
  /** The handshake's `polyforgeExtension`. */
  id: string;
  /** What a launch's --tools allowlist names. */
  tools: readonly string[];
}

export const bundledPiExtensions: readonly PiExtension[] = [
  { id: 'bg-tasks', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] },
  { id: 'subagents', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] },
];
type Value = Record<string, unknown>;

// An extension's status words as the host's (PROTOCOL.md §4.3): an interrupted record is a failure.
const backgroundStatus = new Map([['running', 'running'], ['succeeded', 'completed'], ['completed', 'completed'],
  ['stopped', 'stopped'], ['failed', 'failed'], ['interrupted', 'failed']]);

/**
 * The host's `background_task` event for the entry an extension appends on every status change of its background work
 * (PROTOCOL.md §4). `toolCallId` names the call that started it. The work lives only as long as its Pi process.
 */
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
    // The page steers a running sub-agent through its inbox (pi-steer.ts).
    return { ...common, taskId: data.agentId, kind: 'agent', label: data.description, detail: 'transcript',
      ...(status === 'running' ? { steerable: true } : {}),
      // An isolated sub-agent names its git worktree (PROTOCOL.md §11); tool-projection.ts bounds it.
      ...(record(data.worktree) ? { worktree: data.worktree } : {}) };
  }
}

/** For the host's `subagent_update`. A background agent's call returns with it still running; the rest comes as notifies. */
export function piCallAgent(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' ? details : undefined;
}

/** For the call's card, of an isolated agent (PROTOCOL.md §11); tool-projection.ts bounds it. */
export function piAgentWorktree(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  const worktree = record(details?.worktree);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && typeof details.agentId === 'string' && worktree
    ? { agentId: details.agentId, path: worktree.path, branch: worktree.branch, state: worktree.state } : undefined;
}

/**
 * Read at each native start: subagents while the owner has 「启用子代理」 off (subagent-settings.ts publishes it to the
 * data root). A session started then has neither its `-e` nor its tool names.
 */
function ownerDisabled(): readonly string[] {
  return readSubagentSettings(polyforgeDataRoot()).enabled ? [] : ['subagents'];
}

export interface PiExtensionLaunch {
  args: string[];
  tools: string[];
}

export type PiExtensionStatus = { state: 'enabled' | 'pending' } | { state: 'degraded'; reason: string };

/** An extension speaks to the host through a notify whose text is JSON. */
function notified(event: Frame): Frame | undefined {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify' || typeof event.message !== 'string') return;
  try {
    return record(JSON.parse(event.message));
  } catch {
    return;
  }
}

/** A background sub-agent's progress and end, sent after its call returned (PROTOCOL.md §5). */
export function piBackgroundAgent(event: Frame): Value | undefined {
  const agent = notified(event);
  return typeof agent?.polyforgeAgent === 'string' ? { type: 'subagent_update', toolCallId: agent.polyforgeAgent, toolName: 'Agent', agent } : undefined;
}

/** Sent from session_start: a notify `{polyforgeExtension, protocol, version, tools}`. */
export function piExtensionHandshake(event: Frame): { id: string; protocol: unknown; tools: unknown } | undefined {
  const hello = notified(event);
  return typeof hello?.polyforgeExtension === 'string'
    ? { id: hello.polyforgeExtension, protocol: hello.protocol, tools: hello.tools } : undefined;
}

/** Nothing is checked before a start: the first start is the check, and Settings shows the state only after one ran. */
export interface PiExtensions {
  /** With the extensions the owner left on; undefined once a start died on them. */
  launch(bin: string): Promise<PiExtensionLaunch | undefined>;
  /** Whether a start died loading one of the entries; that Pi then goes without them. */
  startFailed(bin: string, error: unknown): Promise<boolean>;
  /** Of `bin`'s last start; pending before one. */
  status(bin: string): Promise<PiExtensionStatus>;
}

/** `root` holds `<id>/index.ts` for each; `disabled` reads the owner's toggle. */
export function createPiExtensions({ root, disabled = ownerDisabled }: { root: string; disabled?: () => readonly string[] }): PiExtensions {
  // How the last start of each Pi went.
  const starts = new Map<string, PiExtensionStatus>();
  const entryOf = (extension: PiExtension) => join(root, extension.id, 'index.ts');
  const launch = (): PiExtensionLaunch => {
    const off = disabled();
    const kept = bundledPiExtensions.filter(extension => !off.includes(extension.id));
    return { args: kept.flatMap(extension => ['-e', entryOf(extension)]), tools: kept.flatMap(extension => [...extension.tools]) };
  };
  /** Pi's own words for a failed load, with the root shortened to its name. */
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
