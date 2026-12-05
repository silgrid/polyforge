import { createPiSelfCheck } from '@polyforge/harness/picompat';
import type { PiExtension, PiSelfCheck } from '@polyforge/harness/picompat';
import { record } from './http.ts';
import { polyforgeDataRoot } from './pi-extensions/common.ts';
import { readSubagentSettings } from './pi-extensions/subagents/settings.ts';

// The Bundle ships three Pi extensions, `station/pi-extensions/<id>/index.ts`, and only a native workstation Pi
// session loads them, with `-e`; nothing is installed into an agent directory, so terminal Pi and pf's step agents
// never see them. Pi exits when any extension fails to load, so each Pi installation is self-checked against this
// Bundle's copy before a native session uses them — the shared Pi extension self-check (@polyforge/harness/picompat,
// cut-list M3; the station's pi steps check their own set with it): a Pi started with only these extensions must report
// every handshake before it answers its first RPC command, and the verdict is kept per installation and the tree's
// digest, so a changed extension file is checked again. A failed check, or a native start that dies on one of these
// files, makes the sessions of that installation start without them; the Harness snapshot shows the state, and why,
// as piExtensions (through Adapter.extensionStatus). adapters/pi.ts owns the one instance and gives it the Bundle's
// directory.

export const bundledPiExtensions: readonly PiExtension[] = [
  { id: 'bg-tasks', tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] },
  { id: 'subagents', tools: ['Agent', 'steer_subagent', 'get_subagent_result'] },
  // The host's session rules in the system prompt (PROTOCOL.md §12): no tools, no handshake.
  { id: 'session-rules', tools: [], handshake: false },
];
type Value = Record<string, unknown>;

// An extension's status words, as the host's (PROTOCOL.md §4.3): an interrupted record is a failure.
const backgroundStatus = new Map([['running', 'running'], ['succeeded', 'completed'], ['completed', 'completed'],
  ['stopped', 'stopped'], ['failed', 'failed'], ['interrupted', 'failed']]);

/**
 * The host's `background_task` event for the custom entry an extension appends on every status change of its
 * background work (PROTOCOL.md §4): a command (`polyforge.bg-task`, its log as detail) or a sub-agent, foreground or
 * background (`polyforge.subagent`, its session as detail, steerable while it runs). `toolCallId` names the call that started it. The work lives only as
 * long as its Pi process.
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
    // A running sub-agent (foreground or background) takes steers from the page through its inbox (pi-steer.ts).
    return { ...common, taskId: data.agentId, kind: 'agent', label: data.description, detail: 'transcript',
      ...(status === 'running' ? { steerable: true } : {}),
      // An isolated sub-agent names its git worktree (PROTOCOL.md §11); tool-projection.ts bounds it.
      ...(record(data.worktree) ? { worktree: data.worktree } : {}) };
  }
}

/**
 * The progress of a foreground `Agent` call in its update or result `details` (PROTOCOL.md §5), for the host's
 * `subagent_update`. A background agent's call returns at once; its progress comes as entries.
 */
export function piForegroundAgent(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && details.background !== true ? details : undefined;
}

/**
 * The worktree an isolated `Agent` call names in its result `details` (PROTOCOL.md §11), foreground or background, for
 * the call's card: `{agentId, path, branch, state}`, bounded by tool-projection.ts.
 */
export function piAgentWorktree(toolName: unknown, result: unknown): Value | undefined {
  const details = record(record(result)?.details);
  const worktree = record(details?.worktree);
  return toolName === 'Agent' && details?.kind === 'polyforge-subagent' && typeof details.agentId === 'string' && worktree
    ? { agentId: details.agentId, path: worktree.path, branch: worktree.branch, state: worktree.state } : undefined;
}

/**
 * The extensions the owner turned off, read at each native start: subagents when 设置 → Harness → 子代理 → Pi →
 * 「启用子代理」 is off (published to the data root by subagent-settings.ts). They stay in the self-check, so turning
 * one on again needs no new check; a session started while it was off has neither its `-e` nor its tool names.
 */
function ownerDisabled(): readonly string[] {
  return readSubagentSettings(polyforgeDataRoot()).enabled ? [] : ['subagents'];
}

/** What a native Pi start asks of the extensions: their launch, a start that died on them, their state for Settings. */
export type PiExtensions = Pick<PiSelfCheck, 'launch' | 'startFailed' | 'status'>;

/** The self-check of the Bundle's extensions; `root` is the Bundle's pi-extensions directory (`<id>/index.ts` each). */
export function createPiExtensions({ root, timeoutMs, disabled = ownerDisabled }:
  { root: string; timeoutMs?: number; disabled?: () => readonly string[] }): PiExtensions {
  return createPiSelfCheck({ set: { root, extensions: bundledPiExtensions, label: 'Bundle 的 pi-extensions' }, timeoutMs, disabled });
}
