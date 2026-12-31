import type { FormEvent } from 'react';
import { harnessLabel, markWords } from '@polyforge/contract';
import { AwaitedLetters } from './AwaitedLetters.tsx';
import { SessionAttachments } from './SessionAttachments.tsx';
import { ContextMeter } from './SessionContextMeter.tsx';
import { HandoverDialog, HandoverPopover } from './Handover.tsx';
import { ModelOut } from './ModelOut.tsx';
import { DialogCard } from './SessionDialog.tsx';
import { SessionPermissionPicker } from './SessionPermissions.tsx';
import { SessionBackground, SessionState } from './SessionRunningList.tsx';
import { StartedDialogs } from './StartedSessions.tsx';
import { SessionPopover } from './SessionPopover.tsx';
import { runningWork } from './session-running.ts';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import { ModelControls } from '../models/model-controls.tsx';
import { SendQueueList } from './SendQueueList.tsx';
import type { useSessionPane } from './useSessionPane.tsx';

import { continuation, messageLimit } from './composer-state.ts';
import { pastedFiles } from '../kit/image-attachments.ts';
import { type PanelProps, forkUnknownText } from './session-panel-props.ts';
import { readQuoted } from './quoted-message.ts';
import { mentionKey, mentionLabel, mentionLists } from './session-mentions.ts';
import type { MentionList } from './session-mentions.ts';
import { QuotedCard } from './QuotedCard.tsx';

type Pane = ReturnType<typeof useSessionPane>;

export function Composer({ state: pane, panel: { transport, connection, onActivity, runs = [] } }: { state: Pane; panel: PanelProps }) {
  const { session, closed, updateComposer, onForgetFork, pickHarness, onManageConnections, readOnly, record,
    showLocation, unavailable, history, tools, status, loading, ready, letter, attachments, references, mentions, attaching, editing,
    pending, sending, stopPending, stopOverdue, dialogs, tasks, setDetail, setGiven, reveal, setReveal, error, fileLinks, usage, input,
    feedback, sessionOptions, noModels, permissions, queuedMessages,
    queuePanel, offline, canOperate, submit, dropQueued, retryQueued, cancelEdit, addAttachments, stop, canRefresh,
    refreshHistory, answer, messages, harness, state, needsConfirmation, summaryRefusal, summarize, forkPhase, showStop, stopDisabled,
    elsewhere, place, changing, nextHarness, composerOpen, composerForm, menus, removeReference, removeMention, removeLetter, landmark, started, handover, modelOut, nextModel, catalogModels } = pane;
  const actions = <SendActions pane={pane} />;
  const embedded = landmark !== 'main' || record;
  const onGone = () => (input.current ?? pane.scroll.thread.current?.closest('dialog'))?.focus({ preventScroll: true });
  const asking = started.filter(({ state }) => state === 'awaiting');
  const asked = asking.map(({ row }) => <StartedDialogs key={row.id} transport={transport} connectionKey={connection.key} row={row} onActivity={onActivity} />);
  const background = <SessionBackground items={runningWork(tools, history.tools, tasks)} runs={runs} started={started} onStarted={id => { setDetail(undefined); setGiven(id); }}
    onOpen={key => { setDetail(undefined); setGiven(undefined); setReveal({ key }); }} reveal={reveal} asked={asking.at(-1)?.row.id ?? dialogs.at(-1)?.dialog.id}
    onDetail={taskId => { setGiven(undefined); setDetail(tasks.find(task => task.taskId === taskId)); }} onGone={onGone} />;
  if (record) return <div className="session-dock"><div className="session-dock-column">
    <div className="session-notices">{error && <p className="session-notice" role="alert">{error}</p>}{asked}</div>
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
        {editing && !closed && <div className="session-notice session-notice-action" role="status">从此处编辑：发送后替换这条消息及之后的对话。
          <button type="button" className="session-link" disabled={sending} onClick={cancelEdit}>取消编辑</button></div>}
        {stopPending && showStop && <p className="session-notice" role="status">已发起停止，等待主机确认。</p>}
        {stopOverdue && status.running && <p className="session-notice" role="status">主机尚未确认停止，会话仍在运行。</p>}
        {dialogs.map(request => <DialogCard key={`${request.watch}:${request.dialog.id}`} request={request} onAnswer={value => answer(request, value)} />)}
        {asked}
        {status.awaiting && !dialogs.length && <p className="session-notice" role="status">正在等待输入请求；未显示时可在此停止。</p>}
        {modelOut && <ModelOut key={modelOut.tried.length} out={modelOut} harness={session.harness} models={catalogModels} onNext={nextModel} />}
        {unavailable && <p className="muted">{unavailable}</p>}
        {closed && (readOnly ? <div className="session-notice session-notice-action" role="note">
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
        {needsConfirmation && showStop && !closed && stopButton(pane, false)}
        {feedback && <FeedbackAction feedback={feedback} workspace={session.workspace ?? undefined}
          refusal={summaryRefusal} summarize={summarize} />}
        {handover && <HandoverPopover handover={handover} onGone={onGone} />}
      </div>
      {composerOpen && <form ref={composerForm} className="session-composer" data-running={status.running && !needsConfirmation || undefined}
        data-harness={session.harness}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit(status.running && !pane.asked ? 'steer' : undefined);
        }} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === 'Escape' && showStop && !stopDisabled && !status.awaiting && !dialogs.length) {
            event.preventDefault();
            void stop();
          }
        }}>
        {closed ? <div className="session-composer-box"><div className="session-input-row">{actions}</div></div> : <>
          {menus.menu}
          <SessionAttachments value={attachments} disabled={attaching} busy={attaching}
            onAdd={files => void addAttachments(files)}
            onRemove={index => updateComposer(current => ({ ...current, attachments: current.attachments.filter((_, position) => position !== index) }))}
            field={<MessageBox pane={pane} />} actions={actions} tools={<>
              <ModelControls options={sessionOptions} harness={harness} harnessId={session.harness} onManageConnections={onManageConnections}
                harnessChoice={pickHarness}
                disabled={!canOperate || forkPhase === 'submitting' || Boolean(sessionOptions.value?.locked)} />
              {session.kind !== 'workflow' && session.agent?.id !== 'liaison' && <SessionPermissionPicker permissions={permissions} harness={harness} running={status.running}
                blocked={!canOperate || forkPhase === 'submitting'} />}
              <ContextMeter usage={usage} harness={session.harness} showUnknown={embedded} age={session.age} handover={handover} />
            </>}>
            {letter && <QuotedCard key={letter} quoted={readQuoted(letter)!} onRemove={removeLetter} />}
            {mentionLists(mentions ?? []).map(list => <MentionChips key={list.mark} list={list} onRemove={removeMention} />)}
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
      {nextHarness && !pending && <p className="session-composer-hint" role="status">{status.running ? `先停止这一轮，才能换到 ${harnessLabel(nextHarness)}。`
        : `下一句起用 ${harnessLabel(nextHarness)}，模型和 Effort 用它的默认。`}</p>}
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
  const { closed, status, asked, phone, sendKey, draft, hasDraft, canDeliver, canSend, noModels, switching, changing, showStop, needsConfirmation,
    paused, resume, resuming, resumeFailed, loading, retrying, sending, sessionOptions, submit } = pane;
  const sendShortcut = phone ? undefined : sendKey === 'modifier' ? 'Ctrl/⌘+Enter' : 'Enter';
  const sendKeys = phone ? undefined : sendKey === 'modifier' ? 'Control+Enter Meta+Enter' : 'Enter';
  const keyed = (title: string, key?: string) => key ? `${title}（${key}）` : title;
  const followUpKeys = !phone ? 'Alt+Enter' : undefined;
  return <div className="session-send-group">
    <div className="session-actions">
      {!closed && status.running && !changing && !status.awaiting && !asked && <>
        <button type="button" className="session-turn" data-tap title={keyed('在当前回复及其工具调用完成后送达', sendShortcut)}
          aria-keyshortcuts={sendKeys} disabled={!canDeliver || !hasDraft} onClick={() => void submit('steer')}>引导</button>
        <button type="button" className="session-turn" data-tap aria-keyshortcuts={followUpKeys}
          title={keyed('这一轮结束后发送', followUpKeys)}
          disabled={!canDeliver || !hasDraft} onClick={() => void submit('followUp')}>排队</button>
      </>}
      {asked && showStop && stopButton(pane)}
      {needsConfirmation && !closed && !asked
        ? <button type="button" className="primary session-command session-send" data-tap aria-label="发送" disabled><SessionIcon name="send" /></button>
        : showStop && !asked ? stopButton(pane)
        : !closed && <button type="submit" className="primary session-command session-send" data-tap aria-label="发送"
          title={keyed('发送', sendShortcut)} aria-keyshortcuts={sendKeys}
          disabled={!canSend || !hasDraft || noModels || switching}><SessionIcon name="send" /></button>}
      {!closed && !showStop && !needsConfirmation && (paused || resumeFailed) && <button type="button"
        className="session-plain session-resume" data-tap title="重新连接运行时并回到空闲"
        disabled={loading || retrying || resuming || sending || status.awaiting || sessionOptions.saving}
        onClick={() => void resume()}><SessionIcon name="refresh" />{resuming ? '恢复中…' : '恢复'}</button>}
    </div>
  </div>;
}

function MentionChips({ list, onRemove }: { list: MentionList; onRemove: (key: string) => void }) {
  const title = markWords(list.mark);
  return <ul className="session-references" aria-label={title}>
    {list.mentions.map(mention => <li key={mentionKey(mention)}>
      <button type="button" aria-label={`移除${title} ${mention.name}`} title={`移除${title}`}
        onClick={() => onRemove(mentionKey(mention))}><SessionIcon name="close" /></button>
      <span>{mentionLabel(mention)}</span>
    </li>)}
  </ul>;
}

function MessageBox({ pane }: { pane: Pane }) {
  const { session, status, asked, phone, sendKey, draft, placeholder, inputRef, menus, updateComposer, addAttachments, submit } = pane;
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
    void submit(status.running && !asked ? (followUp ? 'followUp' : 'steer') : undefined);
  }} placeholder={placeholder ?? (status.running && !status.awaiting
    ? session.harness === 'pi' ? '引导或排队消息…' : '输入以引导…'
    : '消息… / 命令，@ 会话、智能体或文件')} maxLength={messageLimit} />;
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
