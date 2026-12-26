import { sessionLane } from '@polyforge/contract';
import type { NoteKind, WorkComment, WorkNote } from '@polyforge/contract';
import { dateMinute } from '../kit/format.ts';
import { FoldedMarkdown } from '../kit/FoldedMarkdown.tsx';
import { plainLines } from '../kit/plain-lines.ts';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { ListNote, type ListNoteProps } from '../kit/ReadFailure.tsx';

export const Note = (props: Omit<ListNoteProps, 'className'>) => <ListNote className="work-note" {...props} />;

/** A work item's body: a long one shows about a screen's worth (a phone less, so its steps stay in the first screen). */
export const WorkBody = ({ content }: { content: string }) => <FoldedMarkdown className="work-body" text={content} />;

/** The start of a comment a reply answers, as one plain line. */
function excerpt(body: string) {
  const first = plainLines(body)[0] ?? '';
  return first.length > 80 ? `${first.slice(0, 79)}…` : first;
}

/** A work item's comments in time order, each as Markdown; a reply first quotes the comment it answers. */
export function WorkComments({ comments }: { comments: readonly WorkComment[] }) {
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  return <section className="work-card work-comments" aria-label="评论">
    <header><h2>评论</h2><small>{comments.length}</small></header>
    <ol>{comments.map(comment => {
      const target = comment.replyTo !== undefined ? byId.get(comment.replyTo) : undefined;
      return <li key={comment.id} className="work-comment" aria-label={`${comment.author || '未署名'}的评论`}>
        <div className="work-comment-head"><strong>{comment.author || '未署名'}</strong>
          <time dateTime={comment.createdAt}>{dateMinute(comment.createdAt)}</time></div>
        {comment.replyTo !== undefined && <p className="work-comment-reply">{target
          ? <>回复 <strong>{target.author || '未署名'}</strong>（{dateMinute(target.createdAt)}）：{excerpt(target.body)}</>
          : '回复一条较早的评论'}</p>}
        <SafeSessionMarkdown text={comment.body} />
      </li>;
    })}</ol>
  </section>;
}

const kindLabels: Record<NoteKind, string> = {
  decision: '自行决定', question: '待确认', notice: '注意点', out_of_scope: '范围外', risk: '风险',
};
const noteStates: Record<string, string> = { open: '未整理', handled: '已处理', follow_up: '尾巴', dropped: '不处理' };

/**
 * A work item's run notes, oldest first and read-only: what each step recorded, where and when, and the wrap's mark;
 * or why they could not be read.
 */
export function WorkRunNotes({ notes, error, retry }: { notes?: readonly WorkNote[]; error?: string; retry: () => void }) {
  return <section className="work-card work-run-notes" aria-label="运行记录">
    <header><h2>运行记录</h2>{notes && <small>{notes.length}</small>}</header>
    {error ? <Note kind="error" retry={retry}>{error}</Note> : <ol>{(notes ?? []).map(note => {
      return <li key={note.id} className="work-run-note" data-note={note.id} aria-label={`${kindLabels[note.kind]}：${note.title}`}>
        <div className="work-run-note-head">
          <span className="work-run-note-kind" data-kind={note.kind}>{kindLabels[note.kind]}</span>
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
