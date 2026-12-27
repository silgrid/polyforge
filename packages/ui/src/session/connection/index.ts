// The workstation connection : the page's one connection to one host, the
// sessions it lists, the watches and terminals on the page's event stream, and the topic subscriptions — the Transport
// the shell and its panels call. The transport adapter that binds it to the page's own host is the desktop's
// (renderer/workstation-transport.ts).
import { hostBackgroundFrame, hostBackgroundLost } from '@polyforge/ui/kit/requests';
import { connectionLink, type ConnectionLink } from '@polyforge/ui/kit/browser';
import { noteWorkstation, type WorkstationDebug } from '@polyforge/ui/kit/requests';
import { onHostNotice, PageStream, terminalEvent } from '@polyforge/ui/kit/browser';
import type { ChannelListener } from '@polyforge/ui/kit/browser';
import type { Cursor as TopicCursor, Message } from '@polyforge/events';
import { AnswerLost, CommandOutcomeUnknown, effectiveClaude, errorText, harnessLabel, harnessUsable, HostUnavailable, HttpError, runtimeCapability, TimedOut, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { Action, Answer, Config, Dialog, Event, EventPacket, Harness, HarnessInstallation, HarnessInstallations, ImageAttachment, Input, Session, TerminalCommand, WorkspaceBinding } from '@polyforge/contract';
import { agentEvent, jobDispatchChange, randomUuid, record } from '@polyforge/contract';
import type { PageConnection } from '@polyforge/contract';


/** As many as the host lets one stream watch (apps/station/src/event-stream.ts maxStreamWatches). */
const maxWatches = 16;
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
type TopicWatch = {
  listeners: Set<() => void>;
  since?: TopicCursor;
  channel?: string;
  retry?: ReturnType<typeof setTimeout>;
};
type Active = {
  key: string;
  api: PageConnection;
  /** The host's last harness snapshot (on connecting, then each harness request's); Claude Code runs only by it. */
  harnesses?: readonly HarnessInstallation[];
  sessions: Map<string, Session>;
  /** Workflow edit sessions this page opened through ensure; the session list leaves them out. */
  workflowSessions: Map<string, Session>;
  /** By token: one session may be shown in two places, each with a watch of its own. */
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

/** The composer's attachments: at most 4 images with a message. */
function promptImages(value: ImageAttachment[] | undefined): ImageAttachment[] {
  if (value === undefined) return [];
  if (value.length > 4) throw new Error('图片附件无效。');
  return value;
}

/** The host answered with a 4xx. */
const denied = (error: unknown) => error instanceof HttpError && error.status >= 400 && error.status < 500;

/** A Step session whose host is not live yet: the host answers 409 not-running (not the 404 of an unknown id). */
function notRunning(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.payload.code === 'not-running';
}

/** A terminal channel's command: its keystrokes (at most 16 KiB a write) or its new size. */
function terminalCommand(input: { key: string; terminal: string } & TerminalCommand): TerminalCommand {
  if (input.type === 'input') {
    if (!input.data || input.data.length > 16 * 1024) throw new Error('终端命令无效。');
    return { type: 'input', data: input.data };
  }
  return { type: 'resize', cols: input.cols, rows: input.rows };
}

/** The answer a dialog's view gives, as the host takes it back: an editor's reply bounded to one message's length. */
function dialogAnswer(dialog: Dialog, answer: Answer): Answer {
  if ((dialog.method === 'input' || dialog.method === 'editor') && (answer as { value: string }).value.length > 100_000) {
    throw new Error('答复与主机的原生请求不匹配。');
  }
  return answer;
}

export class Workstation {
  private active?: Active;
  private pending?: PageConnection;
  // A lost HTTP response is not permission to submit the same dialog again.
  private readonly attemptedAnswers = new Set<string>();
  private readonly forking = new Set<string>();
  private readonly topics = new Map<string, TopicWatch>();

  readonly subscribeTopic = (topic: string, refresh: () => void) => {
    let watch = this.topics.get(topic);
    if (!watch) {
      watch = { listeners: new Set() };
      this.topics.set(topic, watch);
      if (this.active?.stream) this.watchTopic(this.active.stream, topic, watch);
      else if (this.active) this.stream(this.active);
    }
    const current = watch;
    current.listeners.add(refresh);
    return () => {
      if (!current.listeners.delete(refresh) || current.listeners.size) return;
      this.topics.delete(topic);
      clearTimeout(current.retry);
      if (current.channel) this.active?.stream?.close(current.channel);
    };
  };

  private watchTopic(stream: PageStream, topic: string, watch: TopicWatch) {
    clearTimeout(watch.retry);
    const channel = watch.channel = randomUuid();
    const lost = () => {
      // A stream loss retries all channels through the connection bar, not one timer per view.
      if (this.active?.stream !== stream || watch.channel !== channel || this.topics.get(topic) !== watch) return;
      stream.close(channel);
      watch.retry = setTimeout(() => {
        if (this.active?.stream === stream) this.watchTopic(stream, topic, watch);
      }, reopenDelays[0]);
    };
    void stream.open('watch', channel, { topics: [topic], since: watch.since }, {
      lost,
      event: value => {
        const { epoch, seq } = value as Message;
        watch.since = { epoch, seq };
        for (const refresh of watch.listeners) refresh();
      },
    }).catch(lost);
  }

  private answerKey(state: Active, watch: Watch, id: string) {
    return JSON.stringify([state.api.origin, watch.id, id]);
  }

  private isCurrent(state: Active, watch: Watch) {
    return this.active === state && state.watches.get(watch.token) === watch;
  }

  private watched(state: Active, id: string, token: unknown, expected?: Watch) {
    const watch = state.watches.get(token as string);
    if (!watch?.ready || watch.id !== id || (expected && watch !== expected) || !this.isCurrent(state, watch)) {
      throw new Error('当前会话的事件流已断开或切换，请先刷新历史与状态。');
    }
    return watch;
  }

  /** The error every request that outlived its connection answers (another host connected, or the page disconnected). */
  private switched(): Error {
    return new Error('主机连接已切换。');
  }

  private readonly makeApi: (address: string) => PageConnection;
  private readonly emit: (packet: EventPacket) => void;

  constructor(makeApi: (address: string) => PageConnection, emit: (packet: EventPacket) => void) {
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
      for (const watch of this.topics.values()) {
        clearTimeout(watch.retry);
        watch.channel = watch.since = undefined;
      }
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

  /** A harness request on the connection `key`; its snapshot becomes the connection's. */
  private async harnessRead(key: string, signal: AbortSignal, send: (api: PageConnection) => Promise<HarnessInstallations>) {
    const state = this.active;
    if (!state || state.key !== key) throw this.switched();
    signal.throwIfAborted();
    const result = await send(state.api);
    signal.throwIfAborted();
    if (this.active !== state) throw this.switched();
    if (result.kind === 'expired') this.close();
    else state.harnesses = result.harnesses;
    return result;
  }

  /** `signal` stops the workspace reads that take one (the index, its folders, a Cell's projects). */
  async call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal) {
    try {
      return { ok: true as const, value: await this.perform(action, record(input), signal) };
    } catch (error) {
      return { ok: false as const, error: errorText(error), ...(error instanceof CommandOutcomeUnknown ? { outcome: 'unknown' as const } : {}),
        ...(error instanceof AnswerLost ? { answerLost: true as const } : {}),
        ...(error instanceof WriteRefused ? { outcome: 'refused' as const } : {}),
        ...(error instanceof TurnRefused ? { afterTurn: true as const, ...(error.waitAvailability ? { waitAvailability: true as const } : {}) } : {}),
        // A read whose own time ran out got no answer either: the page tells both apart from the host's refusals.
        ...(error instanceof HostUnavailable || error instanceof TimedOut ? { unavailable: true as const } : {}),
        ...(denied(error) ? { denied: true as const } : {}) };
    }
  }

  private async perform(action: unknown, input: Record<string, unknown>, signal?: AbortSignal) {
    if (action === 'disconnect') return this.close();
    if (action === 'connect') return this.connect(input);
    const state = this.active;
    if (!state || input.key !== state.key) throw this.switched();
    if (action === 'jobs') {
      const result = await state.api.jobs();
      if (this.active !== state) throw this.switched();
      return result;
    }
    if (action === 'jobDispatch' || action === 'jobOverride') {
      const result = action === 'jobDispatch' ? await state.api.jobDispatch(input.wi as string, input.profile as string)
        : await state.api.jobOverride(input.wi as string, input.profile as string, input.step as string, jobDispatchChange(input.change));
      if (this.active !== state) throw this.switched();
      return result;
    }
    if (action === 'jobDetail') {
      const detail = await state.api.jobDetail(input.wi as string, input.profile as string).catch(() => null);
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
      if (this.active !== state) throw this.switched();
      return result;
    }
    if (action === 'unwatch') {
      const watch = state.watches.get(input.watch as string);
      if (!watch) return;
      state.watches.delete(watch.token);
      watch.stream.close(watch.token);
      this.keepCursor(state, watch);
      return;
    }
    if (action === 'terminalInput' || action === 'closeTerminal') {
      const terminal = input.terminal as string;
      const stream = state.terminals.get(terminal);
      if (action === 'closeTerminal') {
        const host = input.host as string | undefined;
        if (stream) {
          state.terminals.delete(terminal);
          stream.close(terminal, host);
        } else if (host) {
          // Its stream dropped: a stream of this page names it, so the host stops it at once instead of after the grace.
          this.stream(state).close(terminal, host);
        }
        return;
      }
      if (!stream) throw new Error('终端已关闭。');
      return stream.command(terminal, terminalCommand(input as { key: string; terminal: string } & TerminalCommand));
    }
    if (action === 'openTerminal') {
      // Without `id` the terminal starts in the workspace root; with one, in that session's directory, or its folder `path`.
      const session = input.id === undefined ? undefined : state.sessions.get(input.id as string);
      if (input.id !== undefined && !session) throw new Error('会话不在当前主机的列表中。');
      return this.openTerminal(state, session, input);
    }
    const claude = effectiveClaude('unknown', state.harnesses);
    if (action === 'create') {
      const harness = input.harness as Harness;
      const installation = state.harnesses?.find(row => row.id === harness);
      if (installation && !harnessUsable(installation)) {
        throw new Error(`${harnessLabel(installation.id)} 尚未就绪，请查看模型设置中的安装状态。`);
      }
      const unsupported = runtimeCapability(harness, claude, state.harnesses);
      if (unsupported) throw new Error(unsupported);
      const cwd = required(input.cwd, 4096, '工作目录').trim();
      if (!cwd.startsWith('/') && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(cwd)) throw new Error('请输入主机上的绝对路径。');
      const session = await state.api.create(harness, cwd);
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'butlerSession') {
      const session = await state.api.butlerSession(input.cell as string, input.project as string, input.wi as string);
      if (this.active !== state) throw this.switched();
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'ensureWorkflowSession') {
      const session = await state.api.ensureWorkflowSession({ id: input.id as string, harness: input.harness as Harness });
      if (this.active !== state) throw this.switched();
      state.workflowSessions.set(session.id, session);
      return session;
    }
    const id = input.id as string;
    const listed = state.sessions.get(id);
    const workflow = listed ? undefined : state.workflowSessions.get(id);
    const session = listed ?? workflow;
    // Step sessions are left out of the session list: history, background work's log and transcript, status and watch
    // address them directly, while interactive actions need a listed session or a workflow session this page ensured.
    if (action === 'history') {
      return state.api.history(id, input.before as string | undefined, input.tail as number | undefined,
        input.from as string | undefined);
    }
    if (action === 'backgroundOutput') return state.api.backgroundOutput(id, input.taskId as string, input.before as number | undefined);
    if (action === 'backgroundTranscript') return state.api.backgroundTranscript(id, input.taskId as string);
    if (action === 'status') {
      if (session) return state.api.status(session.id);
      try { return await state.api.status(id); }
      catch (error) {
        if (!notRunning(error)) throw error;
        for (const watch of [...state.watches.values()].filter(item => item.id === id)) {
          state.watches.delete(watch.token);
          watch.stream.close(watch.token);
          this.emit({ watch: watch.token, event: { type: 'lost', text: '步骤会话未运行。', notRunning: true } });
        }
        return { running: false, awaiting: false };
      }
    }
    if (action === 'watch') {
      const token = input.watch as string;
      const known = state.watches.get(token);
      if (known?.id === id) return;
      // Events and unwatch are routed by token alone.
      if (known) throw new Error('事件流标识已被另一会话使用。');
      if (state.terminals.has(token)) throw new Error('事件流标识已被终端使用。');
      if (state.watches.size >= maxWatches) throw new Error(`同时订阅的会话已达上限（${maxWatches} 个）。`);
      // The same token watching again after its watch was lost catches up from where it stood.
      const cursor = input.resume === true ? state.cursors.get(token) : undefined;
      state.cursors.delete(token);
      const from = cursor?.id === id ? cursor : undefined;
      const stream = this.stream(state);
      const watch: Watch = { token, id, stream, ready: false, dialogs: from?.dialogs ?? new Map(),
        ...(from && { epoch: from.epoch, seq: from.seq }) };
      state.watches.set(token, watch);
      void stream.open('watch', token, { session: id, ...(from && { epoch: from.epoch, since: from.seq }) }, this.watchListener(state, watch))
        .catch(error => {
          if (notRunning(error)) {
            if (this.isCurrent(state, watch)) {
              state.watches.delete(token);
              this.emit({ watch: token, event: { type: 'lost', text: '步骤会话未运行。', notRunning: true } });
            }
            return;
          }
          this.lose(state, watch, errorText(error), denied(error));
        });
      return;
    }
    if (!session) throw new Error('会话不在当前主机的列表中。');
    if (action === 'sessionWorktrees') return session.harness === 'pi' ? state.api.sessionWorktrees(session.id) : [];
    if (!listed && (action === 'deleteSession' || action === 'deleteSessionWithHistory' || action === 'renameSession' ||
        action === 'archiveSession' || action === 'publishSession' || action === 'markSessionSeen')) {
      throw new Error('工作流会话不在会话列表中。');
    }
    if (workflow && action === 'fork') throw new Error('工作流会话不能分叉。');
    if (action === 'deleteSession' || action === 'deleteSessionWithHistory') {
      await (action === 'deleteSession' ? state.api.deleteSession(session.id)
        : state.api.deleteSessionWithHistory(session.id, session.harness === 'pi' && input.removeWorktrees === true));
      state.sessions.delete(session.id);
      return;
    }
    if (action === 'renameSession') {
      const name = input.name as string;
      if (name.length > 1_000) throw new Error('会话名称无效。');
      const renamed = await state.api.updateSession(session.id, { name });
      if (this.active === state) state.sessions.set(session.id, { ...session, title: renamed });
      return renamed;
    }
    if (action === 'archiveSession') {
      const archived = input.archived as boolean;
      await state.api.updateSession(session.id, { archived });
      if (this.active === state) state.sessions.set(session.id, { ...session, archived });
      return;
    }
    if (action === 'publishSession') {
      await state.api.updateSession(session.id, { public: input.public as boolean });
      return;
    }
    if (action === 'markSessionSeen') {
      await state.api.updateSession(session.id, { seenAt: input.at as number });
      return;
    }
    const unsupported = runtimeCapability(session.harness, claude, state.harnesses);
    if (unsupported) throw new Error(unsupported);
    if (action === 'fork') {
      if (session.archived || session.harness === 'unknown') throw new Error('只读会话无法创建分支。');
      const forkKey = JSON.stringify([state.api.origin, session.id]);
      if (this.forking.has(forkKey)) throw new Error('该会话已有分支正在提交。');
      this.forking.add(forkKey);
      try {
        const lease = await state.api.status(session.id);
        if (this.active !== state) throw this.switched();
        if (lease.running || lease.awaiting) throw new Error('会话当前不空闲，请等到会话空闲后再创建分支。');
        const forked = await state.api.fork(session.id, input.entryId as string, session.harness);
        if (this.active === state) state.sessions.set(forked.id, forked);
        return forked;
      } finally { this.forking.delete(forkKey); }
    }
    switch (action) {
      case 'harnessOptions':
      case 'configureHarness': {
        if (session.archived) throw new Error('归档会话无法调整模型与 Effort。');
        const result = action === 'harnessOptions' ? await state.api.harnessOptions(session.id, input.catalog === true)
          : await state.api.configureHarness(session.id, input.change);
        if (this.active !== state) throw this.switched();
        return result;
      }
      case 'sessionCommands': {
        if (session.archived) throw new Error('归档会话没有可用的命令。');
        const result = await state.api.sessionCommands(session.id);
        if (this.active !== state) throw this.switched();
        return result;
      }
      case 'send': {
        const watch = this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法发送。');
        const { requestId, retry, images, text, delivery, editOf } = input as {
          requestId?: string; retry?: true; images?: ImageAttachment[]; text: string;
          delivery?: 'steer' | 'followUp'; editOf?: string };
        const attached = promptImages(images);
        if (text.length > 100_000 || text.includes('\0') || (!text.trim() && !attached.length)) {
          throw new Error('请输入消息或添加图片。');
        }
        if (delivery !== undefined && delivery !== 'steer' && !(delivery === 'followUp' && session.harness === 'pi')) {
          throw new Error('当前 Harness 不支持这种投递方式。');
        }
        if (editOf !== undefined && delivery !== undefined) throw new Error('要编辑的消息标识无效。');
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
            // Subscribed anew meanwhile: nothing was sent either, and the queue sends it again.
            if (!watch.ready || !this.isCurrent(state, watch)) throw new HostUnavailable('当前会话的事件流已断开或切换。');
            if (lease.awaiting || (delivery === undefined ? lease.running : !lease.running)) throw new Error('会话状态已变化，请先核对当前运行状态。');
          }
          await state.api.command(session.id, {
            type: 'prompt', message: text, ...(attached.length ? { images: attached } : {}),
            ...(delivery ? { streamingBehavior: delivery } : {}), ...(editOf !== undefined ? { editOf } : {}),
          }, requestId);
        } finally { state.sending.delete(session.id); }
        return;
      }
      case 'stopBackground':
      case 'detachAgent':
      case 'steerBackground':
      case 'subagentWorktree':
      case 'removeSubagentWorktree': {
        // The Pi extensions' ids: one plain path segment (pi-extensions/PROTOCOL.md §3).
        const taskId = input.taskId as string;
        if (action === 'stopBackground') return state.api.stopBackground(session.id, taskId);
        if (action === 'detachAgent') return state.api.detachAgent(session.id, taskId);
        if (action === 'steerBackground') {
          const message = (input.message as string).trim();
          if (!message || new TextEncoder().encode(message).length > steerMaxBytes) throw new Error(`插话内容需为 1–${steerMaxBytes} 字节的文字。`);
          return state.api.steerBackground(session.id, taskId, message);
        }
        if (action === 'subagentWorktree') return state.api.subagentWorktree(session.id, taskId);
        return state.api.removeSubagentWorktree(session.id, taskId);
      }
      case 'resume': {
        this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法恢复。');
        await state.api.command(session.id, { type: 'resume' });
        return;
      }
      case 'stop': {
        if (!(await state.api.status(session.id)).running) return 'idle';
        if (this.active !== state) throw this.switched();
        await state.api.command(session.id, { type: 'abort' });
        return 'requested';
      }
      case 'answer': {
        const watch = this.watched(state, session.id, input.watch);
        const requestId = input.requestId as string;
        const attempt = this.answerKey(state, watch, requestId);
        const pending = () => {
          this.watched(state, session.id, input.watch, watch);
          const dialog = watch.dialogs.get(requestId);
          if (!dialog || (dialog.expiresAt !== undefined && dialog.expiresAt <= Date.now())) throw new Error('请求已关闭或过期。');
          if (this.attemptedAnswers.has(attempt)) throw new Error('此请求已提交过答复，请查看会话状态。');
          return dialog;
        };
        const dialog = pending();
        const answer = dialogAnswer(dialog, input.answer as Answer);
        const lease = await state.api.status(session.id);
        if (!lease.awaiting || pending() !== dialog) throw new Error('主机已不再等待此请求。');
        this.attemptedAnswers.add(attempt);
        try {
          await state.api.command(session.id, { type: 'extension_ui_response', id: requestId, ...answer });
        } catch (error) {
          // Refused at the host's login check (the page client's command): it recorded nothing, so the answer may go again.
          if (error instanceof WriteRefused) this.attemptedAnswers.delete(attempt);
          throw error;
        }
        return;
      }
    }
  }

  /** A workspace action's request; undefined for any other action. */
  private workspaceAction(api: PageConnection, action: unknown, input: Record<string, unknown>, signal?: AbortSignal) {
    switch (action) {
      case 'workspaces': return api.workspaces(signal);
      case 'registerWorkspace':
      case 'deregisterWorkspace': return api[action](input.path as string);
      case 'renameWorkspace': {
        const name = (input.name as string).trim();
        if (!name || name.length > 64 || /\p{Cc}/u.test(name)) throw new Error('名称须为 1–64 个字符，且不含控制字符。');
        return api.renameWorkspace(input.path as string, name);
      }
      case 'setWorkspaceDisabled': return api.setWorkspaceDisabled(input.path as string, input.disabled as boolean);
      case 'initWorkspace': return api.initWorkspace(input.path as string, input.profile as string | null);
      case 'workspaceProjects': return api.workspaceProjects(input.profile as string, signal);
      case 'bindWorkspace': return api.bindWorkspace(input as WorkspaceBinding);
      case 'browseWorkspace': return api.browseWorkspace(input.path as string | undefined, input.hidden === true, signal);
      case 'createWorkspaceFolder': return api.createWorkspaceFolder(input.parent as string, input.name as string, input.hidden === true);
      case 'renameWorkspaceFolder': return api.renameWorkspaceFolder(input.path as string, input.name as string, input.hidden === true);
      case 'deleteWorkspaceFolder': return api.deleteWorkspaceFolder(input.path as string);
      default: return undefined;
    }
  }

  private async connect(input: Record<string, unknown>) {
    const config = input as Config;
    required(config.address, 2048, '主机地址');
    if (config.auth === 'cookie') required(config.password, 4096, '密码');
    const api = this.makeApi(config.address);
    this.close();
    this.pending = api;
    try {
      await api.authenticate(config);
      const list = await api.list();
      // Whether Claude Code can run comes from the harness snapshot; without one it stays unknown (read-only Claude sessions).
      const snapshot = await api.harnessInstallations(AbortSignal.timeout(15_000)).catch(() => undefined);
      const harnesses = snapshot?.kind === 'snapshot' ? snapshot.harnesses : undefined;
      if (this.pending !== api) throw this.switched();
      const key = randomUuid();
      const state: Active = {
        key, api, harnesses, sessions: new Map(list.sessions.map(session => [session.id, session])), workflowSessions: new Map(),
        watches: new Map(), terminals: new Map(), sending: new Set(), cursors: new Map(),
        link: connectionLink('stream', () => this.reopen(state)), streamDown: false, reopenAttempt: 0,
      };
      this.active = state;
      if (this.topics.size) this.stream(state);
      return { key, address: api.origin, list, claude: effectiveClaude('unknown', harnesses), harnesses, device: api.device === true };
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
      for (const [topic, watch] of this.topics) this.watchTopic(stream, topic, watch);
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
  private lose(state: Active, watch: Watch, text: string, refused = false) {
    if (!this.isCurrent(state, watch)) return;
    watch.ready = false;
    state.watches.delete(watch.token);
    this.keepCursor(state, watch);
    this.emit({ watch: watch.token, event: { type: 'lost', text, ...(refused && { refused: true as const }) } });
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
   * bytes the page has); `ready`, output and exit follow as packets. `'gone'`: the host has stopped the terminal.
   */
  private async openTerminal(state: Active, session: Session | undefined, input: Record<string, unknown>): Promise<void | 'gone'> {
    const { terminal, cols, rows, attach } = input as { terminal: string; cols: number; rows: number; path?: string;
      attach?: { terminal: string; since: number } };
    if (state.terminals.has(terminal) || state.watches.has(terminal)) {
      throw new Error('终端标识无效或已被使用。');
    }
    const stream = this.stream(state);
    const current = () => this.active === state && state.terminals.get(terminal) === stream;
    const publish = (event: Event) => { if (current()) this.emit({ watch: terminal, event }); };
    state.terminals.set(terminal, stream);
    const request = attach ? { type: 'attach', terminal: attach.terminal, since: attach.since }
      : { type: 'open', ...(session && { session: session.id, ...(input.path !== undefined && { path: input.path }) }), cols, rows };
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
    if (this.active !== state) throw this.switched();
  }
}

onHostNotice(hostBackgroundFrame);
