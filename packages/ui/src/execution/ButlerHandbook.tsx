import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute } from '@polyforge/ui/kit/browser';
import { readHandbook, restoreHandbook, saveHandbook, type Handbook, type HandbookPart } from './butler-client.ts';
import { Button, SettingBlock } from '@polyforge/ui/kit/components';
import { Under } from '../kit/settings/rows.tsx';

type Part = HandbookPart;
const labels: Record<Part, string> = {
  ticketMemory: '项目手册', common: '通用手册', ticket: '票管家手册' };
const parts: readonly Part[] = ['ticketMemory', 'common', 'ticket'];
const isProjectBook = (part: Part): part is 'ticketMemory' => part === 'ticketMemory';

/**
 * 「手册」 of one project's ticket butlers, opened under its row: the project's own book (kept in AIHub, shared by its members) and this
 * host's copy of the two shipped parts, shared by every project on it, each of which can go back to its shipped one. A ticket butler reads them when
 * its process starts.
 */
export function ButlerHandbook({ cell, project }: { cell: string; project: string }) {
  const [part, setPart] = useState<Part>('ticketMemory');
  const [read, setRead] = useState<{ value?: Handbook; error?: string }>();
  const [drafts, setDrafts] = useState<Partial<Record<Part, string>>>({});
  const [state, setState] = useState<{ busy?: true; note?: string; error?: string }>({});
  useEffect(() => {
    const controller = new AbortController();
    void readHandbook(cell, project, controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [cell, project]);
  const value = read?.value;
  const text = drafts[part] ?? value?.[part].text ?? '';
  const unsaved = (item: Part) => value !== undefined && drafts[item] !== undefined && drafts[item] !== value[item].text;
  function restore() {
    if (isProjectBook(part)) return;
    void act(() => restoreHandbook(cell, project, part), '已恢复出厂版本');
  }

  async function act(run: () => Promise<Handbook>, note: string) {
    setState({ busy: true });
    try {
      const next = await run();
      setRead({ value: next });
      setDrafts(current => ({ ...current, [part]: undefined }));
      setState({ note });
    } catch (error) { setState({ error: errorText(error) }); }
  }

  const facts = value && (isProjectBook(part) ? value[part].updatedAt && `最近更新 ${dateMinute(value[part].updatedAt)}`
    : ['本机所有项目共用', value[part].modified && '已修改', value[part].factoryUpdated && '出厂有更新'].filter(Boolean).join(' · '));
  return <Under label="手册内容"><SettingBlock className="butler-handbook">
    <div className="pf-inline-segments" role="radiogroup" aria-label="手册">
      {parts.map(item => <label key={item} data-checked={part === item || undefined}>
        <input type="radio" name="handbook-part" checked={part === item} onChange={() => { setPart(item); setState({}); }} />
        <span>{labels[item]}</span></label>)}
    </div>
    {!read ? <p role="status">正在读取手册…</p> : read.error !== undefined ? <p className="pf-settings-error" role="alert">无法读取手册：{read.error}</p>
      : <textarea className="butler-handbook-text" aria-label={labels[part]} value={text} rows={12}
        onKeyDown={event => { if (event.key === 'Escape' && parts.some(unsaved)) event.preventDefault(); }}
        onChange={event => { const next = event.target.value; setDrafts(current => ({ ...current, [part]: next })); setState({}); }} />}
    <div className="butler-handbook-foot">
      {state.error ? <p className="pf-settings-error" role="alert">{state.error}</p> : <p className="pf-settings-muted" role="status">{state.busy ? '正在保存…' : state.note ?? facts}</p>}
      {value && !isProjectBook(part) && value[part].modified && <Button size="small" disabled={state.busy} onClick={restore}>恢复出厂</Button>}
      <Button size="small" kind="primary" disabled={!unsaved(part) || state.busy}
        onClick={() => void act(() => saveHandbook(cell, project, part, text), '已保存，票管家下次启动时生效')}>保存</Button>
    </div>
  </SettingBlock></Under>;
}
