import { forwards, HostConnection, hostSwitched, noteWorkstation } from '@polyforge/ui/kit/browser';
import type { ChannelListener, ConnectedHost, Forward, PageStream, WorkstationDebug } from '@polyforge/ui/kit/browser';
import { HttpError, type PageConnection } from '@polyforge/ui/kit/requests';
import { effectiveClaude, errorText, harnessLabel, harnessUsable, HostRefused, HostUnavailable, runtimeCapability, TimedOut, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { Action, Answer, Config, Dialog, Event, EventPacket, Harness, ImageAttachment, Input, Output, Session } from '@polyforge/contract';
import { agentEvent, record } from '@polyforge/contract';
import { readOnly } from '../model/session-groups.ts';
import { sendQueue } from '../send-queue.ts';

const maxWatches = 16;

type Watch = {
  token: string; id: string; stream: PageStream; ready: boolean; readyAt?: number; dialogs: Map<string, Dialog>;
  attempted: Set<string>; epoch?: string; seq?: number; head?: number; guarded?: Set<string>;
};
type Cursor = { id: string; epoch: string; seq: number; dialogs: Map<string, Dialog>; attempted: Set<string> };
const maxCursors = 8;
type Active = {
  host: ConnectedHost;
  api: PageConnection;
  sessions: Map<string, Session>;
  workflowSessions: Map<string, Session>;
  watches: Map<string, Watch>;
  sending: Map<string, Promise<unknown> | undefined>;
  cursors: Map<string, Cursor>;
};

const denied = (error: unknown): error is HttpError => error instanceof HttpError && error.status >= 400 && error.status < 500;

function notRunning(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.payload.code === 'not-running';
}

export class Workstation {
  private active?: Active;
  private readonly connection: HostConnection;
  private readonly emit: (packet: EventPacket) => void;
  private readonly forking = new Set<string>();

  constructor(makeApi: (address: string) => PageConnection, emit: (packet: EventPacket) => void) {
    this.emit = emit;
    this.connection = new HostConnection(makeApi, {
      opened: (host, list) => {
        this.active = { host, api: host.api, sessions: new Map(list.sessions.map(session => [session.id, session])), workflowSessions: new Map(),
          watches: new Map(), sending: new Map(), cursors: new Map() };
      },
      closed: () => { this.active = undefined; },
      emit,
    });
    noteWorkstation(this);
  }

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

  private dialogAttempted(watch: Watch, id: string) {
    return watch.attempted.has(id) || Boolean(watch.guarded?.has(id));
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

  async call<A extends Action>(action: A, input: Input<A>, signal?: AbortSignal): Promise<Output<A>> {
    try {
      const row = forwards[action];
      return row ? await this.forward(row, input, signal) : await this.perform(action, record(input)) as Output<A>;
    } catch (error) {
      if (denied(error)) throw new HostRefused(error.message, { cause: error });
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

  private async openTryout(state: Active, { tryout, cwd, project, harness }: Input<'tryoutSession'>) {
    const session = await state.api.tryoutSession(tryout, cwd.trim(), { project, harness });
    if (this.active !== state) throw hostSwitched();
    state.sessions.set(session.id, session);
    return session;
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
      if (id !== undefined && !id.startsWith('workspace-') && !state.sessions.has(id)) throw new Error('会话不在当前主机的列表中。');
      if (state.watches.has(terminal)) throw new Error('终端标识无效或已被使用。');
      return this.connection.openTerminal(state.host, input as Input<'openTerminal'>);
    }
    if (action === 'create') {
      const { cwd, replaces, harness, agent, project } = input as Input<'create'>;
      if (harness) {
        const installation = state.host.harnesses?.find(row => row.id === harness);
        if (installation && !harnessUsable(installation)) {
          throw new Error(`${harnessLabel(installation.id)} 尚未就绪，请查看模型设置中的安装状态。`);
        }
        this.requireHarness(state, harness);
      }
      const session = await state.api.create(harness ?? { agent, project }, cwd.trim(), replaces);
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'agentDraftSession' || action === 'skillDraftSession' || action === 'automationDraftSession') {
      return this.draftSession(state, action, input);
    }
    if (action === 'tryoutSession') {
      return this.openTryout(state, input as Input<'tryoutSession'>);
    }
    if (action === 'butlerSession') {
      const session = await state.api.butlerSession(input.cell as string, input.project as string, input.wi as string);
      if (this.active !== state) throw hostSwitched();
      state.sessions.set(session.id, session);
      return session;
    }
    if (action === 'ensureWorkflowSession') {
      const session = await state.api.ensureWorkflowSession(input.id as string);
      if (this.active !== state) throw hostSwitched();
      state.workflowSessions.set(session.id, session);
      return session;
    }
    const id = input.id as string;
    const listed = state.sessions.get(id);
    const workflow = listed ? undefined : state.workflowSessions.get(id);
    const session = listed ?? workflow;
    if (action === 'status') {
      try { return await state.api.status(id); }
      catch (error) {
        if (!notRunning(error)) throw error;
        if (session) return { running: false, awaiting: false };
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
      if (known) throw new Error('事件流标识已被另一会话使用。');
      if (state.host.terminals.has(token)) throw new Error('事件流标识已被终端使用。');
      if (state.watches.size >= maxWatches) throw new Error(`同时订阅的会话已达上限（${maxWatches} 个）。`);
      const cursor = input.resume === true ? state.cursors.get(token) : undefined;
      state.cursors.delete(token);
      const from = cursor?.id === id ? cursor : undefined;
      const stream = this.connection.stream(state.host);
      const watch: Watch = {
        token, id, stream, ready: false, dialogs: from ? new Map(from.dialogs) : new Map(), attempted: new Set(),
        ...(from && { epoch: from.epoch, seq: from.seq, ...(from.attempted.size && { guarded: new Set(from.attempted) }) }),
      };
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
        action === 'archiveSession' || action === 'publishSession' || action === 'pinSession' || action === 'markSessionSeen')) {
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
    if (action === 'pinSession') {
      await state.api.updateSession(session.id, { pinned: input.pinned as boolean });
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
        const forked = { ...await state.api.fork(session.id, input.entryId as string, session.harness),
          ...(session.agent && { agent: session.agent }) };
        if (this.active === state) state.sessions.set(forked.id, forked);
        return forked;
      } finally { this.forking.delete(forkKey); }
    }
    switch (action) {
      case 'harnessOptions':
      case 'configureHarness': {
        if (readOnly(session)) throw new Error('归档会话无法调整模型与 Effort。');
        const result = action === 'harnessOptions' ? await state.api.harnessOptions(session.id, input.catalog === true)
          : await state.api.configureHarness(session.id, input.change);
        if (this.active !== state) throw hostSwitched();
        return result;
      }
      case 'sessionCommands': {
        if (readOnly(session)) throw new Error('归档会话没有可用的命令。');
        const result = await state.api.sessionCommands(session.id);
        if (this.active !== state) throw hostSwitched();
        return result;
      }
      case 'reloadSession': return await state.api.reloadSession(session.id);
      case 'send': {
        const watch = this.watched(state, session.id, input.watch);
        const { requestId, retry, asked, images, text, delivery, editOf, harness, stops } = input as Input<'send'>;
        if (readOnly(session) && !session.continued) throw new Error('归档会话无法发送。');
        if (state.sending.has(session.id)) throw new Error('消息正在提交。');
        state.sending.set(session.id, undefined);
        try {
          // A resend of an unknown outcome is not checked: if the first one ran, the session moved on.
          if (retry !== true) {
            const lease = await state.api.status(session.id).catch((error: unknown) => { throw notRunning(error) ? new TurnRefused('会话换了 Harness；可用后自动发送。', true) : error; });
            if (!watch.ready || !this.isCurrent(state, watch)) throw new HostUnavailable('当前会话的事件流已断开或切换。');
            if (lease.awaiting || (delivery === undefined ? lease.running : !lease.running)) throw new TurnRefused('会话状态已变化，请先核对当前运行状态。');
          }
          if (harness) {
            const { list, update } = sendQueue();
            if (list(session.id).find(entry => entry.requestId === requestId)?.state !== 'sending') throw new WriteRefused('已停止，没有发出。');
            update(session.id, requestId!, { went: 'prompt' });
          }
          const taken = state.api.command(session.id, {
            type: 'prompt', message: text, ...(images?.length ? { images } : {}),
            ...(delivery ? { streamingBehavior: delivery } : {}), ...(editOf !== undefined ? { editOf } : {}), ...(harness && { harness }), ...(stops && { stops }), ...(session.run && (asked === undefined ? { queued: true } : { asked })),
          }, requestId);
          if (harness) state.sending.set(session.id, taken);
          return await taken;
        } finally { state.sending.delete(session.id); }
      }
      case 'resume': {
        this.watched(state, session.id, input.watch);
        if (readOnly(session)) throw new Error('归档会话无法恢复。');
        await state.api.command(session.id, { type: 'resume' });
        return;
      }
      case 'stop': {
        const sending = state.sending.has(session.id);
        const refused = await state.sending.get(session.id)?.then(() => false, error => error instanceof WriteRefused);
        if (refused || !sending && !(await state.api.status(session.id)).running) return 'idle';
        if (this.active !== state) throw hostSwitched();
        await state.api.command(session.id, { type: 'abort' });
        return 'requested';
      }
      case 'answer':
        return this.answer(state, session, input);
    }
  }

  private async answer(state: Active, session: Session, input: Record<string, unknown>) {
    const watch = this.watched(state, session.id, input.watch);
    const requestId = input.requestId as string;
    const pending = () => {
      this.watched(state, session.id, input.watch, watch);
      const dialog = watch.dialogs.get(requestId);
      if (!dialog || (dialog.expiresAt !== undefined && dialog.expiresAt <= Date.now())) throw new Error('请求已关闭或过期。');
      if (this.dialogAttempted(watch, requestId)) throw new Error('此请求已提交过答复，请查看会话状态。');
      return dialog;
    };
    const dialog = pending();
    const lease = await state.api.status(session.id);
    if (!lease.awaiting || pending() !== dialog) throw new Error('主机已不再等待此请求。');
    const markedWatches = [...state.watches.values()].filter(item => item.id === session.id && !item.attempted.has(requestId));
    const markedCursors = [...state.cursors.entries()]
      .filter(([, cursor]) => cursor.id === session.id && !cursor.attempted.has(requestId));
    for (const item of markedWatches) item.attempted.add(requestId);
    for (const [, cursor] of markedCursors) cursor.attempted.add(requestId);
    try {
      await state.api.command(session.id, { type: 'extension_ui_response', id: requestId, ...(input.answer as Answer) });
    } catch (error) {
      if (error instanceof WriteRefused) {
        for (const item of markedWatches) if (this.isCurrent(state, item)) item.attempted.delete(requestId);
        for (const [token, cursor] of markedCursors) if (state.cursors.get(token) === cursor) cursor.attempted.delete(requestId);
      }
      throw error;
    }
  }

  private async draftSession(
    state: Active,
    action: 'agentDraftSession' | 'skillDraftSession' | 'automationDraftSession',
    input: Record<string, unknown>,
  ): Promise<Session> {
    const session = action === 'skillDraftSession'
      ? await state.api.skillDraftSession(input.skill as string)
      : action === 'automationDraftSession'
        ? await state.api.automationDraftSession(input.automation as string)
        : await state.api.agentDraftSession(input.draft as string);
    if (this.active !== state) throw hostSwitched();
    state.sessions.set(session.id, session);
    return session;
  }

  private keepCursor(state: Active, watch: Watch) {
    if (watch.epoch === undefined || watch.seq === undefined) return;
    state.cursors.delete(watch.token);
    const attempted = new Set([...watch.attempted, ...watch.guarded ?? []]);
    state.cursors.set(watch.token, { id: watch.id, epoch: watch.epoch, seq: watch.seq, dialogs: new Map(watch.dialogs), attempted });
    for (const token of state.cursors.keys()) {
      if (state.cursors.size <= maxCursors) break;
      state.cursors.delete(token);
    }
  }

  private lose(state: Active, watch: Watch, text: string, refused = false) {
    if (!this.isCurrent(state, watch)) return;
    watch.ready = false;
    state.watches.delete(watch.token);
    this.keepCursor(state, watch);
    this.emit({ watch: watch.token, event: { type: 'lost', text, ...(refused && { refused: true as const }) } });
  }

  private publishDialog(watch: Watch, dialog: Dialog, publish: (event: Event) => void) {
    const attempted = this.dialogAttempted(watch, dialog.id);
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
          if (!projected.resumed) {
            watch.dialogs.clear();
            watch.guarded = undefined;
          }
          watch.ready = true;
          watch.readyAt = Date.now();
          const { epoch, seq: head } = record(value);
          if (epoch !== undefined) {
            watch.epoch = epoch as string;
            if (!projected.resumed) watch.seq = head as number;
          } else watch.epoch = watch.seq = undefined;
          watch.head = projected.resumed && typeof head === 'number' && (watch.seq ?? 0) < head ? head : undefined;
          if (watch.head === undefined) watch.guarded = undefined;
          publish(watch.epoch === undefined ? projected : { ...projected, resumable: true });
          if (projected.resumed) for (const dialog of watch.dialogs.values()) this.publishDialog(watch, dialog, publish);
          return;
        }
        if (!watch.ready) return;
        if (projected) {
          if (projected.type === 'dialog') {
            watch.dialogs.set(projected.dialog.id, projected.dialog);
            const unlocksNow = watch.head !== undefined && (watch.seq ?? 0) >= watch.head
              && Boolean(watch.guarded?.has(projected.dialog.id));
            if (!unlocksNow) this.publishDialog(watch, projected.dialog, publish);
          } else {
            if (projected.type === 'dialog-closed') {
              watch.dialogs.delete(projected.id);
              watch.attempted.delete(projected.id);
              watch.guarded?.delete(projected.id);
            }
            publish(projected);
          }
        }
        if (watch.head !== undefined && (watch.seq ?? 0) >= watch.head) {
          watch.head = undefined;
          const guarded = watch.guarded;
          watch.guarded = undefined;
          for (const id of guarded ?? []) {
            const dialog = watch.dialogs.get(id);
            if (dialog && !watch.attempted.has(id)) this.publishDialog(watch, dialog, publish);
          }
        }
      },
    };
  }
}
