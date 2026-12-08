import { hostBackgroundLost } from './background-store.ts';
import { connectionLink } from './connection-status.ts';
import type { ConnectionLink } from './connection-status.ts';
import { AnswerLost, CommandOutcomeUnknown, effectiveClaude, errorText, harnessLabel, harnessUsable, HostUnavailable, runtimeCapability, TurnRefused, WriteRefused } from './contract.ts';
import type { Answer, Config, Dialog, Event, EventPacket, Harness, HarnessInstallation, HarnessInstallations, ImageAttachment, JobAnswerResult, JobDetail, Session, TerminalCommand } from './contract.ts';
import { jobDispatchChange, jobQuestion, validOwnerText, validProfile, validStep, validWorkItem } from './jobs-wire.ts';
import { noteDecision, validNote } from './notes-wire.ts';
import { noteWorkstation } from './page-debug.ts';
import type { WorkstationDebug } from './page-debug.ts';
import { PageStream, terminalEvent } from './page-stream.ts';
import type { ChannelListener } from './page-stream.ts';
import { PiWeb, refusedAtLogin, TimedOut, validId } from './pi-web.ts';
import { agentEvent, epochMs, randomUuid, record, validRequestId } from './wire.ts';
import { validFolderName, validProjectName, validWorkspacePath } from './workspace-wire.ts';

const jobConnectionChanged = (): JobAnswerResult => ({ kind: 'refused', message: '主机连接已切换，请刷新工单。' });

const maxWatches = 4;
/** The longest steer for a Pi sub-agent, in UTF-8 bytes (the host's limit, pi-steer.ts). */
const steerMaxBytes = 8 * 1024;

/** `epoch` and `seq`: the session's journal and the last event of it this watch received (README「Event stream」). */
/** `readyAt`: when it became ready (the 调试 panel's cross-check with the host, page-debug.ts). */
type Watch = {
  token: string; id: string; stream: PageStream; ready: boolean; readyAt?: number; dialogs: Map<string, Dialog>; epoch?: string; seq?: number;
};
/** Where a watch that ended stood, for the same token watching again with `resume` (its open input requests included). */
type Cursor = { id: string; epoch: string; seq: number; dialogs: Map<string, Dialog> };
const maxCursors = 8;
// A stream lost under its channels is opened again after these delays (the last repeats) until one opens.
const reopenDelays = [1_000, 2_000, 4_000, 8_000, 10_000];
const epochPattern = /^[a-f0-9-]{36}$/;
type Active = {
  key: string;
  api: PiWeb;
  /** The host's last harness snapshot (on connecting, then each harness request's); Claude Code runs only by it. */
  harnesses?: readonly HarnessInstallation[];
  sessions: Map<string, Session>;
  watches: Map<string, Watch>;
  /** The page's event stream, opened by the first watch or terminal (page-stream.ts). */
  stream?: PageStream;
  terminals: Map<string, PageStream>;
  sending: Set<string>;
  cursors: Map<string, Cursor>;
  /** The connection bar's `stream` link: down from a stream lost under its channels until a stream opens again. */
  link: ConnectionLink;
  streamDown: boolean;
  reopenAttempt: number;
  reopenTimer?: ReturnType<typeof setTimeout>;
  /** When reopenTimer fires (the 调试 panel's countdown). */
  reopenDueAt?: number;
};

function required(value: unknown, max: number, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new Error(`${label}为空或超过长度限制。`);
  }
  return value;
}

function promptImages(value: unknown): ImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw new Error('图片附件无效。');
  return value.map(item => {
    const { type, mimeType, data } = record(item);
    if (type !== 'image' || typeof data !== 'string' ||
        (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/gif' && mimeType !== 'image/webp')) {
      throw new Error('图片附件无效。');
    }
    return { type, mimeType, data };
  });
}

function terminalCommand(input: Record<string, unknown>): TerminalCommand {
  const { type, data, cols, rows } = input;
  if (type === 'input' && typeof data === 'string' && data && data.length <= 16 * 1024) return { type, data };
  if (type === 'resize' && Number.isInteger(cols) && Number.isInteger(rows)) return { type, cols: cols as number, rows: rows as number };
  throw new Error('终端命令无效。');
}

function dialogAnswer(dialog: Dialog, value: unknown): Answer {
  const answer = record(value);
  if (answer.cancelled === true) return { cancelled: true };
  if (dialog.method === 'confirm' && typeof answer.confirmed === 'boolean') return { confirmed: answer.confirmed };
  if (dialog.method === 'select' && typeof answer.value === 'string' && dialog.options.includes(answer.value)) return { value: answer.value };
  if ((dialog.method === 'input' || dialog.method === 'editor') && typeof answer.value === 'string' && answer.value.length <= 100_000) {
    return { value: answer.value };
  }
  throw new Error('答复与主机的原生请求不匹配。');
}

export class Workstation {
  private active?: Active;
  private pending?: PiWeb;
  // A lost HTTP response is not permission to submit the same dialog again.
  private readonly attemptedAnswers = new Set<string>();
  private readonly forking = new Set<string>();
  // Keep this across reconnects while a request to the same origin/Cell/WI is in flight.
  private readonly answeringJobs = new Set<string>();

  private answerKey(state: Active, watch: Watch, id: string) {
    return JSON.stringify([state.api.origin, watch.id, id]);
  }

  private isCurrent(state: Active, watch: Watch) {
    return this.active === state && state.watches.get(watch.id) === watch;
  }

  private watched(state: Active, id: string, token: unknown, expected?: Watch) {
    const watch = state.watches.get(id);
    if (!watch?.ready || watch.token !== token || (expected && watch !== expected) || !this.isCurrent(state, watch)) {
      throw new Error('当前会话的事件流已断开或切换，请先刷新历史与状态。');
    }
    return watch;
  }

  private readonly makeApi: (address: string) => PiWeb;
  private readonly emit: (packet: EventPacket) => void;

  constructor(makeApi: (address: string) => PiWeb, emit: (packet: EventPacket) => void) {
    this.makeApi = makeApi;
    this.emit = emit;
    noteWorkstation(this);
  }

  /** What the 调试 panel reads (page-debug.ts): the stream's state and the watches, their ids only to match the host's rows. */
  debug(): WorkstationDebug | undefined {
    const state = this.active;
    if (!state) return undefined;
    return {
      streamDown: state.streamDown, reopenAttempt: state.reopenAttempt, reopenDueAt: state.reopenDueAt ?? null, hasStream: Boolean(state.stream),
      watches: [...state.watches.values()].map(watch => ({ id: watch.id, ready: watch.ready, readyAt: watch.readyAt ?? null })),
      terminals: state.terminals.size,
    };
  }

  close() {
    const { active, pending } = this;
    this.active = this.pending = undefined;
    if (active) {
      active.watches.clear();
      active.terminals.clear();
      clearTimeout(active.reopenTimer);
      active.link.dispose();
      active.stream?.end();
      active.api.close();
    }
    pending?.close();
  }

  async harnessInstallations(key: string, signal: AbortSignal, harness?: Harness, action?: 'update') {
    return this.harnessRead(key, signal, api => api.harnessInstallations(signal, harness, action));
  }

  async setHarnessRegistry(key: string, signal: AbortSignal, registry: string) {
    return this.harnessRead(key, signal, api => api.setHarnessRegistry(signal, registry));
  }

  /** The delete's plan on connection `key`: a read that `signal` aborts (its dialog closed). */
  async workspaceDeletePlan(key: string, signal: AbortSignal, path: string) {
    const state = this.active;
    if (!state || state.key !== key) throw new Error('主机连接已切换。');
    if (!validWorkspacePath(path)) throw new Error('工作空间路径无效。');
    return state.api.workspaceDeletePlan(path, signal);
  }

  /** A harness request on the connection `key`; its snapshot becomes the connection's. */
  private async harnessRead(key: string, signal: AbortSignal, send: (api: PiWeb) => Promise<HarnessInstallations>) {
    const state = this.active;
    if (!state || state.key !== key) throw new Error('主机连接已切换。');
    signal.throwIfAborted();
    const result = await send(state.api);
    signal.throwIfAborted();
    if (this.active !== state) throw new Error('主机连接已切换。');
    if (result.kind === 'expired') this.close();
    else state.harnesses = result.harnesses;
    return result;
  }

  /** `signal` stops the workspace reads that take one (the index, its folders, a Cell's projects). */
  async call(action: unknown, input: unknown, signal?: AbortSignal) {
    try {
      return { ok: true as const, value: await this.perform(action, record(input), signal) };
    } catch (error) {
      return { ok: false as const, error: errorText(error), ...(error instanceof CommandOutcomeUnknown ? { outcome: 'unknown' as const } : {}),
        ...(error instanceof AnswerLost ? { answerLost: true as const } : {}),
        ...(error instanceof WriteRefused ? { outcome: 'refused' as const } : {}), ...(error instanceof TurnRefused ? { afterTurn: true as const } : {}),
        // A read whose own time ran out got no answer either: the page tells both apart from the host's refusals.
        ...(error instanceof HostUnavailable || error instanceof TimedOut ? { unavailable: true as const } : {}) };
    }
  }

  private async perform(action: unknown, input: Record<string, unknown>, signal?: AbortSignal) {
    if (action === 'disconnect') return this.close();
    if (action === 'connect') return this.connect(input);
    const state = this.active;
    if (!state || input.key !== state.key) {
      if (action === 'jobAnswer') return jobConnectionChanged();
      throw new Error('主机连接已切换。');
    }
    if (action === 'jobAnswer') return this.answerJob(state, input);
    if (action === 'notes' || action === 'pendingNotes') {
      const result = action === 'notes' ? await state.api.notes() : await state.api.pendingNotes();
      if (this.active !== state) throw new Error('主机连接已切换。');
      return result;
    }
    if (action === 'noteResolve') {
      const { profile, note } = input;
      if (!validProfile(profile) || !validNote(note)) throw new Error('AIHub 或待确认条目标识无效。');
      const result = await state.api.noteResolve(profile, note, noteDecision(input.change));
      if (this.active !== state) throw new Error('主机连接已切换。');
      return result;
    }
    if (action === 'jobs' || action === 'runningJobs' || action === 'tasks') {
      const result = action === 'jobs' ? await state.api.jobs() : action === 'tasks' ? await state.api.tasks() : await state.api.runningJobs();
      if (this.active !== state) throw new Error('主机连接已切换。');
      return result;
    }
    if (action === 'jobDispatch' || action === 'jobOverride') {
      const { wi, profile, step } = input;
      if (!validWorkItem(wi) || !validProfile(profile) || (action === 'jobOverride' && !validStep(step))) throw new Error('工单、AIHub 或步骤标识无效。');
      const result = action === 'jobDispatch' ? await state.api.jobDispatch(wi, profile)
        : await state.api.jobOverride(wi, profile, step as string, jobDispatchChange(input.change));
      if (this.active !== state) throw new Error('主机连接已切换。');
      return result;
    }
    if (action === 'jobDetail') {
      if (!validWorkItem(input.wi) || !validProfile(input.profile)) return null;
      const detail = await state.api.jobDetail(input.wi, input.profile).catch(() => null);
      return this.active === state ? detail : null;
    }
    if (action === 'list') {
      const list = await state.api.list();
      for (const session of list.sessions) state.sessions.set(session.id, session);
      return list;
    }
    const workspace = this.workspaceAction(state.api, action, input, signal);
    if (workspace) {
      const result = await workspace;
      if (this.active !== state) throw new Error('主机连接已切换。');
      return result;
    }
    if (action === 'unwatch') {
      for (const watch of state.watches.values()) {
        if (watch.token !== input.watch) continue;
        state.watches.delete(watch.id);
        watch.stream.close(watch.token);
        this.keepCursor(state, watch);
        break;
      }
      return;
    }
    if (action === 'terminalInput' || action === 'closeTerminal') {
      const { terminal } = input;
      const stream = validId(terminal) ? state.terminals.get(terminal) : undefined;
      if (action === 'closeTerminal') {
        if (input.host !== undefined && !validId(input.host)) throw new Error('终端标识无效。');
        const host = input.host as string | undefined;
        if (stream) {
          state.terminals.delete(terminal as string);
          stream.close(terminal as string, host);
        } else if (host && validId(terminal)) {
          // Its stream dropped: a stream of this page names it, so the host stops it at once instead of after the grace.
          this.stream(state).close(terminal, host);
        }
        return;
      }
      if (!stream) throw new Error('终端已关闭。');
      return stream.command(terminal as string, terminalCommand(input));
    }
    if (action === 'openTerminal') {
      // Without `id` the terminal starts in the workspace root; with one, in that session's directory, or its folder `path`.
      const session = input.id === undefined ? undefined : validId(input.id) ? state.sessions.get(input.id) : undefined;
      if (input.id !== undefined && !session) throw new Error('会话不在当前主机的列表中。');
      if (input.path !== undefined && (typeof input.path !== 'string' || !session)) throw new Error('终端的目录无效。');
      return this.openTerminal(state, session, input);
    }
    const claude = effectiveClaude('unknown', state.harnesses);
    if (action === 'create') {
      if (input.harness !== 'pi' && input.harness !== 'claude') throw new Error('未知 Harness。');
      const installation = state.harnesses?.find(row => row.id === input.harness);
      if (installation && !harnessUsable(installation)) {
        throw new Error(`${harnessLabel(installation.id)} 尚未就绪，请查看模型设置中的安装状态。`);
      }
      const unsupported = runtimeCapability(input.harness, claude);
      if (unsupported) throw new Error(unsupported);
      const cwd = required(input.cwd, 4096, '工作目录').trim();
      if (!cwd.startsWith('/') && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd)) throw new Error('请输入主机上的绝对路径。');
      const session = await state.api.create(input.harness, cwd);
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'authorSession') {
      // The host leaves a draft's workflow-author session out of its list: its own answer makes it one of this connection's.
      if (typeof input.draftId !== 'string' || !/^[0-9a-f]{16}$/.test(input.draftId)) throw new Error('草稿标识无效。');
      const session = await state.api.authorSession(input.draftId);
      if (this.active !== state) throw new Error('主机连接已切换。');
      state.sessions.set(session.id, session);
      return session;
    }
    const id = input.id;
    const session = validId(id) ? state.sessions.get(id) : undefined;
    if (!session) throw new Error('会话不在当前主机的列表中。');
    if (action === 'history') {
      if (input.before !== undefined && !validId(input.before)) throw new Error('历史分页标识无效。');
      const { tail } = input;
      if (tail !== undefined && !(typeof tail === 'number' && Number.isInteger(tail) && tail >= 1 && tail <= 200)) throw new Error('历史分页大小无效。');
      return state.api.history(session.id, input.before, tail);
    }
    if (action === 'sessionWorktrees') return session.harness === 'pi' ? state.api.sessionWorktrees(session.id) : [];
    if (action === 'deleteSession' || action === 'deleteSessionWithHistory') {
      await (action === 'deleteSession' ? state.api.deleteSession(session.id)
        : state.api.deleteSessionWithHistory(session.id, session.harness === 'pi' && input.removeWorktrees === true));
      state.sessions.delete(session.id);
      return;
    }
    if (action === 'renameSession') {
      if (typeof input.name !== 'string' || input.name.length > 1_000) throw new Error('会话名称无效。');
      const name = await state.api.updateSession(session.id, { name: input.name });
      if (this.active === state) state.sessions.set(session.id, { ...session, title: name });
      return name;
    }
    if (action === 'archiveSession') {
      if (typeof input.archived !== 'boolean') throw new Error('归档状态无效。');
      await state.api.updateSession(session.id, { archived: input.archived });
      if (this.active === state) state.sessions.set(session.id, { ...session, archived: input.archived });
      return;
    }
    if (action === 'markSessionSeen') {
      const { at } = input;
      if (!epochMs(at)) throw new Error('已读位置无效。');
      await state.api.updateSession(session.id, { seenAt: at });
      return;
    }
    const unsupported = runtimeCapability(session.harness, claude);
    if (unsupported) throw new Error(unsupported);
    if (action === 'fork') {
      if (session.archived || session.harness === 'unknown') throw new Error('只读会话无法创建分支。');
      const { entryId } = input;
      if (!validId(entryId)) throw new Error('消息标识无效。');
      const forkKey = JSON.stringify([state.api.origin, session.id]);
      if (this.forking.has(forkKey)) throw new Error('该会话已有分支正在提交。');
      this.forking.add(forkKey);
      try {
        const lease = await state.api.status(session.id);
        if (this.active !== state) throw new Error('主机连接已切换。');
        if (lease.running || lease.awaiting) throw new Error('会话当前不空闲，请等到会话空闲后再创建分支。');
        const forked = await state.api.fork(session.id, entryId, session.harness);
        if (this.active === state) state.sessions.set(forked.id, forked);
        return forked;
      } finally { this.forking.delete(forkKey); }
    }
    switch (action) {
      case 'status': return state.api.status(session.id);
      case 'harnessOptions':
      case 'configureHarness': {
        if (session.archived) throw new Error('归档会话无法调整模型与 Effort。');
        const result = action === 'harnessOptions' ? await state.api.harnessOptions(session.id, input.catalog === true)
          : await state.api.configureHarness(session.id, input.change);
        if (this.active !== state) throw new Error('主机连接已切换。');
        return result;
      }
      case 'sessionCommands': {
        if (session.archived) throw new Error('归档会话没有可用的命令。');
        const result = await state.api.sessionCommands(session.id);
        if (this.active !== state) throw new Error('主机连接已切换。');
        return result;
      }
      case 'watch': {
        const token = input.watch;
        if (!validId(token)) throw new Error('事件流标识无效。');
        const previous = state.watches.get(session.id);
        if (previous?.token === token) return;
        // Events and unwatch are routed by token alone.
        for (const watch of state.watches.values()) {
          if (watch.token === token) throw new Error('事件流标识已被另一会话使用。');
        }
        if (state.terminals.has(token)) throw new Error('事件流标识已被终端使用。');
        if (!previous && state.watches.size >= maxWatches) throw new Error(`同时订阅的会话已达上限（${maxWatches} 个）。`);
        // The replaced watch is closed first: the new one waits for that close (page-stream.ts).
        previous?.stream.close(previous.token);
        // The same token watching again after its watch was lost catches up from where it stood.
        const cursor = input.resume === true ? state.cursors.get(token) : undefined;
        state.cursors.delete(token);
        const from = cursor?.id === session.id ? cursor : undefined;
        const stream = this.stream(state);
        const watch: Watch = { token, id: session.id, stream, ready: false, dialogs: from?.dialogs ?? new Map(),
          ...(from && { epoch: from.epoch, seq: from.seq }) };
        state.watches.set(session.id, watch);
        void stream.open('watch', token, { session: session.id, ...(from && { epoch: from.epoch, since: from.seq }) }, this.watchListener(state, watch))
          .catch(error => this.lose(state, watch, errorText(error)));
        return;
      }
      case 'send': {
        const watch = this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法发送。');
        const { requestId, retry } = input;
        if ((requestId !== undefined && !validId(requestId)) || (retry !== undefined && (retry !== true || requestId === undefined))) {
          throw new Error('发送的请求标识无效。');
        }
        const images = promptImages(input.images);
        const text = input.text;
        if (typeof text !== 'string' || text.length > 100_000 || text.includes('\0') || (!text.trim() && !images.length)) {
          throw new Error('请输入消息或添加图片。');
        }
        const { delivery, editOf } = input;
        if (delivery !== undefined && delivery !== 'steer' && !(delivery === 'followUp' && session.harness === 'pi')) {
          throw new Error('当前 Harness 不支持这种投递方式。');
        }
        if (editOf !== undefined && (delivery !== undefined || !validId(editOf))) throw new Error('要编辑的消息标识无效。');
        if (state.sending.has(session.id)) throw new Error('消息正在提交。');
        state.sending.add(session.id);
        try {
          // A resend of an unknown outcome is not checked: if the first one ran, the session moved on, and the host
          // answers the request ID as it did then.
          if (retry !== true) {
            // A lease read that got no answer in time is the network's, as one that got none at all: nothing was sent.
            const lease = await state.api.status(session.id).catch((error: unknown) => {
              throw error instanceof TimedOut ? new HostUnavailable(error.message, { cause: error }) : error;
            });
            this.watched(state, session.id, input.watch, watch);
            if (lease.awaiting || (delivery === undefined ? lease.running : !lease.running)) throw new Error('会话状态已变化，请先核对当前运行状态。');
          }
          await state.api.command(session.id, {
            type: 'prompt', message: text, ...(images.length ? { images } : {}), ...(delivery ? { streamingBehavior: delivery } : {}),
            ...(editOf !== undefined ? { editOf } : {}),
          }, requestId as string | undefined);
        } finally { state.sending.delete(session.id); }
        return;
      }
      case 'backgroundOutput':
      case 'stopBackground':
      case 'detachAgent':
      case 'steerBackground':
      case 'backgroundTranscript':
      case 'subagentWorktree':
      case 'removeSubagentWorktree': {
        // The Pi extensions' ids: one plain path segment (pi-extensions/PROTOCOL.md §3).
        const { taskId, before } = input;
        if (typeof taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) throw new Error('任务标识无效。');
        if (action === 'stopBackground') return state.api.stopBackground(session.id, taskId);
        if (action === 'detachAgent') return state.api.detachAgent(session.id, taskId);
        if (action === 'steerBackground') {
          const message = typeof input.message === 'string' ? input.message.trim() : '';
          if (!message || new TextEncoder().encode(message).length > steerMaxBytes) throw new Error(`插话内容需为 1–${steerMaxBytes} 字节的文字。`);
          return state.api.steerBackground(session.id, taskId, message);
        }
        if (action === 'backgroundTranscript') return state.api.backgroundTranscript(session.id, taskId);
        if (action === 'subagentWorktree') return state.api.subagentWorktree(session.id, taskId);
        if (action === 'removeSubagentWorktree') return state.api.removeSubagentWorktree(session.id, taskId);
        if (before !== undefined && !(Number.isSafeInteger(before) && (before as number) > 0)) throw new Error('日志位置无效。');
        return state.api.backgroundOutput(session.id, taskId, before as number | undefined);
      }
      case 'resume': {
        this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法恢复。');
        await state.api.command(session.id, { type: 'resume' });
        return;
      }
      case 'stop': {
        if (!(await state.api.status(session.id)).running) return 'idle';
        if (this.active !== state) throw new Error('主机连接已切换。');
        await state.api.command(session.id, { type: 'abort' });
        return 'requested';
      }
      case 'answer': {
        if (!validRequestId(input.requestId)) throw new Error('请求标识无效。');
        const watch = this.watched(state, session.id, input.watch);
        const requestId = input.requestId;
        const attempt = this.answerKey(state, watch, requestId);
        const pending = () => {
          this.watched(state, session.id, input.watch, watch);
          const dialog = watch.dialogs.get(requestId);
          if (!dialog || (dialog.expiresAt !== undefined && dialog.expiresAt <= Date.now())) throw new Error('请求已关闭或过期。');
          if (this.attemptedAnswers.has(attempt)) throw new Error('此请求已提交过答复，请查看会话状态。');
          return dialog;
        };
        const dialog = pending();
        const answer = dialogAnswer(dialog, input.answer);
        const lease = await state.api.status(session.id);
        if (!lease.awaiting || pending() !== dialog) throw new Error('主机已不再等待此请求。');
        this.attemptedAnswers.add(attempt);
        try {
          await state.api.command(session.id, { type: 'extension_ui_response', id: requestId, ...answer });
        } catch (error) {
          // Refused at the host's login check (pi-web.ts command): it recorded nothing, so the answer may go again.
          if (error instanceof WriteRefused) this.attemptedAnswers.delete(attempt);
          throw error;
        }
        return;
      }
      default: throw new Error('未知主机操作。');
    }
  }

  /** A workspace action's request; undefined for any other action. */
  private workspaceAction(api: PiWeb, action: unknown, input: Record<string, unknown>, signal?: AbortSignal) {
    const path = () => {
      if (!validWorkspacePath(input.path)) throw new Error('工作空间路径无效。');
      return input.path;
    };
    const profile = () => {
      if (!validProfile(input.profile)) throw new Error('AIHub 标识无效。');
      return input.profile;
    };
    switch (action) {
      case 'workspaces': return api.workspaces(signal);
      case 'workspaceFolders': return api.workspaceFolders(signal);
      case 'addWorkspace': {
        const { name, create, bindings } = input;
        if (!validFolderName(name)) throw new Error('名称须为 1–64 个字符，不含斜杠、反斜杠、引号或控制字符，也不能以 . 开头。');
        if (typeof create !== 'boolean') throw new Error('添加方式无效。');
        const profiles = new Set<string>();
        if (!Array.isArray(bindings) || bindings.length > 16 || !bindings.every(item => {
          const { profile, projects } = record(item);
          const ok = validProfile(profile) && !profiles.has(profile) && Array.isArray(projects) && projects.length > 0 && projects.length <= 64 &&
            projects.every(validProjectName) && new Set(projects).size === projects.length;
          if (ok) profiles.add(profile);
          return ok;
        })) throw new Error('关联的 AIHub · 项目无效或重复。');
        const valid = bindings.map(item => { const { profile, projects } = record(item); return { profile, projects } as { profile: string; projects: string[] }; });
        return api.addWorkspace({ name, create, bindings: valid });
      }
      case 'renameWorkspace': {
        const name = typeof input.name === 'string' ? input.name.trim() : '';
        if (!name || name.length > 64 || /\p{Cc}/u.test(name)) throw new Error('名称须为 1–64 个字符，且不含控制字符。');
        return api.renameWorkspace(path(), name);
      }
      case 'setWorkspaceDisabled': {
        if (typeof input.disabled !== 'boolean') throw new Error('停用状态无效。');
        return api.setWorkspaceDisabled(path(), input.disabled);
      }
      case 'deleteWorkspace': {
        const { confirmName, expect } = input;
        const hashes = record(expect);
        if (typeof confirmName !== 'string' || confirmName.length > 64) throw new Error('请输入工作空间名称。');
        if (!Object.entries(hashes).every(([cell, hash]) => validProfile(cell) && typeof hash === 'string' && hash.length <= 128)) {
          throw new Error('AIHub 配置版本无效。');
        }
        return api.deleteWorkspace(path(), confirmName, hashes as Record<string, string>);
      }
      case 'initWorkspace': return api.initWorkspace(path(), input.profile === null ? null : profile());
      case 'workspaceProjects': return api.workspaceProjects(profile(), signal);
      case 'bindWorkspace': {
        const { projects, expectHash, release } = input;
        if (!Array.isArray(projects) || projects.length > 64 || !projects.every(validProjectName) || new Set(projects).size !== projects.length) {
          throw new Error('项目名无效或重复。');
        }
        if (expectHash !== null && (typeof expectHash !== 'string' || expectHash.length > 128)) throw new Error('AIHub 配置版本无效。');
        if (release !== undefined && (!Array.isArray(release) || !release.length || release.length > 64 || !release.every(validWorkspacePath))) {
          throw new Error('要解绑的工作空间无效。');
        }
        return api.bindWorkspace({ path: path(), profile: profile(), projects, expectHash, ...(release ? { release } : {}) });
      }
      default: return undefined;
    }
  }

  private async answerJob(state: Active, input: Record<string, unknown>): Promise<JobAnswerResult> {
    const { wi, profile, text } = input;
    const expected = jobQuestion(input.expected);
    if (!validWorkItem(wi) || !validProfile(profile) || !expected || !validOwnerText(text)) {
      return { kind: 'refused', message: '工单、AIHub、问句标识或答复内容无效。' };
    }
    const key = `${state.api.origin}/${profile}/${wi}`;
    if (this.answeringJobs.has(key) || this.answeringJobs.size >= 16) {
      return { kind: 'refused', message: '已有工单答复正在处理，请等待并刷新工单。' };
    }
    this.answeringJobs.add(key);
    const changed: JobAnswerResult = { kind: 'changed', message: '工单状态、步骤或待答问题已变化，请刷新核对。' };
    try {
      const { jobs, reason } = await state.api.jobs();
      if (this.active !== state) return jobConnectionChanged();
      const row = jobs?.find(job => job.wi === wi && job.profile === profile);
      if (!row) return reason ? { kind: 'refused', message: reason } : changed;
      if (row.status !== 'needs_input' && row.status !== 'running') return changed;

      let detail: JobDetail | null;
      try { detail = await state.api.jobDetail(wi, profile); } catch { detail = null; }
      if (this.active !== state) return jobConnectionChanged();
      if (!detail || detail.slug !== row.slug) {
        return { kind: 'refused', message: '无法核对当前 AIHub 的工单详情，请刷新后再检查。' };
      }
      const { question, currentStep } = detail;
      if (detail.status !== 'running' || !question || !currentStep ||
          !detail.steps.some(step => step.name === currentStep) ||
          (question.step !== undefined && question.step !== currentStep) ||
          (row.currentStep !== undefined && row.currentStep !== currentStep) ||
          question.id !== expected.id || question.question !== expected.question ||
          question.step !== expected.step || question.askedAt !== expected.askedAt) return changed;

      // The read is a preflight only. The endpoint sends an owner message to
      // the current step and provides no compare-and-answer operation.
      return await state.api.jobAnswer(wi, profile, text);
    } catch (error) {
      // A login that could not be renewed (pi-web.ts request) where the host refused at its login check: it recorded
      // nothing, so the answer is refused with the reason, its text kept to send again.
      if (refusedAtLogin(error)) return { kind: 'refused', message: error.message };
      throw error;
    } finally {
      this.answeringJobs.delete(key);
    }
  }

  private async connect(input: Record<string, unknown>) {
    if (input.auth !== 'none' && input.auth !== 'cookie') throw new Error('未知认证方式。');
    const address = required(input.address, 2048, '主机地址');
    const password = input.auth === 'none' ? '' : required(input.password, 4096, '密码');
    const config: Config = { address, auth: input.auth, password };
    const api = this.makeApi(config.address);
    this.close();
    this.pending = api;
    try {
      await api.authenticate(config);
      const list = await api.list();
      // Whether Claude Code can run comes from the harness snapshot; without one it stays unknown (read-only Claude sessions).
      const snapshot = await api.harnessInstallations(AbortSignal.timeout(15_000)).catch(() => undefined);
      const harnesses = snapshot?.kind === 'snapshot' ? snapshot.harnesses : undefined;
      if (this.pending !== api) throw new Error('主机连接已切换。');
      const key = randomUuid();
      const state: Active = {
        key, api, harnesses, sessions: new Map(list.sessions.map(session => [session.id, session])),
        watches: new Map(), terminals: new Map(), sending: new Set(), cursors: new Map(),
        link: connectionLink('stream', () => this.reopen(state)), streamDown: false, reopenAttempt: 0,
      };
      this.active = state;
      return { key, address: api.origin, list, claude: effectiveClaude('unknown', harnesses) };
    } finally {
      if (this.pending === api) this.pending = undefined;
      if (this.active?.api !== api) api.close();
    }
  }

  /**
   * The page's event stream, opened on first use and again after it ended. One lost under its channels takes the
   * `stream` link down, and the page opens one again (at once on the link's retry, else after reopenDelays) until one
   * opens, so the connection bar also clears when no view is left to watch again.
   */
  private stream(state: Active): PageStream {
    if (!state.stream) {
      const stream: PageStream = new PageStream(state.api, {
        opened: () => {
          if (this.active !== state) return;
          clearTimeout(state.reopenTimer);
          state.streamDown = false;
          state.reopenAttempt = 0;
          state.link.up();
        },
        ended: lost => {
          hostBackgroundLost();
          if (state.stream === stream) state.stream = undefined;
          if (this.active !== state) return;
          if (lost) {
            state.streamDown = true;
            state.link.down(lost);
          }
          if (!state.streamDown || state.stream) return;
          clearTimeout(state.reopenTimer);
          const delay = reopenDelays[Math.min(state.reopenAttempt++, reopenDelays.length - 1)];
          state.reopenDueAt = Date.now() + delay;
          state.reopenTimer = setTimeout(() => this.reopen(state), delay);
        },
      });
      state.stream = stream;
    }
    return state.stream;
  }

  /** The `stream` link's retry: a stream again now, while it is down. */
  private reopen(state: Active) {
    clearTimeout(state.reopenTimer);
    if (this.active === state && state.streamDown) this.stream(state);
  }

  /** Where a watch stood when it ended, for its token watching again with `resume`; nothing before its journal is known. */
  private keepCursor(state: Active, watch: Watch) {
    if (watch.epoch === undefined || watch.seq === undefined) return;
    state.cursors.delete(watch.token);
    state.cursors.set(watch.token, { id: watch.id, epoch: watch.epoch, seq: watch.seq, dialogs: watch.dialogs });
    for (const token of state.cursors.keys()) {
      if (state.cursors.size <= maxCursors) break;
      state.cursors.delete(token);
    }
  }

  /** The watch ended without the page asking: its view gets `lost` and may watch again. */
  private lose(state: Active, watch: Watch, text: string) {
    if (!this.isCurrent(state, watch)) return;
    watch.ready = false;
    state.watches.delete(watch.id);
    this.keepCursor(state, watch);
    this.emit({ watch: watch.token, event: { type: 'lost', text } });
  }

  /** An open input request to its view, marked when an answer to it was sent already (its outcome unknown). */
  private publishDialog(state: Active, watch: Watch, dialog: Dialog, publish: (event: Event) => void) {
    const attempted = this.attemptedAnswers.has(this.answerKey(state, watch, dialog.id));
    publish({ type: 'dialog', dialog, ...(attempted && { attempted: true as const }) });
  }

  private watchListener(state: Active, watch: Watch): ChannelListener {
    const publish = (event: Event) => { if (this.isCurrent(state, watch)) this.emit({ watch: watch.token, event }); };
    return {
      lost: text => this.lose(state, watch, text),
      event: (value, seq) => {
        if (!this.isCurrent(state, watch)) return;
        const projected = agentEvent(value, watch.id);
        if (seq !== undefined) watch.seq = seq;
        if (projected?.type === 'connected') {
          // A watch that caught up keeps its open input requests; a new one gets them again from the host.
          if (!projected.resumed) watch.dialogs.clear();
          watch.ready = true;
          watch.readyAt = Date.now();
          const { epoch, seq: head } = record(value);
          if (typeof epoch === 'string' && epochPattern.test(epoch) && (projected.resumed || (Number.isSafeInteger(head) && (head as number) >= 0))) {
            watch.epoch = epoch;
            if (!projected.resumed) watch.seq = head as number;
          } else watch.epoch = watch.seq = undefined;
          // The host keeps this session's journal: if this watch is lost, the view may catch up instead of starting over.
          publish(watch.epoch === undefined ? projected : { ...projected, resumable: true });
          // The view cleared its open input requests when the watch was lost; the ones it caught up with come again.
          if (projected.resumed) for (const dialog of watch.dialogs.values()) this.publishDialog(state, watch, dialog, publish);
          return;
        }
        if (!watch.ready || !projected) return;
        if (projected.type === 'dialog') {
          watch.dialogs.set(projected.dialog.id, projected.dialog);
          this.publishDialog(state, watch, projected.dialog, publish);
          return;
        }
        if (projected.type === 'dialog-closed') {
          watch.dialogs.delete(projected.id);
          this.attemptedAnswers.delete(this.answerKey(state, watch, projected.id));
        } else if (projected.type === 'settled') watch.dialogs.clear();
        publish(projected);
      },
    };
  }

  /**
   * A terminal is a channel too: the call ends once the host started it, or attached it (`attach`: its host id and the
   * bytes the page has); `ready`, output and exit follow as packets. `'gone'`: the host no longer runs the terminal.
   */
  private async openTerminal(state: Active, session: Session | undefined, input: Record<string, unknown>): Promise<void | 'gone'> {
    const { terminal, cols, rows } = input;
    if (!validId(terminal) || state.terminals.has(terminal) || [...state.watches.values()].some(watch => watch.token === terminal)) {
      throw new Error('终端标识无效或已被使用。');
    }
    if (!Number.isInteger(cols) || !Number.isInteger(rows)) throw new Error('终端尺寸无效。');
    const attach = input.attach === undefined ? undefined : record(input.attach);
    if (attach && (!validId(attach.terminal) || !Number.isSafeInteger(attach.since) || (attach.since as number) < 0)) {
      throw new Error('终端标识无效。');
    }
    const stream = this.stream(state);
    const current = () => this.active === state && state.terminals.get(terminal) === stream;
    const publish = (event: Event) => { if (current()) this.emit({ watch: terminal, event }); };
    state.terminals.set(terminal, stream);
    const request = attach ? { type: 'attach', terminal: attach.terminal, since: attach.since }
      : { type: 'open', ...(session && { session: session.id, ...(typeof input.path === 'string' && { path: input.path }) }), cols, rows };
    try {
      await stream.open('shell', terminal, request, {
        event: value => publish(terminalEvent(value)),
        lost: text => {
          publish({ type: 'lost', text });
          if (current()) state.terminals.delete(terminal);
        },
      });
    } catch (error) {
      if (current()) state.terminals.delete(terminal);
      if (attach && record(record(error).payload).code === 'terminal-gone') return 'gone';
      throw error;
    }
    if (this.active !== state) throw new Error('主机连接已切换。');
  }
}
