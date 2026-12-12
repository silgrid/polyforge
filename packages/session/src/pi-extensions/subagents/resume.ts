import { BUILTIN_PROFILES } from './profiles.ts';
import { AgentLookupError, effectiveStatus, lookupAgent } from './records.ts';
import type { SubagentRecord } from './runtime.ts';

/**
 * `Agent{resume: <agent id>}`: continues an ended agent of this session. The child Pi starts again with the same
 * `--session-dir <agent dir> --session-id <agent id>`, so it opens the same session file and the new prompt follows
 * its whole history (SUBAGENT-v2 plan §1.3; Pi 1.4.0 and 1.7.0). It runs with the parent session's current model and
 * thinking level, as a new agent does (owner, 12-02), under the profile it first ran with.
 */

export interface ResumeTarget {
  agentId: string;
  /** The profile it ran with; a resume cannot change it. */
  subagentType: string;
  previous: SubagentRecord;
}

/**
 * Checks that `agentId` names an agent this session started that is not running, and that `subagentType` (when the
 * call gives one) is the one it ran with. Throws an AgentLookupError whose message is for the model.
 * `running(agentId)`: whether this Pi process runs it now.
 */
export function resolveResume(input: {
  agentsDir: string; sessionId: string; agentId: unknown; subagentType?: string; running(agentId: string): boolean;
  /** SA3: the profiles that exist now (built-ins and custom types); default the built-ins. */
  profiles?: ReadonlyMap<string, unknown>;
}): ResumeTarget {
  const previous = lookupAgent(input.agentsDir, input.sessionId, input.agentId, 'Agent resume');
  const { agentId } = previous;
  if (input.running(agentId)) {
    throw new AgentLookupError('running', `Agent resume: agent ${agentId} is still running; steer it with steer_subagent, or wait for it (get_subagent_result with wait) and resume it then.`);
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
