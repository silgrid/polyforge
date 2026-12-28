// The page's sessions on the host it is connected to: the list, each view's watch, and what the user does in them.
import { forwards, HostConnection, hostSwitched } from '@polyforge/ui/kit/browser';
import type { ChannelListener, ConnectedHost, Forward, PageStream } from '@polyforge/ui/kit/browser';
import { noteWorkstation, type WorkstationDebug } from '@polyforge/ui/kit/requests';
import { effectiveClaude, errorText, harnessLabel, harnessUsable, HostRefused, HostUnavailable, HttpError, runtimeCapability, TimedOut, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { Action, Answer, Config, Dialog, Event, EventPacket, Harness, ImageAttachment, Input, Output, Session } from '@polyforge/contract';
import { agentEvent, record } from '@polyforge/contract';
import type { PageConnection } from '@polyforge/contract';

/** As many as the host lets one stream watch (apps/station/src/event-stream.ts maxStreamWatches). */
const maxWatches = 16;

/** `epoch` and `seq`: the session's journal and the last event of it this watch received. */
/** `readyAt` is for the 调试 panel (page-debug.ts). */
type Watch = {
  token: string; id: string; stream: PageStream; ready: boolean; readyAt?: number; dialogs: Map<string, Dialog>; epoch?: string; seq?: number;
};
/** Where a watch that ended stood, for the same token watching again with `resume`. */
type Cursor = { id: string; epoch: string; seq: number; dialogs: Map<string, Dialog> };
const maxCursors = 8;
type Active = {
  host: ConnectedHost;
  api: PageConnection;
  sessions: Map<string, Session>;
  /** Workflow edit sessions this page opened; the session list leaves them out. */
  workflowSessions: Map<string, Session>;
  /** By token: one session may be shown in two places, each with a watch of its own. */
  watches: Map<string, Watch>;
  sending: Set<string>;
  cursors: Map<string, Cursor>;
};

const denied = (error: unknown): error is HttpError => error instanceof HttpError && error.status >= 400 && error.status < 500;

/** A Step session whose host is not live yet; an unknown id is a 404. */
function notRunning(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.payload.code === 'not-running';
}

export class Workstation {
  private active?: Active;
  private readonly connection: HostConnection;
  private readonly emit: (packet: EventPacket) => void;
  // A lost HTTP response is not permission to submit the same dialog again.
  private readonly attemptedAnswers = new Set<string>();
  private readonly forking = new Set<string>();

  constructor(makeApi: (address: string) => PageConnection, emit: (packet: EventPacket) => void) {
    this.emit = emit;
    this.connection = new HostConnection(makeApi, {
      opened: (host, list) => {
        this.active = { host, api: host.api, sessions: new Map(list.sessions.map(session => [session.id, session])), workflowSessions: new Map(),
          watches: new Map(), sending: new Set(), cursors: new Map() };
      },
      closed: () => { this.active = undefined; },
      emit,
    });
    noteWorkstation(this);
  }

  /** For the 调试 panel (page-debug.ts). */
  debug(): WorkstationDebug | undefined {
    const host = this.connection.debug();
    return host && { ...host, watches: [...this.active!.watches.values()].map(watch => ({ id: watch.id, ready: watch.ready, readyAt: watch.readyAt ?? null })) };
  }

  readonly subscribeTopic: HostConnection['subscribeTopic'] = (topic, refresh) => this.connection.subscribeTopic(topic, refresh);

  close() { this.connection.close(); }

  harnessInstallations(...args: Parameters<HostConnection['harnessInstallations']>) {
    return this.connection.harnessInstallations(...args);
  }

  setHarnessRegistry(...args: Parameters<HostConnection['setHarnessRegistry']>) {
    return this.connection.setHarnessRegistry(...args);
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

  /** `signal` stops the workspace reads that take one. */
  async call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal): Promise<Output<A>> {
    try {
      const row = forwards[action];
      return row ? await this.forward(row, input, signal) : await this.perform(action, record(input)) as Output<A>;
    } catch (error) {
      if (denied(error)) throw new HostRefused(error.message, { cause: error });
      // A read whose own time ran out got no answer either: the page tells both apart from the host's refusals.
      if (error instanceof TimedOut) throw new HostUnavailable(error.message, { cause: error });
      throw error;
    }
  }

  private current(key: unknown): Active {
    if (!this.active || key !== this.active.host.key) throw hostSwitched();
    return this.active;
  }

  private async forward<A extends Action>(row: Forward<A>, input: Input<A>, signal?: AbortSignal) {
    const { key, id } = input as { key: string; id?: string };
    const state = this.current(key);
    if (row.session) {
      const session = state.sessions.get(id!) ?? state.workflowSessions.get(id!);
      if (!session) throw new Error('会话不在当前主机的列表中。');
      this.requireHarness(state, session.harness);
    }
    return this.connection.forward(state.host, row, input, signal);
  }

  private requireHarness(state: Active, harness: Session['harness']) {
    const unsupported = runtimeCapability(harness, effectiveClaude('unknown', state.host.harnesses), state.host.harnesses);
    if (unsupported) throw new Error(unsupported);
  }

  private async perform(action: Action, input: Record<string, unknown>) {
    if (action === 'disconnect') return this.close();
    if (action === 'connect') return this.connection.connect(input as Config);
    const state = this.current(input.key);
    if (action === 'jobDetail') {
      const detail = await state.api.jobDetail(input.wi as string, input.profile as string).catch(() => null);
      return this.active === state ? detail : null;
    }
    if (action === 'list') {
      const list = await state.api.list();
      for (const session of list.sessions) state.sessions.set(session.id, session);
      return list;
    }
    if (action === 'unwatch') {
      const watch = state.watches.get(input.watch as string);
      if (!watch) return;
      state.watches.delete(watch.token);
      watch.stream.close(watch.token);
      this.keepCursor(state, watch);
      return;
    }
    if (action === 'terminalInput') return this.connection.terminalInput(state.host, input as Input<'terminalInput'>);
    if (action === 'closeTerminal') return this.connection.closeTerminal(state.host, input as Input<'closeTerminal'>);
    if (action === 'openTerminal') {
      const { id, terminal } = input as Input<'openTerminal'>;
      if (id !== undefined && !state.sessions.has(id)) throw new Error('会话不在当前主机的列表中。');
      if (state.watches.has(terminal)) throw new Error('终端标识无效或已被使用。');
      return this.connection.openTerminal(state.host, input as Input<'openTerminal'>);
    }
    if (action === 'create') {
      const harness = input.harness as Harness;
      const installation = state.host.harnesses?.find(row => row.id === harness);
      if (installation && !harnessUsable(installation)) {
        throw new Error(`${harnessLabel(installation.id)} 尚未就绪，请查看模型设置中的安装状态。`);
      }
      this.requireHarness(state, harness);
      const session = await state.api.create(harness, (input.cwd as string).trim());
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'butlerSession') {
      const session = await state.api.butlerSession(input.cell as string, input.project as string, input.wi as string);
      if (this.active !== state) throw hostSwitched();
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'ensureWorkflowSession') {
      const session = await state.api.ensureWorkflowSession({ id: input.id as string, harness: input.harness as Harness });
      if (this.active !== state) throw hostSwitched();
      state.workflowSessions.set(session.id, session);
      return session;
    }
    const id = input.id as string;
    const listed = state.sessions.get(id);
    const workflow = listed ? undefined : state.workflowSessions.get(id);
    const session = listed ?? workflow;
    // Step sessions are not in the session list: status and watch address them directly, while interactive actions need
    // a listed session or a workflow session this page ensured.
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
      if (state.host.terminals.has(token)) throw new Error('事件流标识已被终端使用。');
      if (state.watches.size >= maxWatches) throw new Error(`同时订阅的会话已达上限（${maxWatches} 个）。`);
      // The same token watching again after its watch was lost catches up from where it stood.
      const cursor = input.resume === true ? state.cursors.get(token) : undefined;
      state.cursors.delete(token);
      const from = cursor?.id === id ? cursor : undefined;
      const stream = this.connection.stream(state.host);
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
      const renamed = await state.api.updateSession(session.id, { name: input.name as string });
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
    this.requireHarness(state, session.harness);
    if (action === 'fork') {
      if (session.archived || session.harness === 'unknown') throw new Error('只读会话无法创建分支。');
      const forkKey = JSON.stringify([state.api.origin, session.id]);
      if (this.forking.has(forkKey)) throw new Error('该会话已有分支正在提交。');
      this.forking.add(forkKey);
      try {
        const lease = await state.api.status(session.id);
        if (this.active !== state) throw hostSwitched();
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
        if (this.active !== state) throw hostSwitched();
        return result;
      }
      case 'sessionCommands': {
        if (session.archived) throw new Error('归档会话没有可用的命令。');
        const result = await state.api.sessionCommands(session.id);
        if (this.active !== state) throw hostSwitched();
        return result;
      }
      case 'send': {
        const watch = this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法发送。');
        const { requestId, retry, images, text, delivery, editOf } = input as {
          requestId?: string; retry?: true; images?: ImageAttachment[]; text: string;
          delivery?: 'steer' | 'followUp'; editOf?: string };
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
            if (lease.awaiting || (delivery === undefined ? lease.running : !lease.running)) throw new TurnRefused('会话状态已变化，请先核对当前运行状态。');
          }
          await state.api.command(session.id, {
            type: 'prompt', message: text, ...(images?.length ? { images } : {}),
            ...(delivery ? { streamingBehavior: delivery } : {}), ...(editOf !== undefined ? { editOf } : {}),
          }, requestId);
        } finally { state.sending.delete(session.id); }
        return;
      }
      case 'resume': {
        this.watched(state, session.id, input.watch);
        if (session.archived) throw new Error('归档会话无法恢复。');
        await state.api.command(session.id, { type: 'resume' });
        return;
      }
      case 'stop': {
        if (!(await state.api.status(session.id)).running) return 'idle';
        if (this.active !== state) throw hostSwitched();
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
        const lease = await state.api.status(session.id);
        if (!lease.awaiting || pending() !== dialog) throw new Error('主机已不再等待此请求。');
        this.attemptedAnswers.add(attempt);
        try {
          await state.api.command(session.id, { type: 'extension_ui_response', id: requestId, ...(input.answer as Answer) });
        } catch (error) {
          // Refused at the host's login check (the page client's command): it recorded nothing, so the answer may go again.
          if (error instanceof WriteRefused) this.attemptedAnswers.delete(attempt);
          throw error;
        }
        return;
      }
    }
  }

  /** Without a journal there is nothing to resume from. */
  private keepCursor(state: Active, watch: Watch) {
    if (watch.epoch === undefined || watch.seq === undefined) return;
    state.cursors.delete(watch.token);
    state.cursors.set(watch.token, { id: watch.id, epoch: watch.epoch, seq: watch.seq, dialogs: watch.dialogs });
    for (const token of state.cursors.keys()) {
      if (state.cursors.size <= maxCursors) break;
      state.cursors.delete(token);
    }
  }

  /** Its view may watch again. */
  private lose(state: Active, watch: Watch, text: string, refused = false) {
    if (!this.isCurrent(state, watch)) return;
    watch.ready = false;
    state.watches.delete(watch.token);
    this.keepCursor(state, watch);
    this.emit({ watch: watch.token, event: { type: 'lost', text, ...(refused && { refused: true as const }) } });
  }

  /** `attempted`: an answer to it was sent already, its outcome unknown. */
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
          if (epoch !== undefined) {
            watch.epoch = epoch as string;
            if (!projected.resumed) watch.seq = head as number;
          } else watch.epoch = watch.seq = undefined;
          // The host keeps this session's journal: if this watch is lost, the view may catch up instead of starting
          // over.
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
}
