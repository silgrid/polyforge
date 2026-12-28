import { BUILTIN_PROFILES } from './profiles.ts';
import { AgentLookupError, effectiveStatus, lookupAgent } from './records.ts';
import type { SubagentRecord } from './runtime.ts';

/**
 * The child Pi starts again with the same `--session-dir` and `--session-id`, so it opens the same session file and the new
 * prompt follows its whole history (Pi 1.4.0 and 1.7.0). It runs with the parent session's current model and thinking
 * level, as a new agent does, under the profile it first ran with.
 */

export interface ResumeTarget {
  agentId: string;
  /** A resume cannot change it. */
  subagentType: string;
  previous: SubagentRecord;
}

/** Throws an AgentLookupError whose message is for the model. `running(agentId)`: whether this Pi process runs it now. */
export function resolveResume(input: {
  agentsDir: string; sessionId: string; agentId: unknown; subagentType?: string; running(agentId: string): boolean;
  /** Those that exist now; default the built-ins. */
  profiles?: ReadonlyMap<string, unknown>;
}): ResumeTarget {
  const previous = lookupAgent(input.agentsDir, input.sessionId, input.agentId, 'Agent resume');
  const { agentId } = previous;
  if (input.running(agentId)) {
    throw new AgentLookupError('running', `Agent resume: agent ${agentId} is still running; steer it with steer_subagent, or resume it once it has ended.`);
  }
  if (effectiveStatus(previous) === 'running') {
    throw new AgentLookupError('running', `Agent resume: agent ${agentId} is still running in another Pi process on this session; it can be resumed once it ended.`);
  }
  if (!(input.profiles ?? BUILTIN_PROFILES).has(previous.subagentType)) {
    throw new AgentLookupError('unrecorded', `Agent resume: agent ${agentId} ran with profile ${JSON.stringify(previous.subagentType)}, which does not exist any more (a custom type that was deleted or is now invalid, or one this version does not have).`);
  }
  if (input.subagentType !== undefined && input.subagentType !== previous.subagentType) {
    throw new AgentLookupError('invalid', `Agent resume: agent ${agentId} ran as ${previous.subagentType}; omit subagent_type or pass ${previous.subagentType}.`);
  }
  return { agentId, subagentType: previous.subagentType, previous };
}
