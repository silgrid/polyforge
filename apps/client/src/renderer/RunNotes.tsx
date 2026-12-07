import { useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { ListFailure, NoteDecision, NoteKind, NoteResolveResult, NoteRow, Transport } from '../shared/contract.ts';
import { dateMinute } from './format.ts';
import { ListNote } from './ReadFailure.tsx';
import type { ListNoteProps } from './ReadFailure.tsx';
import { NextIcon } from './ui/icons.tsx';
import { call } from './transport.ts';

/** The 「待确认」 list as the pane last read it; `unconfigured`: no workspace links an AIHub · 项目. */
export type NotesRead = { revision: number; failure?: ListFailure } &
  ({ value: { rows: NoteRow[]; reason?: string; unconfigured?: true }; error?: never } | { value?: never; error: string });

export const kindLabels: Record<NoteKind, string> = {
  decision: '自行决定', question: '待确认', notice: '注意点', out_of_scope: '范围外', risk: '风险',
};
const doneLabels: Record<string, string> = { agreed: '已同意', disagreed: '已不同意，后续票已建', deferred: '已延后' };
const displayRef = (slug: string) => slug.match(/#\d+$/)?.[0] ?? slug;
export const noteKey = (row: NoteRow) => `${row.profile}/${row.id}`;

const Note = (props: Omit<ListNoteProps, 'className'>) => <ListNote className="jobs-note" {...props} />;

type Mode = { kind: 'idle' } | { kind: 'disagree' | 'defer' } | { kind: 'sending' } | { kind: 'done'; text: string } | { kind: 'error'; text: string };

/** One note with its three answers: 同意, 不同意 (a sentence; a follow-up work item is filed), 延后 (where it is handled later). */
function NoteCard({ row, transport, connectionKey, onResolved }: {
  row: NoteRow; transport: Transport; connectionKey: string; onResolved: (key: string) => void;
}) {
  const [mode, setMode] = useState<Mode>({ kind: 'idle' });
  const [reason, setReason] = useState('');
  const [target, setTarget] = useState<'milestone' | 'wi'>('milestone');
  const [where, setWhere] = useState('');
  const sending = mode.kind === 'sending';

  async function send(change: NoteDecision) {
    setMode({ kind: 'sending' });
    let result: NoteResolveResult;
    try {
      result = await call(transport, 'noteResolve', { key: connectionKey, profile: row.profile, note: row.id, change });
    } catch (error) {
      setMode({ kind: 'error', text: errorText(error) });
      return;
    }
    if (result.kind === 'done') {
      setMode({ kind: 'done', text: doneLabels[result.state] ?? '已处理' });
      onResolved(noteKey(row));
    } else setMode({ kind: 'error', text: result.message });
  }

  const formOpen = mode.kind === 'disagree' || mode.kind === 'defer';
  return <article className="notes-item" data-note={row.id} aria-label={`${kindLabels[row.kind]}：${row.title}`}>
    <div className="notes-item-head">
      <span className="notes-kind" data-kind={row.kind}>{kindLabels[row.kind]}</span>
      {row.state === 'open' && <span className="notes-kind" data-kind="open" title="工单停下时还没收尾整理">未整理</span>}
      <h4>{row.title}</h4>
    </div>
    <p className="notes-meta">{[row.step && `步骤 ${row.step}`, row.round > 0 && `第 ${row.round} 轮`, dateMinute(row.notedAt)].filter(Boolean).join(' · ')}</p>
    {row.body && <p className="notes-body">{row.body}</p>}
    {row.evidence && <pre className="notes-evidence" tabIndex={0} aria-label="证据">{row.evidence}</pre>}
    {mode.kind === 'done' ? <p className="notes-result" role="status">{mode.text}</p> : <>
      {!formOpen && <div className="notes-actions">
        <button type="button" className="shell-button" disabled={sending} onClick={() => void send({ decision: 'agree' })}>同意</button>
        <button type="button" className="shell-button" disabled={sending} onClick={() => { setReason(''); setMode({ kind: 'disagree' }); }}>不同意</button>
        <button type="button" className="shell-button" disabled={sending} onClick={() => { setReason(''); setWhere(''); setMode({ kind: 'defer' }); }}>延后</button>
      </div>}
      {mode.kind === 'disagree' && <form className="notes-form" onSubmit={event => {
        event.preventDefault();
        if (reason.trim()) void send({ decision: 'disagree', reason });
      }}>
        <label>理由（会自动起一张后续票）
          <textarea value={reason} maxLength={500} rows={2} required autoFocus onChange={event => setReason(event.target.value)} />
        </label>
        <div className="notes-actions">
          <button type="submit" className="shell-button" disabled={!reason.trim()}>提交</button>
          <button type="button" className="shell-button" onClick={() => setMode({ kind: 'idle' })}>取消</button>
        </div>
      </form>}
      {mode.kind === 'defer' && <form className="notes-form" onSubmit={event => {
        event.preventDefault();
        if (!where.trim()) return;
        void send({ decision: 'defer', ...(reason.trim() ? { reason } : {}), ...(target === 'milestone' ? { deferMilestone: where } : { deferWi: where }) });
      }}>
        <fieldset>
          <legend>后置处理（必填）</legend>
          <label><input type="radio" name={`defer-${row.id}`} checked={target === 'milestone'} onChange={() => setTarget('milestone')} />里程碑</label>
          <label><input type="radio" name={`defer-${row.id}`} checked={target === 'wi'} onChange={() => setTarget('wi')} />工单</label>
        </fieldset>
        <input type="text" value={where} maxLength={200} required autoFocus aria-label={target === 'milestone' ? '里程碑' : '工单编号'}
          placeholder={target === 'milestone' ? '例如 rc.3' : '例如 项目#12'} onChange={event => setWhere(event.target.value)} />
        <input type="text" value={reason} maxLength={500} aria-label="说明（可选）" placeholder="说明（可选）" onChange={event => setReason(event.target.value)} />
        <div className="notes-actions">
          <button type="submit" className="shell-button" disabled={!where.trim()}>提交</button>
          <button type="button" className="shell-button" onClick={() => setMode({ kind: 'idle' })}>取消</button>
        </div>
      </form>}
      {sending && <p className="notes-result" role="status">正在提交…</p>}
      {mode.kind === 'error' && <p className="notes-result" data-kind="error" role="alert">{mode.text}</p>}
    </>}
  </article>;
}

/**
 * The 「待确认」 tab: the run notes waiting for the owner, grouped by work item — what the step chose or doubted, why,
 * and its evidence — each with 同意 / 不同意 / 延后. `read` is the pane's last read; a concluded note keeps its card,
 * saying what was recorded, until the list is read again (`onResolved` names it, so the counts leave it out).
 */
export function RunNotesList({ read, transport, connectionKey, onResolved, onOpenWorkItem, onOpenSettings }: {
  read?: NotesRead; transport: Transport; connectionKey: string; onResolved: (key: string) => void; onOpenWorkItem?: (wi: string) => void;
  onOpenSettings?: () => void;
}) {
  if (!read) return <div className="jobs-body"><Note kind="loading">正在读取待确认的运行记录…</Note></div>;
  if (read.error !== undefined) return <div className="jobs-body"><Note kind="error" failure={read.failure}>{read.error || '无法读取待确认的运行记录。'}</Note></div>;
  if (read.value.unconfigured) {
    return <div className="jobs-body"><div className="jobs-note">
      <p>尚未关联 AIHub · 项目</p>
      {onOpenSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenSettings}>打开 设置 → AIHub</button>}
    </div></div>;
  }
  const groups = new Map<string, NoteRow[]>();
  for (const row of read.value.rows) {
    const key = `${row.profile}/${row.wi}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return <div className="jobs-body notes-body-list">
    {read.value.reason && <Note kind="loading" failure={read.failure}>{read.value.reason}</Note>}
    {groups.size === 0 ? <Note>没有待确认的条目</Note> : [...groups.entries()].map(([key, rows]) => {
      const first = rows[0]!;
      return <section key={key} className="notes-group" aria-label={`${displayRef(first.slug)} ${first.goal}`}>
        <header className="notes-group-head">
          <h3>{displayRef(first.slug)} {first.goal}</h3>
          {onOpenWorkItem && <button type="button" className="shell-button jobs-link" onClick={() => onOpenWorkItem(first.wi)}>
            <NextIcon />完整工单
          </button>}
        </header>
        {rows.map(row => <NoteCard key={noteKey(row)} row={row} transport={transport} connectionKey={connectionKey} onResolved={onResolved} />)}
      </section>;
    })}
  </div>;
}
