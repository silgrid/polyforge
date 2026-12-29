import { hostBackgroundFrame, hostBackgroundLost } from '../background-store.ts';
import { connectionLink, type ConnectionLink } from '../connection-status.ts';
import type { WorkstationDebug } from '../page-debug.ts';
import type { PageConnection } from '../requests/page-client.ts';
import { onHostNotice, PageStream, terminalEvent } from './page-stream.ts';
import type { Cursor, Message } from '@polyforge/events';
import { effectiveClaude, jobDispatchChange, randomUuid, record } from '@polyforge/contract';
import type { Action, Config, Connection, Event, EventPacket, Harness, HarnessInstallation, HarnessInstallations, Input, Output, SessionList } from '@polyforge/contract';

const reopenDelays = [1_000, 2_000, 4_000, 8_000, 10_000];
type TopicWatch = {
  listeners: Set<() => void>;
  since?: Cursor;
  channel?: string;
  retry?: ReturnType<typeof setTimeout>;
};
export type ConnectedHost = {
  readonly key: string;
  readonly api: PageConnection;
  harnesses?: readonly HarnessInstallation[];
  stream?: PageStream;
  readonly terminals: Map<string, PageStream>;
  readonly link: ConnectionLink;
  streamDown: boolean;
  reopenAttempt: number;
  reopenTimer?: ReturnType<typeof setTimeout>;
  reopenDueAt?: number;
};
export type HostHooks = {
  opened(host: ConnectedHost, list: SessionList): void;
  closed(): void;
  emit(packet: EventPacket): void;
};

export const hostSwitched = () => new Error('主机连接已切换。');

export type Forward<A extends Action> = {
  run(api: PageConnection, input: Input<A>, signal?: AbortSignal): Promise<Output<A>>;
  session: boolean;
  sameHost: boolean;
};

export const forwards: { [A in Action]?: Forward<A> } = {
  agents: { session: false, sameHost: true, run: api => api.agents() },
  changeAgent: { session: false, sameHost: true, run: (api, { input }) => api.changeAgent(input) },
  jobs: { session: false, sameHost: true, run: api => api.jobs() },
  jobDispatch: { session: false, sameHost: true, run: (api, { wi, profile }) => api.jobDispatch(wi, profile) },
  jobOverride: { session: false, sameHost: true,
    run: async (api, { wi, profile, step, change }) => api.jobOverride(wi, profile, step, jobDispatchChange(change)) },
  workspaces: { session: false, sameHost: true, run: (api, _input, signal) => api.workspaces(signal) },
  registerWorkspace: { session: false, sameHost: true, run: (api, { path }) => api.registerWorkspace(path) },
  deregisterWorkspace: { session: false, sameHost: true, run: (api, { path }) => api.deregisterWorkspace(path) },
  renameWorkspace: { session: false, sameHost: true, run: (api, { path, name }) => api.renameWorkspace(path, name.trim()) },
  setWorkspaceDisabled: { session: false, sameHost: true, run: (api, { path, disabled }) => api.setWorkspaceDisabled(path, disabled) },
  initWorkspace: { session: false, sameHost: true, run: (api, { path, profile }) => api.initWorkspace(path, profile) },
  workspaceProjects: { session: false, sameHost: true, run: (api, { profile }, signal) => api.workspaceProjects(profile, signal) },
  bindWorkspace: { session: false, sameHost: true, run: (api, input) => api.bindWorkspace(input) },
  browseWorkspace: { session: false, sameHost: true, run: (api, { path, hidden }, signal) => api.browseWorkspace(path, hidden, signal) },
  createWorkspaceFolder: { session: false, sameHost: true, run: (api, { parent, name, hidden }) => api.createWorkspaceFolder(parent, name, hidden) },
  renameWorkspaceFolder: { session: false, sameHost: true, run: (api, { path, name, hidden }) => api.renameWorkspaceFolder(path, name, hidden) },
  deleteWorkspaceFolder: { session: false, sameHost: true, run: (api, { path }) => api.deleteWorkspaceFolder(path) },
  history: { session: false, sameHost: false, run: (api, { id, before, tail, from }) => api.history(id, before, tail, from) },
  backgroundOutput: { session: false, sameHost: false, run: (api, { id, taskId, before }) => api.backgroundOutput(id, taskId, before) },
  backgroundTranscript: { session: false, sameHost: false, run: (api, { id, taskId }) => api.backgroundTranscript(id, taskId) },
  stopBackground: { session: true, sameHost: false, run: (api, { id, taskId }) => api.stopBackground(id, taskId) },
  detachAgent: { session: true, sameHost: false, run: (api, { id, taskId }) => api.detachAgent(id, taskId) },
  steerBackground: { session: true, sameHost: false, run: (api, { id, taskId, message }) => api.steerBackground(id, taskId, message.trim()) },
  subagentWorktree: { session: true, sameHost: false, run: (api, { id, taskId }) => api.subagentWorktree(id, taskId) },
  removeSubagentWorktree: { session: true, sameHost: false, run: (api, { id, taskId }) => api.removeSubagentWorktree(id, taskId) },
};

export class HostConnection {
  private active?: ConnectedHost;
  private pending?: PageConnection;
  private readonly topics = new Map<string, TopicWatch>();
  private readonly makeApi: (address: string) => PageConnection;
  private readonly hooks: HostHooks;

  constructor(makeApi: (address: string) => PageConnection, hooks: HostHooks) {
    this.makeApi = makeApi;
    this.hooks = hooks;
  }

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

  debug(): Omit<WorkstationDebug, 'watches'> | undefined {
    const host = this.active;
    return host && { streamDown: host.streamDown, reopenAttempt: host.reopenAttempt, reopenDueAt: host.reopenDueAt ?? null,
      hasStream: Boolean(host.stream), terminals: host.terminals.size };
  }

  close() {
    const { active, pending } = this;
    this.active = this.pending = undefined;
    if (active) {
      for (const watch of this.topics.values()) {
        clearTimeout(watch.retry);
        watch.channel = watch.since = undefined;
      }
      this.hooks.closed();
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

  private async harnessRead(key: string, signal: AbortSignal, send: (api: PageConnection) => Promise<HarnessInstallations>) {
    const host = this.active;
    if (!host || host.key !== key) throw hostSwitched();
    signal.throwIfAborted();
    const result = await send(host.api);
    signal.throwIfAborted();
    if (this.active !== host) throw hostSwitched();
    if (result.kind === 'expired') this.close();
    else host.harnesses = result.harnesses;
    return result;
  }

  async connect(config: Config): Promise<Connection> {
    const api = this.makeApi(config.address);
    this.close();
    this.pending = api;
    try {
      await api.authenticate(config);
      const list = await api.list();
      const snapshot = await api.harnessInstallations(AbortSignal.timeout(15_000)).catch(() => undefined);
      const harnesses = snapshot?.kind === 'snapshot' ? snapshot.harnesses : undefined;
      if (this.pending !== api) throw hostSwitched();
      const key = randomUuid();
      const host: ConnectedHost = { key, api, harnesses, terminals: new Map(),
        link: connectionLink('stream', () => this.reopen(host)), streamDown: false, reopenAttempt: 0 };
      this.active = host;
      this.hooks.opened(host, list);
      if (this.topics.size) this.stream(host);
      return { key, address: api.origin, list, claude: effectiveClaude('unknown', harnesses), harnesses, device: api.device === true };
    } finally {
      if (this.pending === api) this.pending = undefined;
      if (this.active?.api !== api) api.close();
    }
  }

  stream(host: ConnectedHost): PageStream {
    if (!host.stream) {
      const stream: PageStream = new PageStream(host.api, {
        opened: () => {
          if (this.active !== host) return;
          clearTimeout(host.reopenTimer);
          host.streamDown = false;
          host.reopenAttempt = 0;
          host.link.up();
        },
        ended: lost => {
          hostBackgroundLost();
          if (host.stream === stream) host.stream = undefined;
          if (this.active !== host) return;
          if (lost) {
            host.streamDown = true;
            host.link.down(lost);
          }
          if (!host.streamDown || host.stream) return;
          clearTimeout(host.reopenTimer);
          const delay = reopenDelays[Math.min(host.reopenAttempt++, reopenDelays.length - 1)];
          host.reopenDueAt = Date.now() + delay;
          host.reopenTimer = setTimeout(() => this.reopen(host), delay);
        },
      });
      host.stream = stream;
      for (const [topic, watch] of this.topics) this.watchTopic(stream, topic, watch);
    }
    return host.stream;
  }

  private reopen(host: ConnectedHost) {
    clearTimeout(host.reopenTimer);
    if (this.active === host && host.streamDown) this.stream(host);
  }

  async forward<A extends Action>(host: ConnectedHost, row: Forward<A>, input: Input<A>, signal?: AbortSignal) {
    const result = await row.run(host.api, input, signal);
    if (row.sameHost && this.active !== host) throw hostSwitched();
    return result;
  }

  async openTerminal(host: ConnectedHost, input: Input<'openTerminal'>): Promise<void | 'gone'> {
    const { id, path, terminal, cols, rows, attach } = input;
    if (host.terminals.has(terminal)) throw new Error('终端标识无效或已被使用。');
    const stream = this.stream(host);
    const current = () => this.active === host && host.terminals.get(terminal) === stream;
    const publish = (event: Event) => { if (current()) this.hooks.emit({ watch: terminal, event }); };
    host.terminals.set(terminal, stream);
    const request = attach ? { type: 'attach', terminal: attach.terminal, since: attach.since }
      : { type: 'open', ...(id !== undefined && { session: id, ...(path !== undefined && { path }) }), cols, rows };
    try {
      await stream.open('shell', terminal, request, {
        event: value => publish(terminalEvent(value)),
        lost: text => {
          publish({ type: 'lost', text });
          if (current()) host.terminals.delete(terminal);
        },
      });
    } catch (error) {
      if (current()) host.terminals.delete(terminal);
      if (attach && record(record(error).payload).code === 'terminal-gone') return 'gone';
      throw error;
    }
    if (this.active !== host) throw hostSwitched();
  }

  async terminalInput(host: ConnectedHost, input: Input<'terminalInput'>) {
    const stream = host.terminals.get(input.terminal);
    if (!stream) throw new Error('终端已关闭。');
    await stream.command(input.terminal, input.type === 'input' ? { type: 'input', data: input.data }
      : { type: 'resize', cols: input.cols, rows: input.rows });
  }

  closeTerminal(host: ConnectedHost, { terminal, host: hostId }: Input<'closeTerminal'>) {
    const stream = host.terminals.get(terminal);
    if (stream) {
      host.terminals.delete(terminal);
      stream.close(terminal, hostId);
    } else if (hostId) {
      this.stream(host).close(terminal, hostId);
    }
  }
}

onHostNotice(hostBackgroundFrame);
