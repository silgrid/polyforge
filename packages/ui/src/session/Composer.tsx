import type { FormEvent } from 'react';
import { AwaitedLetters } from './AwaitedLetters.tsx';
import { SessionAttachments } from './SessionAttachments.tsx';
import { ContextMeter } from './SessionContextMeter.tsx';
import { HandoverDialog, HandoverPopover } from './Handover.tsx';
import { DialogCard } from './SessionDialog.tsx';
import { SessionPermissionPicker } from './SessionPermissions.tsx';
import { SessionBackground, SessionState } from './SessionRunningList.tsx';
import { SessionPopover } from './SessionPopover.tsx';
import { runningWork } from './session-running.ts';
import { call } from '../kit/transport.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { ModelControls } from '../models/model-controls.tsx';
import { SendQueueList } from './SendQueueList.tsx';
import type { useSessionPane } from './useSessionPane.tsx';

import type { Message, History } from '@polyforge/contract';
import { continuation, excerpt, messageLimit } from './composer-state.ts';
import { pastedFiles } from '../kit/image-attachments.ts';
import { type PanelProps, type SessionLocation, forkUnknownText } from './session-panel-props.ts';
import { sentAttachments } from '../kit/session-upload.ts';
import { ownWords, readQuoted } from './quoted-message.ts';
import { QuotedCard } from './QuotedCard.tsx';

type Pane = ReturnType<typeof useSessionPane>;

export function Composer({ state: pane, panel: { transport, connection, onActivity, onOpenSession } }: { state: Pane; panel: PanelProps }) {
  const { session, updateComposer, onForgetFork, location, harnessChoice, onManageConnections, readOnly, record,
    showLocation, unavailable, history, tools, status, loading, ready, letter, letterCount, attachments, references, mentions, attaching, editing,
    pending, sending, stopPending, stopOverdue, dialogs, tasks, setDetail, reveal, setReveal, error, fileLinks, usage, input,
    summaryId, summaryToggle, summaryOpen, setSummaryOpen, feedback, sessionOptions, noModels, permissions, queuedMessages,
    queuePanel, offline, canOperate, submit, dropQueued, retryQueued, cancelEdit, addAttachments, stop, canRefresh,
    refreshHistory, answer, messages, harness, state, needsConfirmation, summaryRefusal, summarize, forkPhase, showStop, stopDisabled,
    elsewhere, place, unstarted, composerOpen, composerForm, menus, removeReference, removeMention, removeLetter, landmark, started, handover } = pane;
  const actions = <SendActions pane={pane} />;
  const embedded = landmark !== 'main' || record;
  const onGone = () => (input.current ?? summaryToggle.current ?? pane.scroll.thread.current?.closest('dialog'))?.focus({ preventScroll: true });
  const background = <SessionBackground items={runningWork(tools, history.tools, tasks)} started={started} onOpenSession={onOpenSession}
    onStopSession={async ({ id }) => { await call(transport, 'stop', { key: connection.key, id }); onActivity?.(); }} onOpen={key => { setDetail(undefined); setReveal({ key }); }}
    reveal={reveal} asked={dialogs.at(-1)?.dialog.id} onDetail={taskId => setDetail(tasks.find(task => task.taskId === taskId))} onGone={onGone} />;
  if (record) return <div className="session-dock"><div className="session-dock-column">
    <div className="session-notices">{error && <p className="session-notice" role="alert">{error}</p>}</div>
    <div className="session-meta">
      <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>
      <ContextMeter usage={usage} harness={session.harness} showUnknown />
      <SessionState word="只读" />
      {background}
    </div>
  </div></div>;
  return <div className="session-dock" data-slide="input"><div className="session-dock-column">
      <div className="session-notices">
        <SendQueueList ref={queuePanel} entries={queuedMessages} elsewhere={elsewhere} canRefresh={canRefresh}
          context={{ running: status.running, awaiting: status.awaiting, offline,
            blocked: pending?.phase === 'sending' ? 'sending' : pending && pending.phase !== 'sent' ? 'needs-user' : undefined }}
          onCancel={entry => dropQueued(entry, false)} onRecall={entry => dropQueued(entry, true)} onRetry={retryQueued}
          onCheck={refreshHistory} />
        {error && <p className="session-notice" role="alert">{error}</p>}
        {fileLinks.notice}
        {sessionOptions.error && <p className="session-notice" role="alert">{sessionOptions.error}</p>}
        {forkPhase === 'submitting' && <p className="session-notice" role="status">正在创建新会话…</p>}
        {forkPhase === 'unknown' && <div className="session-notice session-notice-action" role="alert">{forkUnknownText}
          {onForgetFork && <button type="button" className="session-link" onClick={onForgetFork}>已核对</button>}</div>}
        {editing && !session.archived && <div className="session-notice session-notice-action" role="status">从此处编辑：发送后替换这条消息及之后的对话。
          <button type="button" className="session-link" disabled={sending} onClick={cancelEdit}>取消编辑</button></div>}
        {stopPending && status.running && <p className="session-notice" role="status">已发起停止，等待主机确认。</p>}
        {stopOverdue && status.running && <p className="session-notice" role="status">主机尚未确认停止，会话仍在运行。</p>}
        {dialogs.map(request => <DialogCard key={`${request.watch}:${request.dialog.id}`} request={request} onAnswer={value => answer(request, value)} />)}
        {status.awaiting && !dialogs.length && <p className="session-notice" role="status">正在等待输入请求；未显示时可在此停止。</p>}
        {unavailable && <p className="muted">{unavailable}</p>}
        {session.archived && (readOnly ? <div className="session-notice session-notice-action" role="note">
          工作空间「{readOnly.workspace}」{readOnly.removedWorkspaceLabel}，此会话只读：可以查看、复制消息，或另起新会话继续。
          {readOnly.onContinue && <button type="button" className="session-link" disabled={loading}
            onClick={() => readOnly.onContinue!(continuation(session, readOnly.workspace, readOnly.removedWorkspaceLabel, messages))}>另起新会话继续</button>}
        </div> : <p className="muted">已归档会话不可发送消息。</p>)}
      </div>
      <div className="session-meta" data-place={showLocation || undefined}>
        {showLocation ? <span className="session-location">
          <SessionIcon name="computer" />
          <span title={place.title}>{place.text}</span>
          <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>
        </span> : <span className="session-sr-only">{ready ? '实时事件已连接' : '主机 API'}</span>}
        <SessionState word={unavailable ? '只读' : needsConfirmation ? '待你确认' : state} />
        <AwaitedLetters session={session.id} sessions={connection.list.sessions} running={status.running} onGone={onGone} />
        {background}
        {needsConfirmation && showStop && !session.archived && stopButton(pane, false)}
        <button ref={summaryToggle} className="session-plain" type="button" aria-expanded={summaryOpen} aria-controls={summaryId}
          onClick={() => setSummaryOpen(open => !open)}>{summaryOpen ? '收起总结' : '总结'}</button>
        {feedback && <FeedbackAction feedback={feedback} workspace={session.workspace ?? undefined}
          refusal={summaryRefusal} summarize={summarize} />}
        {handover && <HandoverPopover handover={handover} onGone={onGone} />}
      </div>
      <SessionSummary id={summaryId} open={summaryOpen} messages={messages} history={history} cwd={session.cwd} location={location} />
      {composerOpen && <form ref={composerForm} className="session-composer" data-running={status.running && !needsConfirmation || undefined}
        data-harness={session.harness}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit(status.running ? 'steer' : undefined);
        }} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === 'Escape' && status.running && !stopDisabled && !status.awaiting && !dialogs.length) {
            event.preventDefault();
            void stop();
          }
        }}>
        {session.archived ? <div className="session-composer-box"><div className="session-input-row">{actions}</div></div> : <>
          {menus.menu}
          <SessionAttachments value={attachments} disabled={attaching} busy={attaching}
            onAdd={files => void addAttachments(files)}
            onRemove={index => updateComposer(current => ({ ...current, attachments: current.attachments.filter((_, position) => position !== index) }))}
            field={<MessageBox pane={pane} />} actions={actions} tools={<>
              <ModelControls options={sessionOptions} harness={harness} harnessId={session.harness} onManageConnections={onManageConnections}
                harnessChoice={unstarted ? harnessChoice : undefined}
                disabled={!canOperate || forkPhase === 'submitting' || Boolean(sessionOptions.value?.locked)} />
              {session.kind !== 'workflow' && <SessionPermissionPicker permissions={permissions} harness={harness} running={status.running}
                blocked={!canOperate || forkPhase === 'submitting'} />}
              <ContextMeter usage={usage} harness={session.harness} showUnknown={embedded} age={session.age} handover={handover} />
            </>}>
            {letter && <QuotedCard key={letter} quoted={readQuoted(letter)!} count={letterCount} onRemove={removeLetter} />}
            {mentions && mentions.length > 0 && <ul className="session-references" aria-label="要联系的会话">
              {mentions.map(({ address, name, place }) => <li key={address}>
                <button type="button" aria-label={`移除要联系的会话 ${name}`} title="移除要联系的会话"
                  onClick={() => removeMention(address)}><SessionIcon name="close" /></button>
                <span>要联系的会话 · {name}（{place}）</span>
              </li>)}
            </ul>}
            {references.length > 0 && <ul className="session-references" aria-label="已附上的记忆">
              {references.map(item => <li key={item.id} title={item.truncated ? '正文超过 100,000 字符，只附上开头部分。' : undefined}>
                <button type="button" aria-label={`移除记忆引用 ${item.title}`} title="移除记忆引用"
                  onClick={() => removeReference(item.id)}><SessionIcon name="close" /></button>
                <span>已附上记忆 · {item.title}{item.truncated && '（正文已截断）'}</span>
              </li>)}
            </ul>}
          </SessionAttachments>
        </>}
      </form>}
      {noModels && <p className="session-composer-hint" role="status">暂无可用模型。
        {onManageConnections && <button type="button" className="session-link" onClick={onManageConnections}>管理连接</button>}</p>}
      {handover?.own && <HandoverDialog handover={handover} />}
    </div></div>;
}

/** Not a component: 发送 turns into it in place, and a focused button keeps the focus. */
function stopButton({ stopping, stopDisabled, needsConfirmation, stop }: Pane, tap = true) {
  return <button type="button" className="session-command session-stop" data-tap={tap || undefined} aria-label={stopping ? '停止中…' : '停止'}
    title={needsConfirmation ? '停止' : '停止（Esc）'} disabled={stopDisabled} onClick={() => void stop()}><SessionIcon name="stop" /></button>;
}

function SendActions({ pane }: { pane: Pane }) {
  const { session, status, onAnswer, phone, sendKey, draft, hasDraft, canDeliver, canSend, noModels, switching, answering, showStop, needsConfirmation,
    paused, resume, resuming, resumeFailed, loading, retrying, sending, sessionOptions, submit } = pane;
  const sendShortcut = phone ? undefined : sendKey === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter';
  const sendKeys = phone ? undefined : sendKey === 'modifier' ? 'Control+Enter Meta+Enter' : 'Enter';
  const keyed = (title: string, key?: string) => key ? `${title}（${key}）` : title;
  const followUpKeys = !phone ? 'Alt+Enter' : undefined;
  return <div className="session-send-group">
    <div className="session-actions">
      {!session.archived && status.running && !status.awaiting && !onAnswer && <>
        <button type="button" className="session-turn" data-tap title={keyed('在当前回复及其工具调用完成后送达', sendShortcut)}
          aria-keyshortcuts={sendKeys} disabled={!canDeliver || !hasDraft} onClick={() => void submit('steer')}>引导</button>
        <button type="button" className="session-turn" data-tap aria-keyshortcuts={followUpKeys}
          title={keyed('这一轮结束后发送', followUpKeys)}
          disabled={!canDeliver || !hasDraft} onClick={() => void submit('followUp')}>排队</button>
      </>}
      {onAnswer && showStop && stopButton(pane)}
      {needsConfirmation && !session.archived && !onAnswer
        ? <button type="button" className="primary session-command session-send" data-tap aria-label="发送" disabled><SessionIcon name="send" /></button>
        : showStop && !onAnswer ? stopButton(pane)
        : !session.archived && <button type="submit" className="primary session-command session-send" data-tap aria-label="发送"
          title={keyed(onAnswer ? '发送正式答复' : '发送', sendShortcut)} aria-keyshortcuts={sendKeys}
          disabled={onAnswer ? answering || !draft.trim() : !canSend || !hasDraft || noModels || switching}><SessionIcon name="send" /></button>}
      {!session.archived && !showStop && !needsConfirmation && (paused || resumeFailed) && <button type="button"
        className="session-plain session-resume" data-tap title="重新连接运行时并回到空闲"
        disabled={loading || retrying || resuming || sending || status.awaiting || sessionOptions.saving}
        onClick={() => void resume()}><SessionIcon name="refresh" />{resuming ? '恢复中…' : '恢复'}</button>}
    </div>
  </div>;
}

function MessageBox({ pane }: { pane: Pane }) {
  const { session, status, onAnswer, phone, sendKey, draft, placeholder, inputRef, menus, updateComposer, addAttachments, submit } = pane;
  return <textarea ref={inputRef} aria-label="消息" rows={1} value={draft} onChange={event => {
    const text = event.target.value;
    updateComposer(current => ({ ...current, draft: text }));
    menus.onInput(event.target);
  }} onSelect={event => menus.onCaret(event.currentTarget)} onPaste={event => {
    const files = pastedFiles(event.clipboardData);
    if (!files.length) return;
    if (!event.clipboardData.getData('text/plain')) event.preventDefault();
    void addAttachments(files);
  }} onKeyDown={event => {
    if (menus.onKeyDown(event)) return;
    if (phone || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const modifier = event.ctrlKey || event.metaKey;
    const followUp = event.altKey && !modifier;
    if (followUp ? !status.running : event.altKey || modifier !== (sendKey === 'modifier')) return;
    event.preventDefault();
    if (event.repeat) return;
    void submit(status.running ? (followUp ? 'followUp' : 'steer') : undefined);
  }} placeholder={placeholder ?? (onAnswer ? '输入答复…' : status.running && !status.awaiting
    ? session.harness === 'pi' ? '引导或排队消息…' : '输入以引导…'
    : phone ? '消息… / 命令，@ 会话或文件' : '消息…输入 / 使用命令，输入 @ 查找会话或文件')} maxLength={messageLimit} />;
}

function FeedbackAction({ feedback, workspace, refusal, summarize }: {
  feedback: NonNullable<ReturnType<typeof useSessionPane>['feedback']>;
  workspace?: string; refusal?: string; summarize: () => Promise<string | undefined>;
}) {
  return <SessionPopover label="反馈" buttonClassName="session-plain" buttonContent="反馈" under=".feedback-dialog">
    {({ close, focusToggle }) => {
      const pick = (ask: boolean) => {
        focusToggle();
        close();
        const summary = ask ? summarize() : undefined;
        feedback({ ...(workspace && { workspace }), ...(summary && { summary }) });
      };
      return <div className="session-feedback-confirm">
        <p>让会话总结 Polyforge 问题？</p>
        {refusal && <p className="session-feedback-reason">{refusal}</p>}
        <div className="session-feedback-actions">
          <button type="button" disabled={Boolean(refusal)} onClick={() => pick(true)}>总结</button>
          <button type="button" onClick={() => pick(false)}>自己写</button>
        </div>
      </div>;
    }}
  </SessionPopover>;
}

function SessionSummary({ id, open, messages, history, cwd, location }: {
  id: string; open: boolean; messages: Message[]; history: History; cwd: string; location?: SessionLocation;
}) {
  if (!open) return <section id={id} hidden />;
  const firstPrompt = messages.find(message => message.role === 'user' && message.text.trim());
  const latestPrompt = messages.findLast(message => message.role === 'user' && message.text.trim());
  const latestReply = messages.findLast(message => message.role === 'assistant' && message.text.trim());
  const positions = new Map(history.entryIds.map((entry, index) => [entry, index]));
  const after = !latestPrompt ? -1 : latestPrompt.entryId === undefined ? Infinity : positions.get(latestPrompt.entryId) ?? Infinity;
  const recentTools = [...new Set(history.tools.filter(tool => (positions.get(tool.entryId) ?? -1) > after).map(tool => tool.name))];
  return <section className="session-summary" id={id} aria-label="会话总结" tabIndex={0}>
    <dl>
      {firstPrompt && <><dt>{history.hasMore ? '最早可见请求' : '起始请求'}</dt><dd>{excerpt(sentAttachments(ownWords(firstPrompt.text)).text, 140)}</dd></>}
      {latestPrompt && latestPrompt !== firstPrompt && <><dt>最新请求</dt><dd>{excerpt(sentAttachments(ownWords(latestPrompt.text)).text, 140)}</dd></>}
      {latestReply && <><dt>最近回复</dt><dd>{excerpt(latestReply.text, 180)}</dd></>}
      {recentTools.length > 0 && <><dt>最近回复中的工具</dt><dd>{recentTools.join('、')}</dd></>}
      {location && <><dt>项目范围</dt><dd>{location.project || '对话'}</dd></>}
      <dt>工作目录</dt><dd>{cwd || '未报告'}</dd>
    </dl>
  </section>;
}
