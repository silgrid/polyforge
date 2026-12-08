import { useCallback, useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Dialog, Field } from '../ui/index.ts';
import { FeedbackContext } from './context.ts';
import type { FeedbackSeed } from './context.ts';
import { FeedbackError, readDraft, sendFeedback } from './feedback-client.ts';
import type { FeedbackDraft, FeedbackItem, FeedbackSent } from './feedback-client.ts';
import './feedback.css';

// The intake's screenshot bound (pf-core feedback MAX_SCREENSHOT_BYTES).
const maxScreenshot = 1 << 20;
const versionsId = 'versions';

const labels: Record<string, string> = {
  [versionsId]: '版本', system: '系统与容器引擎', 'work-item': '工单与步骤', events: '最近事件', error: '报错信息',
  chat: '聊天内容', code: '代码改动',
};
const itemLabel = (item: FeedbackItem) => labels[item.id] ?? (item.id.startsWith('log') ? '日志尾部' : item.label);
const size = (bytes: number) => bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

type Shot = { name: string; data: string };
type Phase = { kind: 'loading' } | { kind: 'ready' } | { kind: 'sending' } | { kind: 'done'; result: FeedbackSent };

function sentText(result: FeedbackSent): string {
  if (result.state === 'sent') return result.merged ? `已并入之前的同类反馈 ${result.work_item_slug ?? ''}。`.replace(' 。', '。')
    : `已发送，维护者那边记为 ${result.work_item_slug ?? '一条草稿工单'}。`;
  if (result.endpoint === '') return '此主机还没有配置反馈入口：反馈已存在本机，配置后自动补发。';
  return '暂时发不出去：反馈已存在本机，恢复连接后自动补发。可在「设置 › 帮助与反馈」查看。';
}

function refusalText(error: unknown): string {
  if (error instanceof FeedbackError) {
    if (error.code === 'CORE-422') return `有一项内容像是密钥或令牌，没有发送，也没有保存：${error.detail ?? error.message}。删掉或改掉那一项后再发。`;
    return error.detail ? `${error.message}${error.detail}` : error.message;
  }
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

function readShot(file: File): Promise<Shot> {
  return new Promise((resolve, reject) => {
    if (!['image/png', 'image/jpeg'].includes(file.type)) { reject(new Error('截图只能是 PNG 或 JPEG。')); return; }
    if (file.size > maxScreenshot) { reject(new Error('截图不能超过 1 MB。')); return; }
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: String(reader.result).replace(/^data:[^,]*,/, '') });
    reader.onerror = () => reject(new Error('无法读取截图。'));
    reader.readAsDataURL(file);
  });
}

/**
 * 反馈问题: the draft pf feedback gathers for where it was pressed, each item shown, ticked and removable before it
 * leaves; the conversation and the code changes only when ticked. What happened is required, what was expected optional.
 */
export function FeedbackDialog({ seed, clientVersion, onClose }: { seed: FeedbackSeed; clientVersion?: string; onClose: () => void }) {
  const [include, setInclude] = useState<('chat' | 'code')[]>([]);
  const [draft, setDraft] = useState<FeedbackDraft>();
  const [keep, setKeep] = useState<Record<string, boolean>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const [expected, setExpected] = useState('');
  const [shot, setShot] = useState<Shot>();
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [error, setError] = useState<string>();
  const [summaryError, setSummaryError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const listId = useId();
  const chatOffered = Boolean(seed.wi || seed.chat);

  useEffect(() => {
    let current = true;
    setPhase({ kind: 'loading' });
    setError(undefined);
    readDraft(seed, include, clientVersion).then(value => {
      if (!current) return;
      setDraft(value);
      setPhase({ kind: 'ready' });
    }, failure => {
      if (!current) return;
      setError(refusalText(failure));
      setPhase({ kind: 'ready' });
    });
    return () => { current = false; };
  }, [seed, include, clientVersion, revision]);

  const toggleInclude = (what: 'chat' | 'code', on: boolean) =>
    setInclude(current => on ? [...current.filter(value => value !== what), what] : current.filter(value => value !== what));

  const versionsText = draft?.versions && Object.entries(draft.versions).map(([key, value]) => `${key}: ${value}`).join('\n');
  const shown: FeedbackItem[] = !draft ? [] : [
    ...versionsText ? [{ id: versionsId, label: 'Versions', content: versionsText, bytes: bytesOf(versionsText) }] : [],
    ...draft.items ?? [],
  ].filter(item => !removed.includes(item.id));
  const kept = (id: string) => keep[id] !== false;

  async function submit() {
    if (!draft || phase.kind === 'sending') return;
    if (!summary.trim()) { setSummaryError('请写一句发生了什么。'); return; }
    setSummaryError(undefined);
    setError(undefined);
    const outgoing: FeedbackDraft = {
      ...draft, summary: summary.trim(), expected: expected.trim(),
      versions: shown.some(item => item.id === versionsId) && kept(versionsId) ? draft.versions : {},
      items: (draft.items ?? []).filter(item => !removed.includes(item.id) && kept(item.id)),
    };
    setPhase({ kind: 'sending' });
    try {
      setPhase({ kind: 'done', result: await sendFeedback(outgoing, shot?.data) });
    } catch (failure) {
      setError(refusalText(failure));
      setPhase({ kind: 'ready' });
    }
  }

  if (phase.kind === 'done') {
    const { result } = phase;
    return <Dialog title="反馈问题" size="medium" className="feedback-dialog" onClose={onClose}
      footer={<Button kind="primary" size="small" onClick={onClose}>完成</Button>}>
      <p className="feedback-result" role="status" data-state={result.state}>
        {result.state === 'rejected' ? `反馈未被接收：${result.error ?? ''}` : sentText(result)}</p>
    </Dialog>;
  }

  const busy = phase.kind === 'sending';
  return <Dialog title="反馈问题" size="large" className="feedback-dialog" onClose={onClose} onSubmit={() => void submit()}
    footer={<>
      <Button size="small" onClick={onClose}>取消</Button>
      <Button kind="primary" size="small" type="submit" disabled={busy || !draft}>{busy ? '正在发送…' : '发送'}</Button>
    </>}>
    {/* An error inside the dialog does not offer another report. */}
    <FeedbackContext.Provider value={undefined}>
      <p className="feedback-intro">发给 polyforge 维护者。下面每一项都会随反馈发出，发送前可以展开查看、取消勾选或删掉。</p>
      <Field label="发生了什么" error={summaryError}>
        <textarea rows={3} value={summary} maxLength={4000} data-autofocus onChange={event => setSummary(event.target.value)} />
      </Field>
      <Field label="期望是什么（可选）">
        <textarea rows={2} value={expected} maxLength={4000} onChange={event => setExpected(event.target.value)} />
      </Field>
      <fieldset className="feedback-options">
        <legend>默认不带</legend>
        {chatOffered && <label><input type="checkbox" checked={include.includes('chat')} disabled={busy}
          onChange={event => toggleInclude('chat', event.target.checked)} />附上聊天内容</label>}
        <label><input type="checkbox" checked={include.includes('code')} disabled={busy}
          onChange={event => toggleInclude('code', event.target.checked)} />附上代码改动</label>
      </fieldset>
      <section className="feedback-items" aria-labelledby={listId}>
        <h3 id={listId}>附带内容</h3>
        {phase.kind === 'loading' ? <p className="feedback-note" role="status">正在收集…</p>
          : !shown.length ? <p className="feedback-note">{draft ? '没有附带内容。' : '没有读到附带内容。'}</p>
          : <ul>{shown.map(item => <FeedbackItemRow key={item.id} item={item} kept={kept(item.id)} disabled={busy}
            onKeep={value => setKeep(current => ({ ...current, [item.id]: value }))}
            onRemove={() => setRemoved(current => [...current, item.id])} />)}</ul>}
        {!draft && phase.kind === 'ready' && <Button size="small" onClick={() => setRevision(value => value + 1)}>重试</Button>}
      </section>
      <div className="feedback-shot">
        {shot ? <p>截图：{shot.name} <Button kind="plain" size="small" disabled={busy} onClick={() => setShot(undefined)}>移除截图</Button></p>
          : <label>附上截图（可选，PNG 或 JPEG，不超过 1 MB）<input type="file" accept="image/png,image/jpeg" disabled={busy}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) readShot(file).then(setShot, failure => setError((failure as Error).message));
            }} /></label>}
      </div>
      {error && <p className="feedback-error" role="alert">{error}</p>}
    </FeedbackContext.Provider>
  </Dialog>;
}

function FeedbackItemRow({ item, kept, disabled, onKeep, onRemove }: {
  item: FeedbackItem; kept: boolean; disabled: boolean; onKeep: (value: boolean) => void; onRemove: () => void;
}) {
  const label = itemLabel(item);
  return <li className="feedback-item" data-kept={kept || undefined}>
    <div className="feedback-item-head">
      <label><input type="checkbox" checked={kept} disabled={disabled} onChange={event => onKeep(event.target.checked)} />{label}</label>
      <small>{size(item.bytes ?? bytesOf(item.content))}</small>
      <Button kind="plain" size="small" disabled={disabled} aria-label={`删除 ${label}`} onClick={onRemove}>删除</Button>
    </div>
    <details><summary>查看</summary><pre>{item.content}</pre></details>
  </li>;
}

/** Mounts the dialog for the page: every 「反馈」 entry below calls the context's function with what it knows; none without a host. */
export function FeedbackProvider({ enabled, clientVersion, children }: { enabled: boolean; clientVersion?: string; children: ReactNode }) {
  const [seed, setSeed] = useState<FeedbackSeed>();
  const open = useCallback((next: FeedbackSeed) => setSeed(next), []);
  return <FeedbackContext.Provider value={enabled ? open : undefined}>
    {children}
    {seed && enabled && <FeedbackDialog seed={seed} clientVersion={clientVersion} onClose={() => setSeed(undefined)} />}
  </FeedbackContext.Provider>;
}
