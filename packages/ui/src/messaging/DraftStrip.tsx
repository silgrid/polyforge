import { useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { MessageDraft } from '@polyforge/contract/host';
import { useClosed } from '../kit/ui/index.ts';

/** Where the text of a written draft is: in the message box, or `waiting` beside words of the owner's or an empty box. */
export type DraftPlace = 'box' | 'waiting' | 'left';

function words({ state, sessionName, reason }: MessageDraft, place: DraftPlace, marked: boolean): string {
  const who = `会话「${sessionName}」`;
  if (state === 'working') return `${who}正在处理`;
  if (state === 'unwritten') return `${who}没写出来${reason ? `：${reason}` : ''}`;
  return place === 'box' ? `${who}写的，可以改${marked ? '；发出后会标「AI 生成」' : ''}` : place === 'waiting' ? `${who}写好了，没动你写的字` : `${who}写好了`;
}

/** Over the message box: how the reply a session drafts for this chat stands, and what the owner does about it. */
export function DraftStrip({ draft, place, marked, onUse, onOpen, onEnd }: {
  draft: MessageDraft; place: DraftPlace;
  /** The AIHub keeps the mark of what a session wrote. */
  marked: boolean; onUse: () => void; onOpen: () => void; onEnd: () => Promise<void>;
}) {
  const [ending, setEnding] = useState(false);
  /** What went wrong, while the draft stands as it did then. */
  const [failed, setFailed] = useState<{ state: MessageDraft['state']; error: string }>();
  const closed = useClosed();
  const working = draft.state === 'working';
  async function end() {
    setEnding(true);
    setFailed(undefined);
    try { await onEnd(); }
    catch (caught) { if (!closed.current) setFailed({ state: draft.state, error: `${working ? '没有停下' : '没有收起来'}：${errorText(caught)}` }); }
    finally { if (!closed.current) setEnding(false); }
  }
  return <div className="team-messages-strip" data-running-text={!working || undefined} role="group" aria-label="AI 起草">
    {working && <span className="team-messages-spinner" aria-hidden="true" />}
    <span role="status">{words(draft, place, marked)}</span>
    {draft.state === 'written' && place !== 'box' && <button type="button" className="shell-button team-messages-link" onClick={onUse}><b>换成它写的</b></button>}
    <span className="team-messages-strip-end">
      {/* A question that never reached the session left nothing in it to go on with. */}
      {draft.reason === undefined && <button type="button" className="shell-button team-messages-link" onClick={onOpen}>打开会话</button>}
      <button type="button" className="shell-button team-messages-link" disabled={ending} onClick={() => void end()}>{working ? '停止' : '不要了'}</button>
    </span>
    {failed?.state === draft.state && <p role="alert">{failed.error}</p>}
  </div>;
}
