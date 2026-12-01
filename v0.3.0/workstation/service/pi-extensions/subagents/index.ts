/**
 * polyforge-subagents: the `Agent` tool for a native Pi session.
 *
 * Loaded by the Polyforge host with `pi -e <station>/pi-extensions/subagents/index.ts`
 * (never installed into `~/.pi/agent`). Each call runs a separate child Pi with
 * a fresh context (./runtime.ts); version 1 has two built-in profiles and no
 * resume, steer, result polling or profiles on disk. The host protocol is in
 * ../PROTOCOL.md; the sources and licenses in ../SOURCE.md.
 */

import { sendHandshake } from '../common.ts';
import type { PiApi, PiContext } from '../common.ts';
import { BUILTIN_PROFILES, DEFAULT_PROFILE } from './profiles.ts';
import { AGENT_TOOL_NAME, MAX_BACKGROUND_AGENTS, createSubagents } from './runtime.ts';
import type { Subagents, SubagentsOptions } from './runtime.ts';

const profileLines = [...BUILTIN_PROFILES.values()].map(profile => `- ${profile.name}: ${profile.description}`).join('\n');

/** Registers the tool and the lifecycle on `pi`; the options are for tests. */
export function registerSubagents(pi: PiApi, options: Omit<SubagentsOptions, 'pi'> = {}): Subagents {
  const agents = createSubagents({ ...options, pi });

  pi.registerTool({
    name: AGENT_TOOL_NAME,
    label: 'Agent',
    description: [
      'Launch a subagent to handle a self-contained task in a separate Pi process with a fresh context.',
      'The subagent sees only the prompt you write, so include every path, constraint and expected output it needs.',
      'It cannot ask questions; it works until done and its final message comes back to you.',
      `With run_in_background the tool returns at once and this session is notified when the agent finishes (at most ${MAX_BACKGROUND_AGENTS} at a time); otherwise the tool waits for the result.`,
      'Available subagent_type values:',
      profileLines,
    ].join('\n'),
    promptSnippet: 'Delegate self-contained tasks to a subagent with a fresh context',
    promptGuidelines: [
      'Use Agent for broad searches or independent multi-step work whose details the main conversation does not need; give it a complete prompt.',
      'Do not poll a background Agent: the session is notified when it finishes.',
    ],
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', minLength: 1, maxLength: 200, description: 'A short (3-5 word) description of the task.' },
        prompt: { type: 'string', minLength: 1, description: 'The complete task for the subagent.' },
        subagent_type: {
          type: 'string', enum: [...BUILTIN_PROFILES.keys()],
          description: `The profile to run. Default: ${DEFAULT_PROFILE}.`,
        },
        run_in_background: { type: 'boolean', description: 'Return at once and be notified when the agent finishes.' },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    },
    execute: (toolCallId, params, signal, onUpdate, ctx) => agents.execute(toolCallId, params, signal, onUpdate, ctx),
  });

  pi.on('session_start', (_event, ctx: PiContext) => {
    agents.sessionStart(ctx);
    sendHandshake(ctx, 'subagents', [AGENT_TOOL_NAME]);
  });
  pi.on('session_shutdown', () => agents.sessionShutdown());
  return agents;
}

export default function polyforgeSubagents(pi: PiApi): void {
  registerSubagents(pi);
}
