import { useState } from 'react';
import type { ComponentType } from 'react';
import type { Session } from '../shared/contract.ts';
import { pickerRows, readableTitle } from './pane-picker.ts';

type PickerIcon = ComponentType<{ name: 'session' | 'arrow' | 'search' }>;

/**
 * 「在当前窗格打开会话」's body: a search over the sessions, each row a title of at most two lines over one line of
 * workspace · Harness · status, so a long title grows its own row and never covers the next.
 */
export function SessionPicker({ rows, describe, status, onOpen, icon: Icon }: {
  rows: Session[];
  /** Workspace · Harness. */
  describe: (row: Session) => string;
  /** Where else it is open (「已在窗格 2 打开」), if anywhere. */
  status: (row: Session) => string | undefined;
  onOpen: (row: Session) => void;
  icon: PickerIcon;
}) {
  const [term, setTerm] = useState('');
  const { live, deleted } = pickerRows(rows, term, describe);
  const row = (item: Session) => {
    const note = status(item);
    return <button type="button" className="shell-button" key={item.id} title={item.title} onClick={() => onOpen(item)}>
      <Icon name="session" /><span><strong>{readableTitle(item.title)}</strong>
        <small>{describe(item)}{note && ` · ${note}`}</small></span><Icon name="arrow" />
    </button>;
  };
  return <div className="pane-session-picker">
    <label className="pane-session-search"><Icon name="search" />
      <input type="search" aria-label="搜索会话" placeholder="搜索会话" value={term} onChange={event => setTerm(event.target.value)} /></label>
    <div className="pane-session-rows">
      {live.map(row)}
      {deleted.length > 0 && <section aria-label="已删除的工作空间">
        <h3>已删除的工作空间</h3>
        {deleted.map(row)}
      </section>}
      {!live.length && !deleted.length && <p className="muted">{rows.length ? '没有匹配的会话' : '暂无会话'}</p>}
    </div>
  </div>;
}
