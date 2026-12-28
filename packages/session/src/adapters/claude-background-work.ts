import { record } from '@polyforge/contract';
import { subagentArgsBudget, toolArgs } from '../tool-projection.ts';

type Frame = Record<string, unknown>;
const text = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

type ShellTask = { kind: 'bash' | 'monitor'; label: string; toolCallId?: string; startedAt: number; background: boolean };

/** Undefined for a status this version does not know. */
function shellTaskStatus(value: unknown): 'running' | 'completed' | 'failed' | 'stopped' | undefined {
  switch (value) {
    case 'running': case 'pending': return 'running';
    case 'completed': case 'success': return 'completed';
    case 'failed': case 'error': return 'failed';
    case 'killed': case 'stopped': case 'cancelled': return 'stopped';
  }
}
// Keyed by the parent tool call, whose ID its frames carry in parent_tool_use_id.
type Subagent = {
  toolName: string;
  background: boolean;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  toolCount: number;
  tools: Map<string, { name: string; args?: Frame; status: 'running' | 'success' | 'error' }>;
  summary?: string;
  lastText?: string;
  /** Claude's task id for the run, which names its sidecar transcript (`subagents/agent-<id>.jsonl`). */
  agentId?: string;
};
const subagentToolMemory = 32;
const agentRunMemory = 256;
const ownCallMemory = 4096;
const subagentToolsShown = 12;
const subTaskMemory = 64;
const subagentTextLimit = 2048;

/** A Claude runtime's background commands, sub-agents and timers. `tools`: the main session's calls of the running turn. */
export function claudeBackgroundWork(emit: (event: Frame) => void, tools: ReadonlyMap<string, { toolName: string; input: unknown }>) {
  // The main session's own calls, kept across turns: a background task is the session's only when one of them started
  // it. A sub-agent's background command reports at the top level too, naming the sub-agent's call.
  const ownCalls = new Set<string>();
  const agents = new Map<string, Subagent>();
  const nativeTasks = new Set<string>();
  const shellTasks = new Map<string, ShellTask>();
  // Claude's `local_agent` tasks by task id.
  const agentTasks = new Map<string, { label: string; background: boolean; toolCallId?: string; startedAt: number; reported: boolean;
    waitingSince?: number }>();
  // A sub-agent's own background commands by task id: never the session's work, only what a waiting agent waits on.
  const subTasks = new Map<string, { parent: string; label: string; startedAt: number; status: 'running' | 'completed' | 'failed' | 'stopped' }>();
  // Each `local_agent` task's first run by task id, kept after it ends: the main agent's SendMessage can wake it under the
  // same task id, and the woken run is that agent again. A woken agent not among them (it ran under an earlier runtime,
  // or long ago) gets a card keyed by the waking call, and the host finds its saved card by the agent id (host.ts
  // subagentEvent).
  const agentRuns = new Map<string, { toolCallId: string; label: string; card?: Subagent }>();
  // A call that woke an agent → the call that started it, while the woken run lasts.
  const wokenBy = new Map<string, string>();
  // The session's timers (CronCreate, ScheduleWakeup) by id, each as last reported.
  const crons = new Map<string, Frame>();
  // The tasks `background_tasks_changed` has listed (taskLevel).
  const leveled = new Set<string>();
  // Background work that ended since Claude's last turn began. Claude follows it up with a turn of its own, which opens
  // with these notice rows (wake); a prompt's turn takes them in instead.
  let wakes: Frame[] = [];

  function emitAgent(parentId: string): void {
    const agent = agents.get(parentId);
    if (!agent) return;
    const result = agent.summary ?? agent.lastText;
    emit({ type: 'subagent_update', toolCallId: parentId, toolName: agent.toolName, agent: {
      status: agent.status, toolCount: agent.toolCount, tools: [...agent.tools.values()].slice(-subagentToolsShown),
      ...(result ? { result } : {}), ...(agent.background ? { background: true } : {}), ...(agent.agentId ? { agentId: agent.agentId } : {}),
    } });
  }

  /** A notification without a status is completed. */
  const taskStatus = (raw: Frame) => shellTaskStatus(raw.subtype === 'task_notification' ? raw.status ?? 'completed' : record(raw.patch).status);

  /**
   * An agent whose reply ended with a command of its own still running: Claude reports it `completed` and runs it again
   * when the command ends. It has not ended: its card stays running and nothing wakes the main session for it.
   */
  const waitsOnOwnWork = (raw: Frame) => raw.status === 'completed' && [...subTasks.values()].some(task =>
    task.status === 'running' && task.parent === agentTasks.get(raw.task_id as string)?.toolCallId);
  /**
   * Claude's `local_bash` tasks: a `Bash` command run in the background, or a `Monitor`. A foreground command is its own
   * tool call's business.
   */
  function shellTask(raw: Frame): void {
    const taskId = raw.task_id as string;
    if (raw.subtype === 'task_started') {
      if (raw.task_type !== 'local_bash' || shellTasks.has(taskId)) return;
      const toolCallId = typeof raw.tool_use_id === 'string' && raw.tool_use_id ? raw.tool_use_id : undefined;
      if (toolCallId && !ownCalls.has(toolCallId)) subagentCommand(taskId, toolCallId, raw);
      if (!toolCallId || !ownCalls.has(toolCallId)) return;
      const call = toolCallId ? tools.get(toolCallId) : undefined;
      const monitor = call?.toolName === 'Monitor';
      const args = record(call?.input);
      const command = text(args.command);
      const description = text(raw.description) || text(args.description);
      const task: ShellTask = {
        kind: monitor ? 'monitor' : 'bash', label: (monitor ? description || command : command || description) || taskId,
        toolCallId, startedAt: Date.now(), background: raw.is_backgrounded === true || monitor || args.run_in_background === true,
      };
      shellTasks.set(taskId, task);
      if (task.background) reportShellTask(taskId, task, 'running');
      return;
    }
    if (subTasks.has(taskId)) {
      const status = taskStatus(raw);
      if ((raw.subtype === 'task_notification' || raw.subtype === 'task_updated') && status && status !== 'running') endSubagentCommand(taskId, status);
      return;
    }
    const task = shellTasks.get(taskId);
    if (!task) return;
    const patch = record(raw.patch);
    const status = taskStatus(raw);
    if (raw.subtype === 'task_updated' && patch.is_backgrounded === true && !task.background) {
      task.background = true;
      if (status === undefined || status === 'running') reportShellTask(taskId, task, 'running');
    }
    if ((raw.subtype !== 'task_notification' && raw.subtype !== 'task_updated') || !status || status === 'running') return;
    shellTasks.delete(taskId);
    leveled.delete(taskId);
    if (!task.background) return;
    reportShellTask(taskId, task, status);
    // Claude follows up only work that ended by itself, never a task that was stopped.
    if (status !== 'stopped') {
      const seconds = ((Date.now() - task.startedAt) / 1000).toFixed(1);
      wakeNotice('bg-task', `Background task \`${taskId}\` ${status}\n${task.kind === 'monitor' ? 'monitor' : 'command'}: ${task.label} · duration ${seconds}s`);
    }
  }

  /** A `local_agent` task; a background one's detail is the sidecar transcript Claude writes (claude-background.ts). */
  function agentTask(raw: Frame): void {
    const taskId = raw.task_id as string;
    if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
      if (agentTasks.has(taskId)) return resumeAgentTask(taskId);
      const run = agentRuns.get(taskId);
      // An agent the main agent's SendMessage wakes long after its call left ownCalls is still the session's.
      const named = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : undefined;
      if (!(run && ownCalls.has(run.toolCallId)) && !(named && ownCalls.has(named))) return;
      const agent = { label: run?.label ?? agentLabel(raw), background: raw.is_backgrounded === true,
        ...(run ? { toolCallId: run.toolCallId } : {}), startedAt: Date.now(), reported: false };
      agentTasks.set(taskId, agent);
      if (agent.background) reportAgentTask(taskId, 'running');
      return;
    }
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    const patch = record(raw.patch);
    if (raw.subtype === 'task_updated' && patch.is_backgrounded === true && !agent.background) {
      agent.background = true;
      reportAgentTask(taskId, 'running');
    }
    if (raw.subtype === 'task_notification' && waitsOnOwnWork(raw)) {
      agent.waitingSince ??= Date.now();
      reportAgentTask(taskId, 'running');
      return;
    }
    // Stopped as it waits: Claude sends no task_notification for it.
    if (raw.subtype === 'task_updated' && agent.waitingSince !== undefined && taskStatus(raw) === 'stopped') return stopAgentTask(taskId);
    if (raw.subtype !== 'task_notification') return;
    const status = shellTaskStatus(raw.status ?? 'completed');
    endAgentTask(taskId, status && status !== 'running' ? status : 'stopped');
    if (agent.background && (status === 'completed' || status === 'failed')) {
      wakeNotice('subagent', `Background agent \`${taskId}\` ${status}: ${agent.label}`);
    }
  }

  function agentLabel(raw: Frame): string {
    const call = typeof raw.tool_use_id === 'string' ? tools.get(raw.tool_use_id) : undefined;
    return text(raw.description) || text(record(call?.input).description) || (raw.task_id as string);
  }

  function reportAgentTask(taskId: string, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    const agent = agentTasks.get(taskId);
    if (!agent?.background) return;
    agent.reported = true;
    const waiting = status === 'running' && agent.waitingSince !== undefined ? {
      since: agent.waitingSince,
      tasks: [...subTasks].filter(([, task]) => task.parent === agent.toolCallId)
        .map(([id, task]) => ({ taskId: id, label: task.label, startedAt: task.startedAt, status: task.status })),
    } : undefined;
    emit({ type: 'background_task', taskId, kind: 'agent', label: agent.label, status, startedAt: agent.startedAt, detail: 'transcript',
      ...(agent.toolCallId ? { toolCallId: agent.toolCallId } : {}), ...(waiting ? { waiting } : {}) });
  }

  /** A waiting agent that runs again: its task started anew, or a frame of its own came. */
  function resumeAgentTask(taskId: string): void {
    const agent = agentTasks.get(taskId);
    if (agent?.waitingSince === undefined) return;
    agent.waitingSince = undefined;
    for (const [id, task] of subTasks) if (task.parent === agent.toolCallId && task.status !== 'running') subTasks.delete(id);
    reportAgentTask(taskId, 'running');
  }

  /** The agent task a sub-agent's call (`agents` key) runs as. */
  const agentTaskOf = (parent: string) => [...agentTasks].find(([, agent]) => agent.toolCallId === parent)?.[0];

  /** A background command a sub-agent started, kept for its wait. */
  function subagentCommand(taskId: string, toolCallId: string, raw: Frame): void {
    for (const [parent, agent] of agents) {
      const call = agent.tools.get(toolCallId);
      if (!call) continue;
      const line = (value: unknown) => text(value).replace(/\s+/g, ' ');
      subTasks.set(taskId, { parent, label: line(call.args?.description) || line(call.args?.command) || line(raw.description) || taskId,
        startedAt: Date.now(), status: 'running' });
      if (subTasks.size > subTaskMemory) subTasks.delete(subTasks.keys().next().value!);
      const waiting = agentTaskOf(parent);
      if (waiting && agentTasks.get(waiting)?.waitingSince !== undefined) reportAgentTask(waiting, 'running');
      return;
    }
  }

  function endSubagentCommand(taskId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const task = subTasks.get(taskId);
    if (!task || task.status !== 'running') return;
    task.status = status;
    const waiting = agentTaskOf(task.parent);
    if (waiting && agentTasks.get(waiting)?.waitingSince !== undefined) reportAgentTask(waiting, 'running');
    else subTasks.delete(taskId);
  }

  function endAgentTask(taskId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const started = agentRuns.get(taskId)?.toolCallId;
    for (const [by, run] of wokenBy) if (run === started) wokenBy.delete(by);
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    if (agent.reported) reportAgentTask(taskId, status);
    agentTasks.delete(taskId);
  }

  /** For an agent task that ended with no task_notification of its own. */
  function stopAgentTask(taskId: string): void {
    const agent = agentTasks.get(taskId);
    if (!agent) return;
    const card = agent.toolCallId ? agents.get(agent.toolCallId) : undefined;
    if (card?.status === 'running') {
      card.status = 'stopped';
      emitAgent(agent.toolCallId!);
      if (card.background) agents.delete(agent.toolCallId!);
    }
    endAgentTask(taskId, 'stopped');
  }

  /**
   * Claude's level of live background tasks. A task can leave it with no task_updated or task_notification of its own (its
   * process ended), so one listed before and no more has ended: stopped, as nothing says how. Order against task_started
   * is unspecified, so a task never listed is left to its own end.
   */
  function taskLevel(raw: Frame): void {
    if (!Array.isArray(raw.tasks)) return;
    const live = new Set(raw.tasks.flatMap(item => {
      const id = record(item).task_id;
      return typeof id === 'string' && id ? [id] : [];
    }));
    for (const id of live) leveled.add(id);
    for (const id of [...leveled]) {
      if (live.has(id)) continue;
      leveled.delete(id);
      nativeTasks.delete(id);
      endSubagentCommand(id, 'stopped');
      // An agent waiting on its own work is no live task of Claude's meanwhile: it has not ended.
      if (agentTasks.get(id)?.waitingSince !== undefined) continue;
      const shell = shellTasks.get(id);
      if (shell) {
        shellTasks.delete(id);
        if (shell.background) reportShellTask(id, shell, 'stopped');
      }
      stopAgentTask(id);
    }
  }

  /**
   * The session's timers, all of them each time, from Claude's `initialize` reply (a resume brings its CronCreate jobs
   * back) and the Stop hook's input. `next_fire_at` is Claude's own, its scatter included: a job may run up to 30 minutes
   * after its cron expression says.
   */
  function cronLevel(list: unknown): void {
    if (!Array.isArray(list)) return;
    const before = new Map(crons);
    crons.clear();
    for (const item of list) {
      const { id, prompt, next_fire_at: next } = record(item);
      if (typeof id === 'string') crons.set(id, { type: 'background_task', taskId: id, kind: 'cron', label: text(prompt), nextAt: Math.round(Number(next)) });
    }
    for (const [id, job] of before) if (!crons.has(id)) emit({ ...job, status: 'completed' });
    for (const job of crons.values()) emit({ ...job, status: 'running' });
  }

  /** Worded as the Bundle's Pi extensions word theirs (store.ts). */
  function wakeNotice(kind: 'bg-task' | 'subagent', text: string): void {
    wakes.push({ role: 'custom', customType: `polyforge.${kind}-notification`, content: [{ type: 'text', text }], display: true,
      timestamp: Date.now() });
  }

  function reportShellTask(taskId: string, task: ShellTask, status: 'running' | 'completed' | 'failed' | 'stopped'): void {
    emit({ type: 'background_task', taskId, kind: task.kind, label: task.label, status, startedAt: task.startedAt, detail: 'output',
      ...(task.toolCallId ? { toolCallId: task.toolCallId } : {}) });
  }

  /** The main agent's SendMessage woke a known agent after it ended: frames that name the waking call are its own. */
  function wakeAgent(run: { toolCallId: string; card?: Subagent }, by: string | undefined, raw: Frame): void {
    if (by && by !== run.toolCallId) {
      wokenBy.set(by, run.toolCallId);
      if (wokenBy.size > agentRunMemory) wokenBy.delete(wokenBy.keys().next().value!);
    }
    const card = run.card;
    if (!card || (card.status === 'running' && agents.get(run.toolCallId) === card)) return;
    // Its tools so far stay (Claude counts them on across runs); what it said last belongs to the run that ended.
    Object.assign(card, { status: 'running', background: raw.is_backgrounded === true });
    delete card.summary;
    delete card.lastText;
    agents.set(run.toolCallId, card);
  }

  /** The run of the agent that call `id` messaged: one it woke, or the one its SendMessage names in `to`. */
  function messagedBy(id: string): string | undefined {
    const call = tools.get(id);
    const to = call?.toolName === 'SendMessage' ? record(call.input).to : undefined;
    return wokenBy.get(id) ?? (typeof to === 'string' ? agentRuns.get(to)?.toolCallId : undefined);
  }

  function subagent(parentId: string): Subagent | undefined {
    let agent = agents.get(parentId);
    const call = tools.get(parentId);
    // A SendMessage call is never a sub-agent's own: one that woke an agent this runtime never saw start has its card
    // made for it (the frame dispatch); any other is an ordinary tool call.
    if (!agent && call && call.toolName !== 'SendMessage') {
      agent = { toolName: call.toolName, background: false, status: 'running', toolCount: 0, tools: new Map() };
      agents.set(parentId, agent);
    }
    return agent;
  }

  function subagentFrame(parentId: string, raw: Frame): void {
    const user = raw.type === 'user' && raw.isReplay !== true;
    const content = record(raw.message).content;
    if ((raw.type !== 'assistant' && !user) || !Array.isArray(content)
      || (!agents.has(parentId) && (!tools.has(parentId) || tools.get(parentId)!.toolName === 'SendMessage'))) return;
    const own = raw.type === 'assistant' ? agentTaskOf(parentId) : undefined;
    if (own) resumeAgentTask(own);
    let changed = false;
    for (const item of content) {
      const block = record(item);
      if (user) {
        const tool = block.type === 'tool_result' && typeof block.tool_use_id === 'string' ? agents.get(parentId)?.tools.get(block.tool_use_id) : undefined;
        if (tool?.status !== 'running') continue;
        tool.status = block.is_error === true ? 'error' : 'success';
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && block.id && typeof block.name === 'string' && block.name) {
        const agent = subagent(parentId)!;
        if (agent.tools.has(block.id)) continue;
        agent.tools.set(block.id, { name: block.name, args: toolArgs(block.input, subagentArgsBudget), status: 'running' });
        agent.toolCount++;
        if (agent.tools.size > subagentToolMemory) agent.tools.delete(agent.tools.keys().next().value!);
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        subagent(parentId)!.lastText = block.text.trim().slice(0, subagentTextLimit);
      } else continue;
      changed = true;
    }
    if (changed) emitAgent(parentId);
  }

  function subagentTask(parentId: string, raw: Frame): void {
    if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
      const agent = subagent(parentId);
      if (!agent) return;
      agent.background = raw.is_backgrounded === true;
      if (typeof raw.task_id === 'string' && raw.task_id) agent.agentId = raw.task_id;
      const run = agentRuns.get(raw.task_id as string);
      if (run?.toolCallId === parentId) run.card = agent;
      emitAgent(parentId);
    } else if (raw.subtype === 'task_updated' && record(raw.patch).is_backgrounded === true) {
      const agent = agents.get(parentId);
      if (agent && !agent.background) {
        agent.background = true;
        emitAgent(parentId);
      }
    } else if (raw.subtype === 'task_notification' && !waitsOnOwnWork(raw)) {
      const agent = agents.get(parentId);
      if (!agent) return;
      // As the wake notice reads it (agentTask).
      const status = shellTaskStatus(raw.status ?? 'completed');
      agent.status = status && status !== 'running' ? status : 'stopped';
      if (typeof raw.summary === 'string' && raw.summary.trim()) agent.summary = raw.summary.trim().slice(0, subagentTextLimit);
      const uses = record(raw.usage).tool_uses;
      if (count(uses)) agent.toolCount = Math.max(agent.toolCount, uses);
      emitAgent(parentId);
      // Once ended, nothing else removes it: a background agent outlives its turn (settle).
      if (agent.background) agents.delete(parentId);
    }
  }

  function frame(raw: Frame, inTurn: boolean): void {
    // One of the turn's, or a background one that outlived its turn.
    const followed = (id: unknown): id is string => typeof id === 'string' && (inTurn || agents.get(id)?.background === true);
    if (raw.parent_tool_use_id) {
      // A woken agent's frames name the call that woke it, or the Agent call of an earlier runtime, not its first run's.
      const own = typeof raw.agent_id === 'string' ? agentRuns.get(raw.agent_id)?.toolCallId : undefined;
      const parent = typeof raw.parent_tool_use_id === 'string' ? own ?? messagedBy(raw.parent_tool_use_id) ?? raw.parent_tool_use_id : undefined;
      if (followed(parent)) subagentFrame(parent, raw);
      return;
    }
    if (raw.type === 'system' && raw.subtype === 'background_tasks_changed') taskLevel(raw);
    if (raw.type === 'system' && typeof raw.task_id === 'string' && raw.task_id) {
      if (raw.subtype === 'task_started') nativeTasks.add(raw.task_id);
      if (raw.subtype === 'task_notification') {
        nativeTasks.delete(raw.task_id);
        leveled.delete(raw.task_id);
      }
      // A woken agent's events name the call that woke it, and task_updated names none.
      const named = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : agentTasks.get(raw.task_id)?.toolCallId;
      let run = agentRuns.get(raw.task_id);
      if (raw.subtype === 'task_started' && raw.task_type === 'local_agent') {
        if (run) wakeAgent(run, named, raw);
        else if (named) {
          agentRuns.set(raw.task_id, run = { toolCallId: named, label: agentLabel(raw) });
          if (agentRuns.size > agentRunMemory) agentRuns.delete(agentRuns.keys().next().value!);
          // An agent this runtime never saw start: its card is the agent's, never one of SendMessage.
          if (tools.get(named)?.toolName === 'SendMessage') {
            run.card = { toolName: 'Agent', background: raw.is_backgrounded === true, status: 'running', toolCount: 0, tools: new Map(),
              agentId: raw.task_id };
            agents.set(named, run.card);
          }
        }
      }
      const parent = run?.toolCallId ?? named;
      if (followed(parent)) subagentTask(parent, raw);
      shellTask(raw);
      agentTask(raw);
    }
  }

  return {
    frame, cronLevel,
    called(id: string): void {
      ownCalls.add(id);
      if (ownCalls.size > ownCallMemory) ownCalls.delete(ownCalls.values().next().value!);
    },
    callEnded(toolCallId: string, isError: boolean): void {
      const agent = agents.get(toolCallId);
      // A foreground sub-agent ends with its call. A background one reports its own end.
      if (agent?.status === 'running' && !agent.background) {
        agent.status = isError ? 'failed' : 'completed';
        emitAgent(toolCallId);
      }
    },
    turnEnded(): void {
      // A background sub-agent still running reports on after its turn.
      for (const [id, agent] of agents) if (!agent.background || agent.status !== 'running') agents.delete(id);
    },
    takeWakes(): Frame[] {
      const notices = wakes;
      wakes = [];
      return notices;
    },
    agentName: (agentId: string) => agentRuns.get(agentId)?.label ?? agentTasks.get(agentId)?.label,
    running: () => nativeTasks.size > 0,
  };
}
