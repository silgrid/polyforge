import { useLayoutEffect, useMemo } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { FileLinkProvider } from '../kit/FileLinks.tsx';
import { MessageLocks, MessageRow, StreamingMessage } from './SessionMessage.tsx';
import { TurnRail } from './TurnRail.tsx';
import { WorkingLine } from './TurnActivity.tsx';
import { HistoryFailure, HistorySkeleton } from './HistorySkeleton.tsx';
import { AgentDetailContext, runningCall, SessionTools } from './SessionTools.tsx';
import { HistoryImageSession } from './HistoryImages.tsx';
import { noSteering, SessionRunningDetail } from './SessionRunningDetail.tsx';
import { WorktreeActionsContext } from './SubagentWorktree.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import type { useSessionPane } from './useSessionPane.tsx';

import { readingPositions, readPosition } from './useSessionPane.tsx';

/** `end`: what the host page adds after the last message; it scrolls with the transcript. */
export function SessionList({ state, end }: { state: ReturnType<typeof useSessionPane>; end?: ReactNode }) {
  const { transport, session, id, key, cached, history, readFailure, live, arrivals, reply, activity,
    waitingSince, replying, tools, status, loading, paging, pending, paused, setDetail, backgroundAgents, openAgent,
    reveal, setReveal, locateCard, worktreeActions, setError, fileLinks, turnFailed, refreshing, distant, unseen, setOlderSentinel, api,
    thread, phone, turnPrefix, rail, trackTurn, seeking, positionKey, restoring, follow, scrolled, savePosition, followReply, runtimeModel, ticketInputs, members,
    relayRefusal, relay, historyPull, historyPullUp, historyConnecting, retryHistory, streamed, speaking, measureDistance,
    jumpToLatest, messages, pendingMessage, working, turns, detailCard, shownDetail, messageLocks, renderMessage,
    pendingLine, renderHead, goToTurn } = state;
  const streamedRow = useMemo(() => streamed ? <StreamingMessage key="streamed" reply={reply} sessionId={id} onError={setError} onGrow={followReply} />
    : undefined, [followReply, id, reply, setError, streamed]);
  const ended = Boolean(end) && (!loading || Boolean(cached));
  const note = refreshing || historyConnecting ? 1 : historyPullUp.pull;
  // It appeared under a reader at the bottom, who stays there; one reading higher up is left where they are.
  useLayoutEffect(() => {
    if (ended && thread.current && follow.current && !restoring.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [ended]);
  // The phone's note takes its room from the thread: a reader at the bottom stays there at once. Waiting for the size
  // observer would let the next touch find the thread off its bottom and drop the pull.
  useLayoutEffect(() => {
    if (phone && thread.current && follow.current && !restoring.current) thread.current.scrollTop = thread.current.scrollHeight;
  }, [phone, note]);
  return <div className="session-transcript-frame">
      <div className="session-thread-slide" data-slide="list"><section ref={thread} className="session-thread" aria-label="会话历史" {...(phone ? historyPullUp.handlers : historyPull.handlers)} onScroll={event => {
        const el = event.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        const moved = el.scrollTop !== scrolled.current;
        scrolled.current = el.scrollTop;
        measureDistance(el);
        if (restoring.current) return;
        cancelAnimationFrame(savePosition.current);
        savePosition.current = requestAnimationFrame(() => {
          if (!loading) readingPositions.set(positionKey, readPosition(el, follow.current));
          if (moved) trackTurn.current?.();
        });
      }} onKeyDown={event => {
        // Esc from a focused turn target returns to its marker in the rail.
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
            ? <button ref={setOlderSentinel} className="session-plain session-older" type="button" disabled={paging}
              onClick={() => void api.current?.older()}>{paging ? '正在读取更早记录…' : '加载更早记录'}</button>
            : <p className="history-note">仅显示最近历史，更早记录暂不可见。</p>)}
          {readFailure !== undefined ? <HistoryFailure reason={readFailure} onRetry={retryHistory} />
            : loading && !cached ? <HistorySkeleton />
            : loading ? null
            // Without a message a wake is one line, which says what is there.
            : !messages.length && !streamed && !history.wake && !history.notices?.some(notice => notice.source !== 'compaction' && notice.source !== 'error')
              && (history.tools.length || history.hasMore
                ? <p className="history-note">暂无文本消息</p>
                : <p className="session-empty-note">开启一段新对话。</p>)}
          <AgentDetailContext.Provider value={openAgent}>
          <WorktreeActionsContext.Provider value={state.record ? undefined : worktreeActions}>
          <MessageLocks.Provider value={messageLocks}>
          <FileLinkProvider value={fileLinks.open}>
          <HistoryImageSession.Provider value={id}>
          <SessionTools runs={tools} history={history} live={live} arrivals={arrivals.current} renderMessage={renderMessage} renderHead={renderHead}
            replying={replying} speaking={speaking}
            streamed={streamedRow}
            // A prompt the Harness has not echoed yet stands after the transcript: the at-work line goes under it.
            runtimeModel={runtimeModel} working={working && !pending} activity={pending ? undefined : activity} waitingSince={waitingSince}
            running={status.running || Boolean(streamed) || replying} interrupted={paused || turnFailed} foldKey={positionKey} reveal={reveal?.key}
            background={backgroundAgents} onLocate={locateCard} />
          {pending && <MessageRow key={`pending-${pending.requestId}`} value={pendingMessage} named={ticketInputs} sessionId={id} onError={setError}
            pending={{ phase: pending.phase, images: pending.images, status: pendingLine(pending) }} />}
          {pending?.phase === 'sent' && <WorkingLine activity={activity} working waitingSince={waitingSince}
            call={runningCall(tools)} replying={speaking} />}
          </HistoryImageSession.Provider>
          </FileLinkProvider>
          </MessageLocks.Provider>
          </WorktreeActionsContext.Provider>
          </AgentDetailContext.Provider>
          {ended && <div className="session-transcript-end">{end}</div>}
        </div>
      </section>
      {phone && <div className="shell-pull" data-edge="bottom" aria-hidden="true" data-refreshing={refreshing || historyConnecting || undefined}
        style={{ '--pull': note } as CSSProperties}>
        <small>{refreshing ? '正在刷新…' : historyConnecting ? '连接中…' : historyPullUp.pull >= 1 ? '松开刷新' : '继续上拉刷新'}</small><span className="shell-pull-bar" />
      </div>}
      </div>
      <button type="button" className="session-jump-latest" aria-label="回到最新消息" title="回到最新消息" data-shown={distant || undefined} data-slide="button"
        tabIndex={distant ? undefined : -1} aria-description={distant && unseen ? '有新消息' : undefined} onClick={jumpToLatest}>
        <SessionIcon name="output" />{unseen && <span className="session-jump-unseen" aria-hidden="true" />}</button>
      {turns.length > 0 && <TurnRail turns={turns} seeking={seeking} targetPrefix={turnPrefix} rail={rail} thread={thread} follow={follow} track={trackTurn}
        ticketInputs={ticketInputs} members={members} onJump={goToTurn} />}
      {shownDetail && <SessionRunningDetail key={shownDetail.taskId} transport={transport} connectionKey={key} sessionId={id}
        harness={session.harness} readOnly={state.record} task={shownDetail} args={detailCard?.args} result={detailCard?.agent?.result}
        steering={state.composer.steering?.[shownDetail.taskId]} onSteering={update => state.updateComposer(current => ({ ...current,
          steering: { ...current.steering, [shownDetail.taskId]: update(current.steering?.[shownDetail.taskId] ?? noSteering) } }))}
        // A foreground agent's call holds the turn until it ends: the host moves it to the background before a 转话.
        relay={session.harness === 'claude' ? { send: relay, ready: relayRefusal, ...(shownDetail.status === 'running' && detailCard?.agent
          && detailCard.agent.background !== true ? { foreground: true as const } : {}) } : undefined} onClose={() => setDetail(undefined)} onOpenCard={card => { setDetail(undefined); setReveal({ key: card }); }} />}
    </div>;
}
