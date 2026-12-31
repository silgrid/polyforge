import { randomUUID } from 'node:crypto';
import { subagentWorktree } from '@polyforge/contract';
import type { BackgroundTask } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import type { Runtime } from './adapters/types.ts';
import { refused } from './errors.ts';
import type { Data } from './errors.ts';
import { toolImages } from './history-images.ts';
import { toolResultText } from './store.ts';
import type { Session, SessionStore, ToolProjection } from './store.ts';
import { backgroundTask, subagentProjection, toolArgs, toolDiff } from './tool-projection.ts';

export type ToolCall = {
  toolKey: string;
  toolName: string;
  ended: boolean;
  saved: ToolProjection;
  agentSaved?: boolean;
  startedAt: number;
};

const agentCallMemory = 256;

export type ToolsDeps = {
  store: SessionStore;
  session: Session;
  activeRuntime(): Runtime | undefined;
  turn(): { started: boolean; tools: Map<string, ToolCall> } | undefined;
  publish(event: Data): void;
  onBackground?(task: BackgroundTask): void;
};

export class HostTools {
  private readonly background = new Map<string, BackgroundTask>();
  private readonly agentCalls = new Map<string, ToolCall>();
  private readonly deps: ToolsDeps;

  constructor(deps: ToolsDeps) {
    this.deps = deps;
  }

  runningBackground(taskId: string): BackgroundTask | undefined { return this.background.get(taskId); }

  backgroundTasks(): BackgroundTask[] { return [...this.background.values()]; }

  get backgroundCount(): number { return this.background.size; }

  private get work(): BackgroundTask[] { return this.backgroundTasks().filter(task => task.kind !== 'cron'); }

  get working(): number { return this.work.length; }

  get workingSince(): number | undefined { return this.working ? Math.min(...this.work.map(task => task.startedAt!)) : undefined; }

  replay(listener: (event: Data) => void): void {
    for (const [toolCallId, call] of this.deps.turn()?.tools ?? []) {
      const { agent, args } = call.saved;
      const runningAgent = agent?.status === 'running';
      if (call.ended && !runningAgent) continue;
      const identity = { toolCallId, toolName: call.toolName, toolKey: call.toolKey };
      listener({ type: 'tool_execution_start', ...identity, ...(args ? { args } : {}), startedAt: call.startedAt });
      if (runningAgent) listener({ type: 'subagent_update', ...identity, agent });
    }
    for (const task of this.background.values()) listener({ type: 'background_task', ...task });
  }

  clear(): void {
    for (const task of this.background.values()) this.deps.onBackground?.({ ...task, status: 'stopped' });
    this.background.clear();
    this.agentCalls.clear();
  }

  rememberAgents(tools: Map<string, ToolCall> | undefined): void {
    for (const [id, call] of tools ?? []) {
      const agent = call.saved.agent;
      if (!agent?.agentId && !(agent?.background && agent.status === 'running')) continue;
      this.agentCalls.set(id, call);
      if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    }
  }

  toolEvent(event: Data): void {
    const turn = this.deps.turn();
    const { toolCallId, toolName } = event;
    const valid = (value: unknown): value is string =>
      typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f]/.test(value);
    if (!turn?.started || !valid(toolCallId) || !valid(toolName)) return;

    const existing = turn.tools.get(toolCallId);
    if (existing && (existing.ended || existing.toolName !== toolName || event.type === 'tool_execution_start')) return;
    const toolKey = existing?.toolKey ?? randomUUID();
    const startedAt = existing?.startedAt ?? Date.now();
    const { args, agent } = existing?.saved ?? { args: toolArgs(event.args), agent: undefined };
    const tool: ToolProjection = { type: 'tool', toolKey, toolName, ...(args ? { args } : {}), ...(agent ? { agent } : {}) };
    const ended = event.type === 'tool_execution_end';
    const published: Data = { ...event, toolKey, args, ...(event.type === 'tool_execution_start' ? { startedAt } : {}) };
    delete published.diff;
    delete published.worktree;
    delete published.images;
    let saved = existing?.saved ?? tool;
    if (ended) {
      const isError = event.result != null && typeof event.isError === 'boolean' ? event.isError : undefined;
      const diff = isError === false ? toolDiff(event.diff) : undefined;
      const worktree = subagentWorktree(event.worktree);
      const images = toolImages(event.images);
      saved = {
        ...tool,
        ended: true,
        isError,
        output: toolResultText(event.result),
        ...(diff ? { diff } : {}),
        ...(worktree ? { worktree } : {}),
        ...(images.length ? { images } : {}),
      };
      this.deps.store.appendTool(this.deps.session.id, saved);
      Object.assign(published, { isError, diff }, worktree ? { worktree } : {}, images.length ? { images } : {});
    } else if (!existing) {
      this.deps.store.appendTool(this.deps.session.id, tool);
    }
    const agentSaved = ended && agent !== undefined && agent.status !== 'running';
    turn.tools.set(toolCallId, { toolKey, toolName, ended, saved, agentSaved, startedAt });
    this.deps.publish(published);
  }

  subagentEvent(event: Data): void {
    const id = typeof event.toolCallId === 'string' ? event.toolCallId : undefined;
    const reported = subagentProjection(event.agent);
    if (!id || !reported) return;
    const turn = this.deps.turn();
    const named = (turn?.started ? turn.tools.get(id) : undefined) ?? this.agentCalls.get(id);
    const call = named?.toolName === event.toolName ? named : reported.agentId ? this.agentCallOf(id, reported.agentId) : undefined;
    if (!call) return;
    const agent = { ...reported, startedAt: reported.startedAt ?? call.startedAt };
    const known = call.saved.agent?.agentId !== undefined;
    call.saved = { ...call.saved, agent };
    if (agent.status === 'running') call.agentSaved = false;
    const shouldSave = event.record === true
      || (!call.agentSaved && (agent.status !== 'running' || (!known && agent.agentId !== undefined)));
    if (call.ended && shouldSave) {
      this.deps.store.appendTool(this.deps.session.id, call.saved);
      call.agentSaved = agent.status !== 'running';
    }
    this.deps.publish({ type: 'subagent_update', toolCallId: event.toolCallId, toolName: call.toolName, toolKey: call.toolKey, agent });
  }

  private agentCallOf(id: string, agentId: string): ToolCall | undefined {
    let call = [...this.agentCalls.values()].findLast(known => known.saved.agent?.agentId === agentId);
    if (!call) {
      const saved = this.deps.store.agentTool(this.deps.session.id, agentId);
      if (!saved) return;
      call = { toolKey: saved.toolKey, toolName: saved.toolName, ended: true, saved, agentSaved: saved.agent?.status !== 'running',
        startedAt: saved.agent?.startedAt ?? Date.now() };
    }
    this.agentCalls.set(id, call);
    if (this.agentCalls.size > agentCallMemory) this.agentCalls.delete(this.agentCalls.keys().next().value!);
    return call;
  }

  backgroundEvent(event: Data): void {
    const call = typeof event.toolCallId === 'string'
      ? this.agentCalls.get(event.toolCallId) ?? this.deps.turn()?.tools.get(event.toolCallId)
      : undefined;
    const task = backgroundTask({ ...event, toolKey: event.toolKey ?? call?.toolKey });
    if (!task) return;
    if (task.status === 'running') {
      this.background.set(task.taskId, { ...task, startedAt: task.startedAt ?? Date.now() });
      this.publishBackground(this.background.get(task.taskId)!);
      return;
    }
    const running = this.background.get(task.taskId);
    if (!running) return;
    this.background.delete(task.taskId);
    const toolKey = task.toolKey ?? running.toolKey;
    this.publishBackground({ ...task, ...(toolKey && { toolKey }), startedAt: task.startedAt ?? running.startedAt });
  }

  private publishBackground(task: BackgroundTask): void {
    this.deps.publish({ type: 'background_task', ...task });
    this.deps.onBackground?.(task);
  }

  endBackground(): void {
    const ended = this.backgroundTasks();
    this.background.clear();
    this.agentCalls.clear();
    for (const task of ended) this.publishBackground({ ...task, status: 'stopped' });
  }

  async backgroundOutput(taskId: string): Promise<{ text: string; startByte: number; endByte: number; totalBytes: number }> {
    const runtime = this.deps.activeRuntime();
    if (!runtime?.taskOutput) throw refused(409, '会话没有在运行，读不到任务输出。');
    let reply;
    try { reply = await runtime.taskOutput(taskId); }
    catch (error) { throw failure(502, `读取任务输出失败：${error instanceof Error ? error.message : String(error)}`); }
    const shown = Buffer.byteLength(reply.output);
    const total = Math.max(reply.totalBytes, shown);
    return { text: reply.output, startByte: total - shown, endByte: total, totalBytes: total };
  }

  async stopBackground(taskId: string): Promise<void> {
    const task = this.background.get(taskId);
    const runtime = this.deps.activeRuntime();
    if ((task?.kind !== 'bash' && task?.kind !== 'monitor') || !runtime?.stopTask) throw refused(409, '任务已经结束，无需停止。');
    try { await runtime.stopTask(taskId); }
    catch (error) { throw failure(502, `停止任务未确认：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** Claude takes a SendMessage to a sub-agent only from the background. */
  async detachAgent(agentId: string): Promise<void> {
    const runtime = this.deps.activeRuntime();
    const found = [...this.deps.turn()?.tools ?? []].find(
      ([, call]) => call.saved.agent?.agentId === agentId && call.saved.agent.status === 'running',
    );
    if (!found || !runtime?.backgroundAgent) throw refused(409, '这个子 agent 不在前台运行。');
    if (found[1].saved.agent!.background) return;
    let moved;
    try { moved = await runtime.backgroundAgent(found[0]); }
    catch (error) { throw failure(502, `转到后台未确认：${error instanceof Error ? error.message : String(error)}`); }
    if (!moved) throw refused(409, 'Claude 没有把它转到后台，没有转话。');
  }
}
