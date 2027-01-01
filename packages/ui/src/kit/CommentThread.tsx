import { useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import { errorText } from '@polyforge/contract';
import type { ThreadComment } from '@polyforge/contract';
import { FoldedMarkdown } from './FoldedMarkdown.tsx';
import { dateMinute } from './format.ts';
import { hostJson, outcomeUnknown } from './host-login.ts';
import { continueMarkdownLists } from './markdown-list-continuation.ts';
import { plainLines } from './plain-lines.ts';
import { Button, ErrorDetail } from './ui/index.ts';
import { UnsentDraftContext } from './unsent-draft.ts';
import './comment-thread.css';

type Draft = { text: string; replyTo?: ThreadComment; sending?: true; settled?: true; error?: string };

const empty: Draft = { text: '' };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function keep(path: string, draft: Draft) {
  drafts.set(path, draft);
  for (const listener of listeners) listener();
}

const excerpt = (body: string) => plainLines(body).join(' ');

/** `path` takes the comment and names the draft; `place` goes with it to say which AIHub and project. */
export function CommentThread({ path, place, comments, reload, className = '', onOpenRunning }: {
  path: string; place: Readonly<Record<string, string>>; comments: readonly ThreadComment[]; reload: () => void; className?: string;
  onOpenRunning?: () => void;
}) {
  const draft = useSyncExternalStore(subscribe, () => drafts.get(path) ?? empty);
  const { text, replyTo, sending, settled, error } = draft;
  const report = useContext(UnsentDraftContext);
  const unsent = Boolean(text.trim());
  // Not taken back on leaving: the words are still held, and a reload of the page would lose them.
  useEffect(() => { report?.(path, unsent ? '评论' : undefined); }, [report, path, unsent]);
  useEffect(() => {
    if (!settled) return;
    keep(path, { ...draft, settled: undefined });
    reload();
  }, [settled]);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const attach = useCallback((node: HTMLTextAreaElement | null) => {
    box.current = node;
    return continueMarkdownLists(node);
  }, []);
  const byId = new Map(comments.map(comment => [comment.id, comment]));

  function reply(comment?: ThreadComment) {
    keep(path, { ...draft, replyTo: comment });
    box.current?.focus();
  }
  async function send() {
    keep(path, { text, replyTo, sending: true });
    try {
      await hostJson(path, { method: 'POST', body: { ...place, body: text, ...(replyTo && { replyTo: replyTo.id }) } });
      keep(path, { text: '', settled: true });
      report?.(path);
    } catch (failure) {
      keep(path, { text, replyTo, settled: true, error: outcomeUnknown(failure) ? '没有收到回音，可能已经发出去了，先看看上面有没有' : errorText(failure) });
    }
  }

  return <section className={`comment-thread ${className}`} aria-label="评论">
    <header><h2>评论</h2>{comments.length > 0 && <small>{comments.length}</small>}</header>
    {comments.length ? <ol>{comments.map(comment => {
      const target = comment.replyTo && byId.get(comment.replyTo);
      return <li key={comment.id} className="comment-row" aria-label={`${comment.author}的评论`}>
        <div className="comment-head"><strong>{comment.author}</strong>
          {comment.aiDrafted && <span className="comment-ai">AI 生成</span>}
          <time dateTime={comment.createdAt}>{dateMinute(comment.createdAt)}</time>
          <button type="button" className="shell-button comment-link" data-tap="wide" aria-label={`回复 ${comment.author}`} disabled={sending}
            onClick={() => reply(comment)}>回复</button></div>
        {target && <div className="comment-quote"><p>回复 <strong>{target.author}</strong>（{dateMinute(target.createdAt)}）：{excerpt(target.body)}</p></div>}
        <FoldedMarkdown className="comment-body" text={comment.body} />
      </li>;
    })}</ol> : <p className="comment-none">暂无评论</p>}
    <form className="comment-form" onSubmit={event => { event.preventDefault(); void send(); }}>
      {replyTo && <div className="comment-replying"><p>回复 {replyTo.author}：{excerpt(replyTo.body)}</p>
        <button type="button" className="shell-button comment-link" data-tap="wide" disabled={sending} onClick={() => reply()}>取消</button></div>}
      <textarea ref={attach} rows={2} aria-label="写一条评论" placeholder="写一条评论…" value={text} readOnly={sending}
        onChange={event => keep(path, { text: event.target.value, replyTo })} />
      <div className="comment-send">
        {onOpenRunning && <p>这张工单正在运行，看不到评论。要对它说话，请前往<span className="comment-running">「<button type="button" onClick={onOpenRunning}>运行中的工作流</button>」</span>里的对话。</p>}
        <Button kind="primary" type="submit" busy={sending} disabled={!unsent}>评论</Button>
      </div>
      {error && <ErrorDetail className="comment-error">{error}</ErrorDetail>}
    </form>
  </section>;
}
