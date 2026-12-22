import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute } from '@polyforge/ui/kit/browser';
import { readHandbook, restoreHandbook, saveHandbook, type Handbook, type HandbookPart } from './butler-client.ts';
import { Button, Dialog } from '@polyforge/ui/kit/components';

type Part = HandbookPart;
const labels: Record<Part, string> = {
  memory: '项目手册 · 项目管家', ticketMemory: '项目手册 · 票管家',
  common: '通用手册', project: '项目管家手册', ticket: '票管家手册' };
const parts: readonly Part[] = ['memory', 'ticketMemory', 'common', 'project', 'ticket'];
const isProjectBook = (part: Part): part is 'memory' | 'ticketMemory' => part === 'memory' || part === 'ticketMemory';

/**
 * 「手册」 of one project's butlers: each role's own project book (kept in AIHub, shared by the project's members) and
 * this host's copy of the three shipped parts, each of which can go back to its shipped one. The butlers reload them at
 * their next process start.
 */
export function ButlerHandbook({ cell, project, onClose }: { cell: string; project: string; onClose: () => void }) {
  const [part, setPart] = useState<Part>('memory');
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
  const changed = value !== undefined && drafts[part] !== undefined && drafts[part] !== value[part].text;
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

  return <Dialog title={`${project} 的管家手册`} size="large" onClose={onClose} className="butler-handbook"
    footer={<>
      {!isProjectBook(part) && <Button disabled={!value?.[part].modified || state.busy} onClick={restore}>恢复出厂</Button>}
      <Button kind="primary" disabled={!changed || state.busy}
        onClick={() => void act(() => saveHandbook(cell, project, part, text), '已保存，下次管家进程拉起时生效（经交接换代）')}>保存</Button>
    </>}>
    <div className="butler-handbook-parts" role="radiogroup" aria-label="手册部分">
      {parts.map(item => <label key={item}>
        <input type="radio" name="handbook-part" checked={part === item} onChange={() => { setPart(item); setState({}); }} />
        {labels[item]}</label>)}
    </div>
    {!read ? <p role="status">正在读取手册…</p> : read.error !== undefined ? <p className="run-error" role="alert">无法读取手册：{read.error}</p> : <>
      <p className="run-muted">{isProjectBook(part)
        ? `存在 AIHub，项目成员共用${value![part].updatedAt ? ` · 最近更新 ${dateMinute(value![part].updatedAt)}` : ''}`
        : `本机副本，随主机版本发布${value![part].modified ? ' · 已修改' : ''}${value![part].factoryUpdated ? ' · 出厂有更新' : ''}`}</p>
      <textarea className="butler-handbook-text" aria-label={labels[part]} value={text} rows={18}
        onChange={event => { const next = event.target.value; setDrafts(current => ({ ...current, [part]: next })); setState({}); }} />
    </>}
    {state.error ? <p className="run-error" role="alert">{state.error}</p> : <p className="run-muted" role="status">{state.busy ? '正在保存…' : state.note ?? ''}</p>}
  </Dialog>;
}
