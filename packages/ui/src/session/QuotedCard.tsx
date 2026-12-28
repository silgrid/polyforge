import { useId, useState } from 'react';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import { SessionIcon } from '../kit/SessionIcon.tsx';
import type { QuotedMessage } from './quoted-message.ts';

/** `count`: how many letters, shown from two on. */
export function QuotedCard({ quoted: { title, body }, count = 1, onRemove }: {
  quoted: Pick<QuotedMessage, 'title' | 'body'>; count?: number; onRemove?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return <div className="session-quoted">
    <ul className="session-references" aria-label="附上的原文"><li>
      {onRemove && <button type="button" aria-label="移除来信" title="移除来信" onClick={onRemove}><SessionIcon name="close" /></button>}
      <button type="button" className="session-quoted-title" aria-expanded={open} aria-controls={open ? bodyId : undefined}
        title={open ? '收起原文' : '看原文'} onClick={() => setOpen(!open)}>{title}{count > 1 && `（${count} 封）`}</button>
    </li></ul>
    {open && <div id={bodyId} className="session-quoted-body" role="region" aria-label="原文" tabIndex={0}><SafeSessionMarkdown text={body} asWritten /></div>}
  </div>;
}
