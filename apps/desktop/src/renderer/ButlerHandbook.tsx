import { useEffect, useState } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import { dateMinute } from '@polyforge/ui/kit/browser';
import { readHandbook, restoreHandbook, saveHandbook } from './butler-client.ts';
import type { Handbook } from './butler-client.ts';
import { Button, Dialog } from '@polyforge/ui/kit/components';

type Part = 'project' | 'general';

/**
 * 「手册」 of one project's butler: the project part (kept in AIHub, shared by the project's members) and this host's copy
 * of the general part, which can go back to the shipped one. The butler reloads both at its next wake.
 */
export function ButlerHandbook({ cell, project, onClose }: { cell: string; project: string; onClose: () => void }) {
  const [part, setPart] = useState<Part>('project');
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
      {part === 'general' && <Button disabled={!value?.general.modified || state.busy}
        onClick={() => void act(() => restoreHandbook(cell, project), '已恢复出厂版本')}>恢复出厂</Button>}
      <Button kind="primary" disabled={!changed || state.busy}
        onClick={() => void act(() => saveHandbook(cell, project, part, text), '已保存，管家下次醒来时读取')}>保存</Button>
    </>}>
    <div className="butler-handbook-parts" role="radiogroup" aria-label="手册部分">
      {(['project', 'general'] as const).map(item => <label key={item}>
        <input type="radio" name="handbook-part" checked={part === item} onChange={() => { setPart(item); setState({}); }} />
        {item === 'project' ? '项目手册' : '通用手册'}</label>)}
    </div>
    {!read ? <p role="status">正在读取手册…</p> : read.error !== undefined ? <p className="run-error" role="alert">无法读取手册：{read.error}</p> : <>
      <p className="run-muted">{part === 'project'
        ? `存在 AIHub，项目成员共用${value!.project.updatedAt ? ` · 最近更新 ${dateMinute(value!.project.updatedAt)}` : ''}`
        : `本机副本，随主机版本发布${value!.general.modified ? ' · 已修改' : ''}${value!.general.factoryUpdated ? ' · 出厂有更新' : ''}`}</p>
      <textarea className="butler-handbook-text" aria-label={part === 'project' ? '项目手册' : '通用手册'} value={text} rows={18}
        onChange={event => { const next = event.target.value; setDrafts(current => ({ ...current, [part]: next })); setState({}); }} />
    </>}
    {state.error ? <p className="run-error" role="alert">{state.error}</p> : <p className="run-muted" role="status">{state.busy ? '正在保存…' : state.note ?? ''}</p>}
  </Dialog>;
}
