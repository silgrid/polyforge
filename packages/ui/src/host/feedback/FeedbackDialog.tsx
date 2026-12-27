import { useCallback, useEffect, useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import { FeedbackContext, HostError, copyText, formatBytes } from '@polyforge/ui/kit/browser';
import type { FeedbackSeed } from '@polyforge/ui/kit/browser';
import { issueLink, readDraft } from './feedback-client.ts';
import type { FeedbackDraft, FeedbackIssue, FeedbackItem } from './feedback-client.ts';
import './feedback.css';

/**
 * The signed-in user's own issues on GitHub, where a report's state lives. Keep in step with @polyforge/host feedback
 * MY_ISSUES_URL (the page bundle does not import it).
 */
const feedbackMyIssuesUrl = 'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me';

const versionsId = 'versions';

const labels: Record<string, string> = {
  [versionsId]: '版本', system: '系统与容器引擎', 'work-item': '工单与步骤', events: '最近事件', error: '报错信息',
  chat: '聊天内容', code: '代码改动',
};
const itemLabel = (item: FeedbackItem) => labels[item.id] ?? (item.id.startsWith('log') ? '日志尾部' : item.label);
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

type Phase = { kind: 'loading' } | { kind: 'ready' } | { kind: 'sending' } | { kind: 'done'; issue: FeedbackIssue; copied: boolean };

function refusalText(error: unknown): string {
  if (error instanceof HostError) {
    if (error.code === 'CORE-422') return `有一项内容像是密钥或令牌，没有生成链接：${error.detail ?? error.message}。删掉或改掉那一项后再试。`;
    return error.detail ? `${error.message}${error.detail}` : error.message;
  }
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

/**
 * 反馈问题: the draft pf feedback gathers for where it was pressed, each item shown, ticked and removable; the
 * conversation and the code changes only when ticked. What happened is required, what was expected optional. 「到 GitHub
 * 提交」 opens the prefilled new-issue page; the user submits it there, publicly. A body too long for the link leaves a
 * rest, put on the clipboard, else shown to copy by hand. The link stays in the done view: a window opened after the
 * host's answer may be blocked.
 */
export function FeedbackDialog({ seed, clientVersion, onClose }: { seed: FeedbackSeed; clientVersion?: string; onClose: () => void }) {
  const [include, setInclude] = useState<('chat' | 'code')[]>([]);
  const [draft, setDraft] = useState<FeedbackDraft>();
  const [keep, setKeep] = useState<Record<string, boolean>>({});
  const [removed, setRemoved] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const [summaryNote, setSummaryNote] = useState<'working' | 'none' | 'failed' | undefined>(seed.summary ? 'working' : undefined);
  const [expected, setExpected] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [error, setError] = useState<string>();
  const [summaryError, setSummaryError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const listId = useId();
  const chatOffered = Boolean(seed.wi);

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

  useEffect(() => {
    if (!seed.summary) return;
    let current = true;
    setSummaryNote('working');
    seed.summary.then(value => {
      if (!current) return;
      if (value === undefined) { setSummaryNote('failed'); return; }
      if (value === '') { setSummaryNote('none'); return; }
      setSummaryNote(undefined);
      setSummary(text => text || value);
    }, () => { if (current) setSummaryNote('failed'); });
    return () => { current = false; };
  }, [seed]);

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
      const issue = await issueLink(outgoing);
      let copied = false;
      if (issue.rest) copied = await copyText(issue.rest).then(() => true, () => false);
      window.open(issue.url, '_blank', 'noopener');
      setPhase({ kind: 'done', issue, copied });
    } catch (failure) {
      setError(refusalText(failure));
      setPhase({ kind: 'ready' });
    }
  }

  if (phase.kind === 'done') {
    const { issue, copied } = phase;
    return <Dialog title="反馈问题" size="medium" className="feedback-dialog" onClose={onClose}
      footer={<Button kind="primary" size="small" onClick={onClose}>完成</Button>}>
      <p className="feedback-result" role="status">已打开 GitHub 的新建 issue 页面。请在那里检查内容后提交，提交后将公开发布到 GitHub。</p>
      {issue.rest && (copied
        ? <p className="feedback-result">内容太长，链接里放不下：其余内容已复制到剪贴板，请粘贴到 issue 正文末尾。</p>
        : <>
          <p className="feedback-result">内容太长，链接里放不下，其余内容没能复制到剪贴板：请复制下面的内容，粘贴到 issue 正文末尾。</p>
          <textarea className="feedback-rest" rows={6} readOnly value={issue.rest} aria-label="其余内容" />
        </>)}
      <p className="feedback-result"><a href={issue.url} target="_blank" rel="noopener noreferrer">没有打开？点这里到 GitHub 提交</a></p>
    </Dialog>;
  }

  const busy = phase.kind === 'sending';
  return <Dialog title="反馈问题" size="large" className="feedback-dialog" onClose={onClose} onSubmit={() => void submit()}
    footer={<>
      <Button size="small" onClick={onClose}>取消</Button>
      <Button kind="primary" size="small" type="submit" disabled={busy || !draft}>{busy ? '正在生成…' : '到 GitHub 提交'}</Button>
    </>}>
    {/* An error inside the dialog does not offer another report. */}
    <FeedbackContext.Provider value={undefined}>
      <p className="feedback-intro feedback-public">将公开发布到 GitHub：在 GitHub 上用你自己的账号提交给 polyforge 维护者，所有人都能看到。</p>
      <p className="feedback-intro">下面每一项都会写进 issue，提交前可以展开查看、取消勾选或删掉。截图可以在 GitHub 页面上直接粘贴。以前提交的在「<a
        className="feedback-entry" href={feedbackMyIssuesUrl} target="_blank" rel="noopener noreferrer">我的反馈</a>」。</p>
      <Field label="发生了什么" error={summaryError}>
        <textarea rows={seed.summary ? 8 : 3} value={summary} maxLength={4000} data-autofocus onChange={event => setSummary(event.target.value)} />
      </Field>
      {summaryNote && <p className="feedback-summary" role="status">{summaryNote === 'working' ? '正在总结…'
        : summaryNote === 'none' ? '没有找到问题，可以自己写' : '没有总结出来，可以自己写'}</p>}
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
      <small>{formatBytes(item.bytes ?? bytesOf(item.content))}</small>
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
