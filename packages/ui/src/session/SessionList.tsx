import { useCallback, useLayoutEffect, useMemo } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { harnessLabel, readLetter } from '@polyforge/contract';
import type { BackgroundTask, Harness, Message, ModelRef } from '@polyforge/contract';
import { FileLinkProvider } from '../kit/FileLinks.tsx';
import { MessageLocks, MessageRow, StreamingMessage, StreamRate } from './SessionMessage.tsx';
import { TurnRail } from './TurnRail.tsx';
import { WorkingLine } from './TurnActivity.tsx';
import { HistoryFailure, HistorySkeleton } from './HistorySkeleton.tsx';
import { AgentDetailContext, runningCall, SessionTools, StartedContext } from './SessionTools.tsx';
import type { MessageLook } from './SessionTools.tsx';
import { TicketInputRow } from './TicketInput.tsx';
import { LearnedRow } from './LiaisonRows.tsx';
import { pendingStatus } from './pending-send.ts';
import { atWork } from './started-session.ts';
import type { PendingSend } from './pending-send.ts';
import { messageKey } from './reading-position.ts';
import { modelDisplay } from '../models/model-label.ts';
import { quietTimes } from '../kit/session-time.ts';
import { HistoryImageSession } from './HistoryImages.tsx';
import { kindLabel } from './SessionRunningList.tsx';
import { noSteering, SessionRunningDetail } from './SessionRunningDetail.tsx';
import { WorktreeActionsContext } from './SubagentWorktree.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { EmptyState } from '../kit/ui/index.ts';
import type { useSessionPane } from './useSessionPane.tsx';

export function SessionList({ state, end }: { state: ReturnType<typeof useSessionPane>; end?: ReactNode }) {
  const { transport, session, id, key, cached, history, readFailure, live, arrivals, reply, activity,
    waitingSince, replying, tools, status, loading, paging, pending, paused, setDetail, backgroundAgents, openAgent,
    reveal, setReveal, locateCard, worktreeActions, setError, fileLinks, turnFailed, refreshing, scroll,
    phone, positionKey, runtimeModel, ticketInputs, members,
    known, relayRefusal, relay, historyPull, historyPullUp, historyConnecting, retryHistory, streaming, speaking,
    messages, catalogModels, editable, forkable, fork, editing, messageActions, canRefresh, refreshHistory, canRetry, retry, restore, harness, working,
    turns, detailCard, shownDetail, shownStarted, startedSessions, setGiven, onOpenSession, onActivity, messageLocks } = state;
  const panel: BackgroundTask | undefined = shownStarted ? { taskId: shownStarted.row.id, kind: 'agent', label: shownStarted.row.title,
    status: atWork(shownStarted) ? 'running' : shownStarted.state === 'failed' || shownStarted.state === 'stopped' ? shownStarted.state : 'completed', ...(atWork(shownStarted) && { startedAt: shownStarted.since }) } : shownDetail;
  const { thread, rail, distant, unseen, turnPrefix, turnTarget, followReply, stayAtEnd } = scroll;
  const beforeLine = Boolean(detailCard && 'entryId' in detailCard
    && history.entryIds.indexOf(detailCard.entryId) < history.entryIds.findLastIndex(id => id.startsWith('from-')));
  const quiet = useMemo(() => phone ? quietTimes(messages) : undefined, [phone, messages]);
  const pendingText = pending?.text;
  const pendingMessage = useMemo<Message>(() => ({ role: 'user', text: pendingText ?? '' }), [pendingText]);
  const renderMessage = useCallback((message: Message, index: number, { switched, final, overview }: MessageLook) => {
    const key = messageKey(message, index);
    const entryId = message.entryId;
    const user = message.role === 'user' && entryId !== undefined;
    const switchedTo = switched && message.model ? modelDisplay(catalogModels, { id: message.model, provider: message.provider }) : undefined;
    const row = { value: message, messageKey: key, sessionId: id, selected: turnTarget === key, onError: setError, actions: messageActions,
      edit: user && editable ? editing === entryId ? 'editing' as const : 'ready' as const : undefined,
      fork: user && forkable ? fork?.phase === 'submitting' && fork.entryId === entryId ? 'busy' as const : 'ready' as const : undefined };
    const targetId = `${turnPrefix}-${key}`;
    if (overview !== undefined) return <LearnedRow key={key} text={message.text} overview={overview} messageKey={key} targetId={targetId} selected={turnTarget === key} />;
    if (message.role === 'user' && (ticketInputs || readLetter(message.text))) return <TicketInputRow key={key} {...row} ticket={ticketInputs} targetId={targetId} members={members} quietTime={quiet?.has(message)} />;
    return <MessageRow key={key} {...row} switchedName={switchedTo?.name} switchedTitle={switchedTo?.title}
      targetId={message.role === 'user' ? targetId : undefined} final={final} quietTime={quiet?.has(message)} />;
  }, [catalogModels, editable, editing, fork, forkable, id, members, messageActions, quiet, ticketInputs, turnPrefix, turnTarget]);

  function pendingLine(sent: PendingSend) {
    const line = pendingStatus(sent);
    if (!line) return undefined;
    const settled = sent.phase === 'failed' || sent.phase === 'unknown';
    if (settled && sent.tasks) return <div className="session-message-status" role="alert" data-phase="asks">
      <p>换到 {harnessLabel(sent.harness!)} 会停掉这些：</p>
      <ul>{sent.tasks.map((task, at) => <li key={at} title={task.label}>{kindLabel[task.kind]} · {task.label}</li>)}</ul>
      {sent.tasks.some(task => task.kind === 'cron') && <p>定时任务要请 {harnessLabel(sent.harness!)} 重建。</p>}
      <button type="button" className="session-link" disabled={!canRetry} onClick={() => retry(sent.tasks!.map(({ taskId }) => taskId))}>停掉并换</button>
      <button type="button" className="session-link" onClick={() => restore(true)}>先不换</button>
    </div>;
    return <div className="session-message-status" role={line.alert ? 'alert' : 'status'} data-phase={sent.phase}>
      <span>{line.text}</span>
      {sent.phase === 'unknown' && <button type="button" className="session-link" disabled={!canRefresh} onClick={refreshHistory}>刷新核对</button>}
      {sent.phase === 'failed' && <button type="button" className="session-link" disabled={!canRetry} onClick={() => retry()}>重试</button>}
      {settled && <button type="button" className="session-link" onClick={() => restore()}>改后重发</button>}
    </div>;
  }

  const renderHead = useCallback((model?: ModelRef, streaming = false, before?: Harness) => {
    const shown = model && modelDisplay(catalogModels, model);
    return <div className="session-turn-head">
      <h2>{before ? before === 'pi' ? 'pi' : harnessLabel(before) : harness}{shown && <span className="session-model-name" title={shown.title}>/{shown.name}</span>}</h2>
      {streaming && <StreamRate reply={reply} activity={activity} />}
    </div>;
  }, [activity, catalogModels, harness, reply]);
  const streamedRow = useMemo(() => streaming ? <StreamingMessage key="streamed" reply={reply} sessionId={id} onError={setError} onGrow={followReply} />
    : undefined, [followReply, id, reply, setError, streaming]);
  const ended = Boolean(end) && (!loading || Boolean(cached));
  const note = refreshing || historyConnecting ? 1 : historyPullUp.pull;
  useLayoutEffect(() => {
    if (ended) stayAtEnd();
  }, [ended]);
  useLayoutEffect(() => {
    if (phone) stayAtEnd();
  }, [phone, note]);
  return <div className="session-transcript-frame">
      <div className="session-thread-slide" data-slide="list"><section ref={thread} className="session-thread" aria-label="会话历史" {...(phone ? historyPullUp.handlers : historyPull.handlers)} onScroll={event => scroll.onScroll(event.currentTarget)} onKeyDown={event => {
        const target = event.target;
        if (event.key !== 'Escape' || !(target instanceof HTMLElement) || !target.id || !target.matches('.session-message')) return;
        const marker = rail.current?.querySelector<HTMLButtonElement>(`button[aria-controls="${CSS.escape(target.id)}"]`);
        if (!marker) return;
        event.preventDefault();
        marker.focus();
      }}>
        {!phone && <div className="shell-pull" aria-hidden="true" data-refreshing={refreshing || undefined}
          style={{ '--pull': refreshing ? 1 : historyPull.pull } as CSSProperties}>
          <span className="shell-pull-bar" /><small>{refreshing ? '正在刷新…' : '继续下拉刷新'}</small>
        </div>}
        <span className="session-sr-only" role="status">{refreshing ? '正在刷新历史' : historyConnecting ? '正在连接会话' : ''}</span>
        <div className="session-transcript" data-ticket={ticketInputs || undefined}>
          {history.hasMore && (history.before
            ? <button ref={scroll.setOlderSentinel} className="session-plain session-older" type="button" disabled={paging}
              onClick={() => void scroll.readOlder()}>{paging ? '正在读取更早记录…' : '加载更早记录'}</button>
            : <p className="history-note">仅显示最近历史，更早记录暂不可见。</p>)}
          {readFailure !== undefined ? <HistoryFailure reason={readFailure} onRetry={retryHistory} />
            : loading && !cached ? <HistorySkeleton />
            : loading || pending ? null
            : !messages.length && !streaming && !history.wake && !history.notices?.some(notice => notice.source !== 'compaction' && notice.source !== 'error')
              && (history.tools.length || history.hasMore
                ? <p className="history-note">暂无文本消息</p>
                : <EmptyState className="session-empty-note" icon={<SessionIcon name="prompt" />}>开启一段新对话。</EmptyState>)}
          <StartedContext.Provider value={startedSessions}>
          <AgentDetailContext.Provider value={openAgent}>
          <WorktreeActionsContext.Provider value={state.record ? undefined : worktreeActions}>
          <MessageLocks.Provider value={messageLocks}>
          <FileLinkProvider value={fileLinks.open}>
          <HistoryImageSession.Provider value={id}>
          <SessionTools runs={tools} history={history} live={live} arrivals={arrivals.current.of} renderMessage={renderMessage} renderHead={renderHead}
            replying={replying} speaking={speaking}
            streamed={streamedRow}
            runtimeModel={runtimeModel} working={working && !pending} activity={pending ? undefined : activity} waitingSince={waitingSince}
            running={status.running || streaming || replying} interrupted={paused || turnFailed} foldKey={positionKey} reveal={reveal?.key}
            background={backgroundAgents} harness={known} onLocate={locateCard} />
          {pending && <MessageRow key={`pending-${pending.requestId}`} value={pendingMessage} named={ticketInputs} sessionId={id} onError={setError}
            pending={{ phase: pending.phase, images: pending.images, status: pendingLine(pending) }} />}
          {pending?.phase === 'sent' && <WorkingLine activity={activity} working waitingSince={waitingSince}
            call={runningCall(tools)} replying={speaking} />}
          </HistoryImageSession.Provider>
          </FileLinkProvider>
          </MessageLocks.Provider>
          </WorktreeActionsContext.Provider>
          </AgentDetailContext.Provider>
          </StartedContext.Provider>
          {ended && <div className="session-transcript-end">{end}</div>}
        </div>
      </section>
      {phone && <div className="shell-pull" data-edge="bottom" aria-hidden="true" data-refreshing={refreshing || historyConnecting || undefined}
        style={{ '--pull': note } as CSSProperties}>
        <small>{refreshing ? '正在刷新…' : historyConnecting ? '连接中…' : historyPullUp.pull >= 1 ? '松开刷新' : '继续上拉刷新'}</small><span className="shell-pull-bar" />
      </div>}
      </div>
      <button type="button" className="session-jump-latest" aria-label="回到最新消息" title="回到最新消息" data-shown={distant || undefined} data-slide="button"
        tabIndex={distant ? undefined : -1} aria-description={distant && unseen ? '有新消息' : undefined} onClick={scroll.jumpToLatest}>
        <SessionIcon name="output" />{unseen && <span className="session-jump-unseen" aria-hidden="true" />}</button>
      {turns.length > 0 && <TurnRail turns={turns} seeking={scroll.seeking} targetPrefix={turnPrefix} rail={rail} thread={thread} follow={scroll.follow} track={scroll.trackTurn}
        ticketInputs={ticketInputs} members={members} onJump={scroll.goToTurn} />}
      {panel && <SessionRunningDetail catalogModels={catalogModels} key={panel.taskId} transport={transport} connectionKey={key} sessionId={id}
        harness={detailCard?.harness ?? known} readOnly={state.record || beforeLine} task={panel} args={shownStarted ? undefined : detailCard?.args} result={detailCard?.agent?.result}
        steering={state.composer.steering?.[panel.taskId]} onSteering={update => state.updateComposer(current => ({ ...current,
          steering: { ...current.steering, [panel.taskId]: update(current.steering?.[panel.taskId] ?? noSteering) } }))}
        {...shownStarted && { started: shownStarted, onActivity, ...(onOpenSession && { onOpenSession: () => { setGiven(undefined); onOpenSession(shownStarted.row); } }) }}
        relay={session.harness === 'claude' ? { send: relay, ready: relayRefusal, ...(panel.status === 'running' && detailCard?.agent
          && detailCard.agent.background !== true ? { foreground: true as const } : {}) } : undefined} onClose={() => { setDetail(undefined); setGiven(undefined); }}
        onOpenCard={card => { setDetail(undefined); setReveal({ key: card }); }} />}
    </div>;
}
