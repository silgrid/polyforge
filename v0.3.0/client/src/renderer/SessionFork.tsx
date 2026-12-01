import { useEffect, useId, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { ForkAnchor, Transport } from '../shared/contract.ts';
import { call } from './transport.ts';
import { Button, Dialog } from './ui/index.ts';
import './session-fork.css';

export const forkUnknownText = '分支提交结果未知。请刷新会话列表核对。';
export type ForkAttempt = { phase: 'submitting' | 'unknown'; anchor: ForkAnchor };

function anchorLabel(anchor: ForkAnchor) {
  if (anchor.text.trim()) return anchor.text;
  return anchor.imageCount ? `图片消息（${anchor.imageCount} 张图片）` : '无文字消息';
}

/** 创建会话分支: pick the user message the new session's history ends before. */
export function SessionFork({ transport, connectionKey, id, attempt, submit, forget, onClose }: {
  transport: Transport;
  connectionKey: string;
  id: string;
  attempt?: ForkAttempt;
  submit: (anchor: ForkAnchor) => Promise<void>;
  forget: () => void;
  onClose: () => void;
}) {
  const group = useId();
  const [anchors, setAnchors] = useState<ForkAnchor[]>();
  const [selected, setSelected] = useState('');
  const [readError, setReadError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [readRevision, setReadRevision] = useState(0);

  useEffect(() => {
    if (attempt || anchors) return;
    let current = true;
    void call(transport, 'forkAnchors', { key: connectionKey, id }).then(list => {
      if (current) setAnchors(list);
    }).catch(error => {
      if (current) setReadError(errorText(error));
    });
    return () => { current = false; };
  }, [anchors, attempt, connectionKey, id, readRevision, transport]);

  const anchor = anchors?.find(item => item.entryId === selected);
  const title = '创建会话分支';
  if (attempt) return <Dialog title={title} onClose={onClose}
    footer={attempt.phase === 'unknown' && <Button onClick={() => { setSelected(''); forget(); }}>已核对，清除提示</Button>}>
    <p className="fork-anchor-text">{anchorLabel(attempt.anchor)}</p>
    {attempt.phase === 'submitting'
      ? <p role="status">正在创建分支…</p>
      : <p className="desktop-form-error" role="alert">{forkUnknownText}</p>}
  </Dialog>;

  return <Dialog title={title} onClose={onClose} onSubmit={() => {
    if (!anchor) return;
    setSubmitError('');
    void submit(anchor).catch(error => setSubmitError(errorText(error)));
  }} footer={<>
    {readError && <Button onClick={() => { setReadError(''); setReadRevision(value => value + 1); }}>重试读取</Button>}
    <Button kind="primary" type="submit" disabled={!anchor}>创建分支</Button>
  </>}>
    <p>新会话将保留所选消息之前的历史。</p>
    {readError ? <p className="desktop-form-error" role="alert">{readError}</p>
      : !anchors ? <p role="status">正在读取分支锚点…</p>
      : !anchors.length ? <p role="status">没有可用于分支的用户消息。</p>
        : <fieldset className="fork-anchors">
          <legend>选择用户消息</legend>
          <div>{anchors.map((item, index) => {
            const labelId = `${group}-${index}`;
            const imageHint = item.text.trim() && item.imageCount ? `${item.imageCount} 张图片` : '';
            return <label key={item.entryId}>
              <input type="radio" name={group} aria-labelledby={labelId} aria-describedby={imageHint ? `${labelId}-images` : undefined}
                checked={item.entryId === selected} onChange={() => { setSelected(item.entryId); setSubmitError(''); }} />
              <span>
                <span id={labelId} className="fork-anchor-text">{anchorLabel(item)}</span>
                {imageHint && <small id={`${labelId}-images`} className="muted">{imageHint}</small>}
              </span>
            </label>;
          })}</div>
        </fieldset>}
    {submitError && <p className="desktop-form-error" role="alert">{submitError}</p>}
  </Dialog>;
}
