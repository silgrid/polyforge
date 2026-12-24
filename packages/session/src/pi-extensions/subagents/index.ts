/**
 * polyforge-subagents: the `Agent`, `steer_subagent` and `get_subagent_result` tools for a native Pi session.
 *
 * Loaded by the Polyforge host with `pi -e <station>/pi-extensions/subagents/index.ts`
 * (never installed into `~/.pi/agent`). Each call runs a separate child Pi with
 * a fresh context (./runtime.ts) that can be steered while it runs (./steer.ts).
 * The host protocol is in ../PROTOCOL.md; the sources and licenses in ../SOURCE.md.
 *
 * In a subagent's own process tree (POLYFORGE_SUBAGENT=1, set for every child) the extension registers nothing:
 * a subagent never starts or steers agents, even through a `pi -e …` it runs in bash.
 */

import { sendHandshake, sessionIdOf } from '../common.ts';
import type { PiApi, PiContext } from '../common.ts';
import { dirname } from 'node:path';
import { DEFAULT_PROFILE, loadProfiles } from './profiles.ts';
import { AGENT_TOOL_NAME, SUBAGENT_ENV, createSubagents } from './runtime.ts';
import { RESULT_TOOL_NAME } from './result.ts';
import type { Subagents, SubagentsOptions } from './runtime.ts';
import { STEER_MAX_BYTES, STEER_TOOL_NAME } from './steer.ts';
import { MAX_INPUT_BYTES, MAX_INPUT_FILES } from './input.ts';

export { RESULT_TOOL_NAME };
/** The tools the handshake names, in this order (the host's list in pi-extensions.ts). */
export const SUBAGENT_TOOLS = [AGENT_TOOL_NAME, STEER_TOOL_NAME, RESULT_TOOL_NAME] as const;

/** The tool description's list of types, read when the extension loads (PROTOCOL.md §10). */
const TYPE_LINE_MAX = 300;
function typeLines(root: string, step: boolean): string[] {
  const catalog = loadProfiles(root, step);
  const lines = [...catalog.profiles.values()].map(profile => {
    const line = `- ${profile.name}: ${profile.description}`;
    return line.length > TYPE_LINE_MAX ? `${line.slice(0, TYPE_LINE_MAX - 1)}…` : line;
  });
  if (step) return lines;
  return [
    ...lines,
    `Custom types are Markdown files in ${catalog.dir || `${root}/agents`} (managed in Polyforge: 设置 → Harness → 子代理); a type added or changed there applies from the next Agent call, and an unknown or invalid one fails with the list of available types.`,
  ];
}

/**
 * Registers the tools and the lifecycle on `pi`; the options are for tests. Returns undefined, registering nothing,
 * inside a subagent (`env[POLYFORGE_SUBAGENT] === '1'`; `env` defaults to this process's).
 */
export function registerSubagents(pi: PiApi, options: Omit<SubagentsOptions, 'pi'> & { hostEnv?: NodeJS.ProcessEnv } = {}): Subagents | undefined {
  const { hostEnv = process.env, ...rest } = options;
  if (hostEnv[SUBAGENT_ENV] === '1') return undefined;
  const env = rest.env ?? hostEnv;
  const agents = createSubagents({ ...rest, pi, env });
  const step = env.PF_STEP !== undefined;
  const types = typeLines(dirname(agents.agentsDir), step);

  pi.registerTool({
    name: AGENT_TOOL_NAME,
    label: 'Agent',
    description: [
      'Launch a subagent to handle a self-contained task in a separate Pi process with a fresh context.',
      'The subagent sees only the prompt you write, so include every path, constraint and expected output it needs.',
      'It cannot ask questions; it works until done and its final message comes back to you.',
      step ? 'The tool waits for the result. To run several agents at once, make several Agent calls in one reply.'
        : 'It runs in the background by default: the tool returns at once, and when the agent finishes a notification with its result opens a new turn. With run_in_background: false the tool waits for the result.',
      'A session runs a limited number of subagents at once (set by the user in Polyforge); a call past the limit fails until one ends.',
      `With resume (the agent_id of an agent of this session that has ended) the same subagent continues with its whole history; the prompt is what to do next. ${RESULT_TOOL_NAME} reads an agent's status and result.`,
      `While it runs you can send it more instructions with ${STEER_TOOL_NAME}.`,
      `With isolation: "worktree" (the default of a custom type whose file says isolation: worktree; "none" opts out) it works in a new git worktree (its own branch from this checkout's last commit), so its edits never touch this checkout; the result names the branch and path and what changed (a worktree without changes is removed). It needs a git checkout without uncommitted changes to tracked files. With input_files (at most ${MAX_INPUT_FILES} text files of this session's directory, ${MAX_INPUT_BYTES / 1024} KiB in all) their contents are put in front of its prompt.`,
      'Available subagent_type values:',
      ...types,
    ].join('\n'),
    promptSnippet: 'Delegate self-contained tasks to a subagent with a fresh context',
    promptGuidelines: [
      'Use Agent for broad searches or independent multi-step work whose details the main conversation does not need; give it a complete prompt.',
      ...(step ? [] : ['After dispatching background agents, go on with other work or end your turn: each one\'s notification opens a new turn with its result. Do not wait for them or poll them. Pass run_in_background: false only when this turn cannot go on without the result.']),
      'To follow up on an agent that has finished (more work, a correction, a question about what it did), resume it instead of starting a new one that lacks its context.',
    ],
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', minLength: 1, maxLength: 200, description: 'A short (3-5 word) description of the task.' },
        prompt: { type: 'string', minLength: 1, description: 'The complete task for the subagent.' },
        subagent_type: {
          type: 'string', minLength: 1, maxLength: 64,
          description: `The profile to run: a built-in or a custom type listed above. Default: ${DEFAULT_PROFILE}.`,
        },
        run_in_background: { type: 'boolean', description: step
          ? 'Has no effect in a workflow step: the tool always waits for the result.'
          : 'Default true: return at once and be notified when the agent finishes. false: hold this turn until it finishes.' },
        resume: {
          type: 'string', minLength: 1, maxLength: 128,
          description: 'The agent_id of an ended agent of this session to continue with its history; subagent_type must be omitted or the same.',
        },
        isolation: {
          type: 'string', enum: ['worktree', 'none'],
          description: '"worktree": run the subagent in a new git worktree on its own branch, leaving this checkout untouched. "none": run it here even if its type isolates by default. Omitted: the type\'s default (custom types may set isolation: worktree). Not with resume (a resumed agent continues where it ran).',
        },
        input_files: {
          type: 'array', items: { type: 'string', minLength: 1 }, maxItems: MAX_INPUT_FILES,
          description: `Text files (paths relative to this session's directory) whose contents go in front of the prompt; at most ${MAX_INPUT_FILES}, ${MAX_INPUT_BYTES / 1024} KiB in all. Not with resume.`,
        },
      },
      required: ['description', 'prompt'],
      additionalProperties: false,
    },
    execute: (toolCallId, params, signal, onUpdate, ctx) => agents.execute(toolCallId, params, signal, onUpdate, ctx),
  });

  pi.registerTool({
    name: STEER_TOOL_NAME,
    label: 'Steer subagent',
    description: [
      'Send an additional instruction to a subagent (started with Agent) that is still running.',
      'The message is queued: it reaches the subagent after its current step ends (including a tool call that is running), before its next model call. It never interrupts the running command or reply.',
      'Steers sent during one step arrive together. A subagent that has already finished cannot be steered.',
    ].join('\n'),
    promptSnippet: 'Send more instructions to a running subagent',
    promptGuidelines: [
      'Use steer_subagent to correct or extend a running Agent\'s task instead of starting another agent; give the full agent_id.',
    ],
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', minLength: 1, maxLength: 128, description: 'The agent id the Agent tool returned (a UUID).' },
        message: { type: 'string', minLength: 1, description: `The instruction for the subagent (at most ${STEER_MAX_BYTES / 1024} KiB).` },
      },
      required: ['agent_id', 'message'],
      additionalProperties: false,
    },
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const agentId = typeof params.agent_id === 'string' ? params.agent_id.trim() : '';
      await agents.steer({ sessionId: sessionIdOf(ctx), agentId, message: params.message, by: 'model' });
      return {
        content: [{
          type: 'text',
          text: `Steer queued for agent ${agentId}. It reaches the agent after its current step ends, before its next model call; running work is not interrupted.`,
        }],
        details: { kind: 'polyforge-subagent-steer', agentId, disposition: 'queued' },
      };
    },
  });

  pi.registerTool({
    name: RESULT_TOOL_NAME,
    label: 'Get subagent result',
    description: [
      'Get the status and result of a subagent this session started with Agent: running (with its progress so far), completed (its final message), failed, stopped or interrupted, and a summary of its transcript.',
      'It answers at once and never waits for the agent.',
      'A result you receive here is not announced to you again when the agent ends.',
    ].join('\n'),
    promptSnippet: 'Read the status or result of a subagent',
    promptGuidelines: [
      step ? 'An Agent call returns its result itself; use get_subagent_result only to read that of an earlier agent again.'
        : 'Background agents announce their result when they finish; use get_subagent_result only to look at the progress of one or read a result again, never to wait for one.',
    ],
    executionMode: 'parallel',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', minLength: 1, maxLength: 128, description: 'The agent id the Agent tool returned (a UUID).' },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
    execute: (_toolCallId, params, _signal, _onUpdate, ctx) => agents.result(params, ctx),
  });

  pi.on('session_start', (_event, ctx: PiContext) => {
    agents.sessionStart(ctx);
    sendHandshake(ctx, 'subagents', SUBAGENT_TOOLS);
  });
  pi.on('session_shutdown', () => agents.sessionShutdown());
  return agents;
}

export default function polyforgeSubagents(pi: PiApi): void {
  registerSubagents(pi);
}
