import type { RefObject } from 'react';
import { errorText, HostRefused } from '@polyforge/contract';
import type { Answer, EventPacket, History, Lease, ReplyStamp, Transport } from '@polyforge/contract';
import { connectionSnapshot, subscribeConnection } from '../../kit/connection-status.ts';
import { connectionLost, onLoginRenewed } from '../../kit/host-login.ts';
import { call } from '../../kit/transport.ts';
import type { ComposerState } from '../composer-state.ts';
import type { PendingSend } from '../pending-send.ts';
import type { SessionPanelProps } from '../session-panel-props.ts';
import type { OpenDialog } from '../SessionDialog.tsx';
import type { Blocks, StreamedReply } from '../SessionMessage.tsx';
import type { ToolRuns } from '../tool-runs.ts';
import type { TurnActivity } from '../TurnActivity.tsx';
import type { OlderPage } from '../useThreadScroll.ts';
import { createHistory } from './history.ts';
import type { Arrivals } from './history.ts';
import { createSending } from './sending.ts';
import type { PaneView } from './view.ts';
import { createWatch, watched } from './watch.ts';

const idle: Lease = { running: false, awaiting: false };
export const emptyQueue = { steeringCount: 0, followUpCount: 0, steering: [] as string[], followUp: [] as string[] };

export type SessionLink = {
  flush: () => Promise<void>;
  summary: (requestId: string) => Promise<string | undefined>;
  placed: (pending: PendingSend | undefined) => void;
  freed: () => void;
  idle: () => boolean;
  stop: () => Promise<'requested' | 'idle'>;
  resume: () => Promise<void>;
  wentOn: () => Promise<void>;
  listChanged: () => Promise<void>;
  reloaded: () => Promise<void>;
  refresh: () => Promise<boolean>;
  older: (from?: string) => Promise<OlderPage>;
  answer: (request: OpenDialog, answer: Answer) => Promise<void>;
  dispose: () => void;
};

export function openLink({ transport, address, record, returns, unavailable, cached, reply, activity, pendingNow, composerUpdate, notify, toolRuns, arrivals,
  keepPlace, view }: {
  transport: Transport; address: { key: string; id: string };
  record: boolean;
  returns: boolean;
  unavailable: boolean;
  cached?: History; reply: StreamedReply; activity: TurnActivity;
  pendingNow: RefObject<PendingSend | undefined>;
  composerUpdate: RefObject<(update: (current: ComposerState) => ComposerState) => void>;
  notify: RefObject<Pick<SessionPanelProps, 'onSettled' | 'onActivity' | 'onToolEnd' | 'onSwitched'>>;
  toolRuns: RefObject<ToolRuns>;
  arrivals: RefObject<Arrivals>;
  keepPlace: () => void;
  view: PaneView;
}): SessionLink {
  let current = idle;
  let serial = 0;
  let lastSync = 0;
  let recordEnded = false;
  let leased = false;
  let refusal = '';
  let changedInOutage = false;
  const scope = { transport, address, view, closed: false };
  const showError = (failure: unknown) => { if (!scope.closed && !connectionLost(failure)) view.setError(errorText(failure)); };
  const setBlocks = (next: Blocks | ((blocks: Blocks) => Blocks), stamp?: ReplyStamp, thoughts?: Blocks) => {
    view.setStreaming(reply.update(next, stamp, thoughts));
    view.setSpeaking(reply.text !== '');
  };
  const history = createHistory(scope, { cached, arrivals, toolRuns, keepPlace,
    running: () => current.running,
    clearReply: () => setBlocks({}),
    onRead(value) {
      sending.heard(value);
      void sending.flush();
    },
    onFailure: outageOrError });
  const watch = createWatch(scope, {
    onLost(kept) {
      history.lost();
      view.setDialogs([]);
      if (!kept) view.dispatchTools({ type: 'stream-gap' });
    },
    onCaughtUp() {
      changedInOutage = false;
      view.setError('');
      void sync(false);
    },
    async restore(replaced) {
      if (!replaced) history.outdated();
      // The lease first: the history read then knows whether the turn ended.
      const lease = await sync(false, true);
      if (!lease || !await history.read(true) || scope.closed) return;
      view.setError('');
      return lease;
    },
    poll,
    queued: () => sending.queued,
    flush: () => {
      void sending.flush();
      if (!changedInOutage || watch.down) return;
      changedInOutage = false;
      void wentOn();
    },
  });
  const sending = createSending(scope, { pendingNow, composerUpdate, notify, activity, unavailable, returns, watch, history,
    session: { get lease() { return current; }, get known() { return leased; } },
    readStatus: () => void sync(false) });

  function outageOrError(failure: unknown, recovering: boolean) {
    if (!recovering) showError(failure);
    else if (watch.down && !scope.closed) view.setStreamError(errorText(failure));
  }

  function report(value: Lease) {
    leased = true;
    if (value.running && !current.running) view.setTurnFailed(false);
    const changed = value.running !== current.running || value.awaiting !== current.awaiting;
    current = value;
    if (changed) notify.current.onActivity?.();
    view.setStatus(value);
    view.setLeaseKnown(true);
    if (value.running) view.setPaused(false);
    else {
      view.dispatchTools({ type: 'turn-end' });
      view.setStopPending(false);
      view.setStopOverdue(false);
    }
  }

  function refused(text: string) {
    watch.cleared();
    view.setError(refusal = text);
    sending.refused(text);
  }

  function syncDue() {
    if (refusal) return Date.now() - lastSync >= 30_000;
    return Date.now() - lastSync >= (current.running || (record && !recordEnded) ? 2_500
      : sending.waiting ? (sending.due ? 0 : 2_500) : sending.queued ? 2_500 : 30_000);
  }

  function poll() { if (syncDue()) void sync(); }

  async function sync(attach = true, recovering = false) {
    if (scope.closed || unavailable || (!recovering && watch.down)) return;
    lastSync = Date.now();
    const revision = ++serial;
    try {
      const value = await call(transport, 'status', address);
      if (scope.closed || serial !== revision) return;
      if (refusal) {
        const said = refusal;
        refusal = '';
        view.setError(now => now === said ? '' : now);
        void history.read();
      }
      const finished = current.running && !value.running;
      report(value);
      if (value.contextUsage) view.setUsage(value.contextUsage);
      sending.status(value);
      if (record && (finished || watch.token && !watched(value))) { recordEnded = true; watch.detach(); }
      if (finished && !recovering) {
        sending.modelHeard();
        history.outdated();
        void history.read();
      }
      if (watched(value) && attach && !history.opening && !watch.token && !watch.down
        && (!watch.stopped || value.running || value.awaiting)) {
        void watch.open().catch(() => undefined);
      }
      if (!recovering && (!sending.waiting || sending.due)) void sending.flush();
      return value;
    } catch (failure) {
      if (scope.closed || serial !== revision) return;
      if (failure instanceof HostRefused) refused(errorText(failure));
      else if (attach && !watch.down) watch.failed(errorText(failure));
      else outageOrError(failure, recovering);
    }
  }

  /** The host went on by itself, and may have ended already: the status first, then what was said. */
  async function wentOn() {
    await sync();
    if (!scope.closed) await history.read();
  }

  async function listChanged() {
    changedInOutage = watch.down;
    if (watch.down || watch.token) return;
    await sync();
    if (!scope.closed && !current.running) await history.read();
  }

  function stopped() {
    view.dispatchTools({ type: 'turn-end' });
    view.setPaused(true);
    if (!current.awaiting) watch.stop();
  }

  function receive({ watch: token, event }: EventPacket) {
    if (scope.closed || token !== watch.token) return;
    switch (event.type) {
      case 'connected': {
        if (!event.resumed) sending.missed();
        const gap = watch.connected(event);
        if (!event.resumed) activity.clear();
        history.connected(Boolean(event.resumed));
        if (event.resumed) {
          watch.ready(true);
          void sending.flush();
          break;
        }
        if (gap) {
          view.dispatchTools({ type: 'stream-gap' });
          history.outdated();
          if (!event.running) {
            ++serial;
            report({ ...current, running: false });
            void history.read();
          }
        }
        if (event.running) {
          view.dispatchTools({ type: 'stream-running' });
          ++serial;
          report({ ...current, running: true });
          void history.read();
        } else if (watch.recovering) void sync(false, true);
        view.setDialogs([]);
        watch.ready(false);
        void sending.flush();
        break;
      }
      case 'background': {
        const { task } = event;
        view.setDetail(open => open?.taskId === task.taskId ? task : open);
        break;
      }
      case 'dialog':
        sending.modelHeard();
        view.setDialogs(items => [...items.filter(item => item.dialog.id !== event.dialog.id), { dialog: event.dialog, watch: token, attempted: event.attempted }]);
        void sync(false);
        break;
      case 'dialog-closed':
        view.setDialogs(items => items.filter(item => item.dialog.id !== event.id));
        void sync(false);
        break;
      case 'compaction-end':
        view.setStopPending(false);
        view.setStopOverdue(false);
        if (event.aborted) stopped();
        void sync(false);
        break;
      case 'started':
        sending.started();
        view.setTurnFailed(false);
        activity.restart();
        view.dispatchTools({ type: 'turn-start' });
        ++serial;
        report({ running: true, awaiting: false });
        void sync(false);
        void history.read();
        break;
      case 'retry': activity.retrying(event); break;
      case 'retry-end': activity.retrying(undefined); break;
      case 'snapshot':
        history.written(true);
        if (Object.values(event.blocks).some(Boolean) || Object.values(event.thinking ?? {}).some(Boolean)) sending.modelHeard();
        setBlocks(event.blocks, event.reply, event.thinking);
        break;
      case 'thinking-delta':
        sending.modelHeard();
        view.setStreaming(reply.think(event.index, event.text));
        break;
      case 'delta':
        sending.modelHeard();
        setBlocks(parts => ({ ...parts, [event.index]: (parts[event.index] ?? '') + event.text }));
        break;
      case 'text-end': setBlocks(parts => ({ ...parts, [event.index]: event.text })); break;
      case 'activity':
        sending.modelHeard();
        activity.set(event);
        break;
      case 'activity-end': activity.end(event.index); break;
      case 'message':
        if (event.message.role === 'assistant') {
          sending.modelHeard();
          history.written();
          setBlocks({});
        }
        history.add(event.message);
        sending.message(event.message);
        break;
      case 'noted': void history.read(); break;
      case 'tool': {
        if (event.phase !== 'agent') sending.modelHeard();
        if (event.phase === 'start') activity.endCall(event.toolCallId);
        history.tool(event);
        if (event.phase === 'end') {
          notify.current.onToolEnd?.({ toolCallId: event.toolCallId, toolName: event.toolName, isError: Boolean(event.isError),
            ...(event.output !== undefined ? { output: event.output } : {}) });
        }
        break;
      }
      case 'queue':
        view.setQueue({ steeringCount: event.steeringCount, followUpCount: event.followUpCount, steering: event.steering ?? [], followUp: event.followUp ?? [] });
        break;
      case 'usage': view.setUsage(event.usage); break;
      case 'settled':
        sending.settled(event.aborted);
        view.setQueue(emptyQueue);
        activity.clear();
        view.dispatchTools({ type: 'turn-end' });
        view.setStopPending(false);
        view.setStopOverdue(false);
        if (event.aborted) stopped();
        setBlocks({});
        void sync(event.aborted);
        void history.read();
        notify.current.onSettled?.();
        break;
      case 'notice':
        sending.notice(event.text);
        if (!event.recorded) view.setError(event.text);
        if (current.running && !event.ongoing) view.setTurnFailed(true);
        break;
      case 'lost':
        if (record && event.notRunning) {
          watch.detach(true);
          void history.read();
          break;
        }
        activity.clear();
        watch.failed(event.text, event.refused);
        break;
    }
  }

  const unsubscribe = transport.onEvent(receive);
  const unsubscribeQueue = subscribeConnection(() => {
    if (connectionSnapshot().down) return;
    if (history.stale && !watch.down && !watch.recovering) void history.read();
    void sending.flush();
  });
  const unsubscribeLogin = onLoginRenewed(() => { if (refusal) void sync(); });
  const opened = sync();
  void history.read().then(async () => {
    const value = await opened;
    if (scope.closed || history.opening) return;
    if (value && watched(value) && !watch.token && !watch.down && (!watch.stopped || value.running || value.awaiting)) {
      void watch.open().catch(() => undefined);
    }
    void sending.flush();
  });
  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') poll();
  }, 2_500);

  return {
    flush: sending.flush,
    summary: sending.summary,
    placed: sending.placed,
    freed() {
      if (watch.token) void sending.flush();
      else if (!history.opening) void sync();
    },
    async stop() {
      if (sending.takeBackUnsentSwitch()) return 'idle';
      try { return await call(transport, 'stop', address); }
      finally { if (!scope.closed) void sync(false); }
    },
    async resume() {
      if (scope.closed) return;
      await watch.open();
      if (scope.closed || !watch.token) throw new Error('会话已切换或断开。');
      try { await call(transport, 'resume', { ...address, watch: watch.token }); }
      finally { if (!scope.closed) void sync(false); }
    },
    wentOn,
    listChanged,
    async reloaded() {
      await watch.open().catch(() => undefined);
      if (!scope.closed) await history.read();
    },
    async refresh() {
      view.setError('');
      const { down } = watch;
      const back = await watch.retry();
      if (down) return back;
      const loaded = await history.read();
      return Boolean(await sync()) && loaded && back;
    },
    idle: () => !current.running && !current.awaiting,
    older: history.older,
    async answer(request, answer) {
      await call(transport, 'answer', { ...address, watch: request.watch, requestId: request.dialog.id, answer });
    },
    dispose() {
      scope.closed = true;
      clearInterval(timer);
      unsubscribeQueue();
      unsubscribeLogin();
      unsubscribe();
      sending.dispose();
      watch.dispose();
    },
  };
}
