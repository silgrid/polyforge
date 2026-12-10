import { useEffect, useId, useState } from 'react';
import type { SettingsHostInfo } from './types.ts';
import { Row, useSettingsAction } from './ui.tsx';
import { readHostInfo, saveHostInfo } from './workstation-settings-client.ts';

export const channelNames: Record<string, string> = { release: '正式版', rc: '预览版', dev: '开发版' };

/** The host's 开发版 and channel are independent of the Mac app's interface preference. */
export function SettingsHostUpdateChannel() {
  const id = useId();
  const devId = useId();
  const action = useSettingsAction();
  const [state, setState] = useState<SettingsHostInfo>();
  const [readError, setReadError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    readHostInfo(controller.signal).then(setState, error => {
      if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : '无法读取更新频道。');
    });
    return () => controller.abort();
  }, []);
  if (!state?.channel && !readError) return null;
  const choices = state?.choices ?? [];
  const save = (change: { dev?: boolean; channel?: string }) => void action.run(async () => {
    setState(await saveHostInfo(change));
  });
  return <>
    {state?.channel && <Row label="开发版" htmlFor={devId} help="开发版主机可以选开发版频道。">
      <input id={devId} className="pf-settings-switch" type="checkbox" role="switch" checked={state.dev === true}
        disabled={action.pending} onChange={event => save({ dev: event.target.checked })} />
    </Row>}
    <Row label="更新频道" htmlFor={id} help="主机取此频道和比它稳定的频道里最新的 Bundle，在后台下载好；不影响 Mac 应用频道。"
      error={action.error || readError}>
      {state?.channel && <select id={id} className="pf-inline-select" value={state.channel}
        disabled={action.pending || choices.length < 2} onChange={event => save({ channel: event.target.value })}>
        {choices.map(choice => <option key={choice} value={choice}>{channelNames[choice] ?? choice}</option>)}
      </select>}
    </Row>
  </>;
}
