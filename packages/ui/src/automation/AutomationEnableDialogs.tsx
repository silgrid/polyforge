import { useId, useState } from 'react';
import type { Automation, AutomationExistingChoice, AutomationTrialEvent } from '@polyforge/contract';
import { useHighlightedCode } from '@polyforge/ui/kit/browser';
import { Button, Dialog, ErrorDetail } from '@polyforge/ui/kit/components';

const maxPreviewEvents = 8;

export function ExistingEventsDialog({
  name,
  mode = 'enable',
  events,
  busy,
  error,
  onConfirm,
  onClose,
}: {
  name: string;
  mode?: 'enable' | 'save';
  events: readonly AutomationTrialEvent[];
  busy: boolean;
  error?: string;
  onConfirm: (choice: AutomationExistingChoice) => void;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<AutomationExistingChoice>('skip');
  const groupName = useId();
  const shown = events.slice(0, maxPreviewEvents);
  const rest = events.length - shown.length;
  const actionWord = mode === 'save' ? '保存' : '启用';

  return <Dialog
    size="medium"
    title={`${actionWord}「${name}」`}
    onClose={onClose}
    onSubmit={() => onConfirm(choice)}
    footer={<>
      <Button disabled={busy} onClick={onClose}>取消</Button>
      <Button type="submit" kind="primary" busy={busy}>确认{actionWord}</Button>
    </>}
  >
    <div className="automation-dialog-stack">
      <p className="automation-dialog-lead">
        现在就有 {events.length} 条未送出的事件，要处理吗？
      </p>
      <ul className="automation-pending-list" aria-label="待处理事件">
        {shown.map(item => <li key={`${item.topic}:${item.id}`}>
          <code className="automation-topic">{item.topic}</code>
          <strong>{item.title}</strong>
          <code>{item.id}</code>
        </li>)}
      </ul>
      {rest > 0 && <p className="automation-dialog-more">另有 {rest} 条事件未展开。</p>}
      <fieldset className="automation-choice-group" disabled={busy}>
        <legend className="shell-visually-hidden">处理方式</legend>
        <label className="automation-choice-option">
          <input
            type="radio"
            name={groupName}
            value="skip"
            checked={choice === 'skip'}
            onChange={() => setChoice('skip')}
          />
          <span>
            <strong>只处理之后的</strong>
            <small>把这 {events.length} 条编号记为见过，以后只处理新出现的事件。</small>
          </span>
        </label>
        <label className="automation-choice-option">
          <input
            type="radio"
            name={groupName}
            value="send"
            checked={choice === 'send'}
            onChange={() => setChoice('send')}
          />
          <span>
            <strong>也处理这些</strong>
            <small>{actionWord}后立即把这 {events.length} 条事件送出。</small>
          </span>
        </label>
      </fieldset>
      {error && <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>}
    </div>
  </Dialog>;
}

export function UntriedEnableDialog({
  automation,
  untried,
  reviewScript,
  author,
  busy,
  error,
  onTrial,
  onConfirm,
  onClose,
}: {
  automation: Automation;
  untried: boolean;
  reviewScript: boolean;
  author?: string;
  busy: boolean;
  error?: string;
  onTrial?: () => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const highlighted = useHighlightedCode(reviewScript ? automation.script : '', 'typescript');
  const confirmText = untried ? '仍然启用' : '确认启用';

  return <Dialog
    size={reviewScript ? 'large' : 'small'}
    title={`启用「${automation.name}」`}
    onClose={onClose}
    footer={<>
      <Button disabled={busy} onClick={onClose}>取消</Button>
      {untried && onTrial && <Button disabled={busy} onClick={onTrial}>先去试跑</Button>}
      <Button kind="primary" busy={busy} onClick={onConfirm}>{confirmText}</Button>
    </>}
  >
    <div className="automation-dialog-stack">
      {untried && <>
        <p className="automation-dialog-lead">
          这个自动化任务还没试跑过，建议先试跑确认输出和会发出的事件，再启用。
        </p>
        <p className="automation-dialog-note">
          如果脚本每次都会列出当前全部记录，直接启用可能会一次发出大量存量事件。
        </p>
      </>}
      {reviewScript && <div className="automation-dialog-script">
        <p className={untried ? 'automation-dialog-note' : 'automation-dialog-lead'}>
          此任务来自 AIHub（{author ?? automation.origin?.by}），首次启用前请先确认脚本内容：
        </p>
        <pre className="automation-code-box code-highlight"><code>{highlighted ?? automation.script}</code></pre>
      </div>}
      {error && <ErrorDetail className="desktop-form-error">{error}</ErrorDetail>}
    </div>
  </Dialog>;
}
