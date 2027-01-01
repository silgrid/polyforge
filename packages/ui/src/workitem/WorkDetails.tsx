import { sessionLane } from '@polyforge/contract';
import type { NoteKind, WorkComment, WorkJira, WorkNote } from '@polyforge/contract';
import { dateMinute } from '../kit/format.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { ListNote, type ListNoteProps } from '../kit/ReadFailure.tsx';

export const Note = (props: Omit<ListNoteProps, 'className'>) => <ListNote className="work-note" {...props} />;

export const WorkBody = ({ content }: { content: string }) => <FoldedMarkdown className="work-body" text={content} />;

export function JiraIssue({ jira: { key, url, error } }: { jira: WorkJira }) {
  if (!key) return error ? `创建失败：${error}。` : '正在创建…';
  return <><a href={url} target="_blank" rel="noreferrer">{key} ↗</a>{error && <span>同步失败：{error}。会自动重试。</span>}</>;
}

export function WorkAutoRecords({ comments }: { comments: readonly WorkComment[] }) {
  return <details className="work-card work-auto-records" aria-label="自动记录">
    <summary className="pf-disclosure"><h2>自动记录</h2><small>{comments.length}</small></summary>
    <ol>{comments.map(comment => <li key={comment.id} className="work-auto-record">
      <time dateTime={comment.createdAt}>{dateMinute(comment.createdAt)}</time>
      <SafeSessionMarkdown text={comment.body} />
    </li>)}</ol>
  </details>;
}

const kindLabels: Record<NoteKind, string> = {
  decision: '自行决定', question: '待确认', notice: '注意点', out_of_scope: '范围外', risk: '风险',
};
const noteStates: Record<string, string> = { open: '未整理', handled: '已处理', follow_up: '尾巴', dropped: '不处理' };

export function WorkRunNotes({ notes, error, retry }: { notes?: readonly WorkNote[]; error?: string; retry: () => void }) {
  return <section className="work-card work-run-notes" aria-label="运行记录">
    <header><h2>运行记录</h2>{notes && <small>{notes.length}</small>}</header>
    {error ? <Note kind="error" retry={retry}>{error}</Note> : <ol>{(notes ?? []).map(note => {
      return <li key={note.id} className="work-run-note" data-note={note.id} aria-label={`${kindLabels[note.kind]}：${note.title}`}>
        <div className="work-run-note-head">
          <span className="pf-tag" data-tone={note.kind === 'notice' || note.kind === 'out_of_scope' ? undefined : 'amber'}>{kindLabels[note.kind]}</span>
          <strong>{note.title}</strong>
          <span className="work-run-note-state" data-state={note.state}>{noteStates[note.state] ?? note.state}</span>
        </div>
        <p className="work-run-note-meta">{[note.step === sessionLane ? '会话记的' : note.step && `步骤 ${note.step}`, note.round && `第 ${note.round} 轮`, dateMinute(note.notedAt)]
          .filter(Boolean).join(' · ')}</p>
        {note.body && <p className="work-run-note-body">{note.body}</p>}
        {note.evidence && <pre className="work-run-note-evidence" role="region" tabIndex={0} aria-label="证据">{note.evidence}</pre>}
        {note.markReason && <p className="work-run-note-outcome">收尾：{note.markReason}</p>}
      </li>;
    })}</ol>}
  </section>;
}
