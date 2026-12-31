import { useCallback, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute, useScopedRead } from '@polyforge/ui/kit/browser';
import { readHandbook, saveHandbook } from './butler-client.ts';
import { Button, SettingBlock, useUnsavedText } from '@polyforge/ui/kit/components';
import { Under } from '../kit/settings/rows.tsx';

export function ButlerHandbook({ cell, project }: { cell: string; project: string }) {
  const read = useCallback((signal: AbortSignal) => readHandbook(cell, project, signal), [cell, project]);
  const { current, wrote } = useScopedRead(JSON.stringify([cell, project]), true, read, errorText);
  const [draft, setDraft] = useState<string>();
  const [state, setState] = useState<{ busy?: true; note?: string; error?: string }>({});
  const value = current?.data?.ticketMemory;
  const text = draft ?? value?.text ?? '';
  const unsaved = value !== undefined && draft !== undefined && draft !== value.text;
  useUnsavedText(unsaved ? '项目手册' : '');

  async function save() {
    setState({ busy: true });
    try {
      const next = await saveHandbook(cell, project, text);
      wrote(() => next);
      setDraft(undefined);
      setState({ note: '已保存，启动智能体下次启动时生效' });
    } catch (error) { setState({ error: errorText(error) }); }
  }

  return <Under label="手册内容"><SettingBlock className="butler-handbook">
    {!current ? <p role="status">正在读取手册…</p> : current.failure !== undefined ? <p className="pf-settings-error" role="alert">无法读取手册：{current.failure}</p>
      : <textarea className="butler-handbook-text" aria-label="项目手册" value={text} rows={12} readOnly={state.busy}
        onChange={event => { setDraft(event.target.value); setState({}); }} />}
    <div className="butler-handbook-foot">
      {state.error ? <p className="pf-settings-error" role="alert">{state.error}</p> : <p className="pf-settings-muted" role="status">
        {state.busy ? '正在保存…' : state.note ?? (value?.updatedAt && `最近更新 ${dateMinute(value.updatedAt)}`)}</p>}
      <Button size="small" kind="primary" disabled={!unsaved || state.busy} onClick={() => void save()}>保存</Button>
    </div>
  </SettingBlock></Under>;
}
