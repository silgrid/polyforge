import { useEffect, useId, useState } from 'react';
import type { SettingsUpdateChannel } from './types.ts';
import { Row, useSettingsAction } from './ui.tsx';
import { readUpdateChannel, saveUpdateChannel } from './workstation-settings-client.ts';

export const channelNames: Record<string, string> = { release: '正式版', rc: '预览版', dev: '开发版' };

/** The host's channel is independent of the Mac app's interface preference. */
export function SettingsHostUpdateChannel() {
  const id = useId();
  const action = useSettingsAction();
  const [state, setState] = useState<SettingsUpdateChannel>();
  const [readError, setReadError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    readUpdateChannel(controller.signal).then(setState, error => {
      if (!controller.signal.aborted) setReadError(error instanceof Error ? error.message : '无法读取更新频道。');
    });
    return () => controller.abort();
  }, []);
  if (!state?.channel && !readError) return null;
  const choices = state?.choices ?? [];
  const choose = (channel: string) => void action.run(async () => {
    setState(await saveUpdateChannel(channel));
  });
  return <Row label="更新频道" htmlFor={id} help="主机的 Bundle 检查使用此频道；不影响 Mac 应用频道。"
    error={action.error || readError}>
    {state?.channel && <select id={id} className="pf-inline-select" value={state.channel}
      disabled={action.pending || choices.length < 2} onChange={event => choose(event.target.value)}>
      {[...choices, ...(choices.includes(state.channel) ? [] : [state.channel])]
        .map(choice => <option key={choice} value={choice} disabled={!choices.includes(choice)}>{channelNames[choice] ?? choice}</option>)}
    </select>}
  </Row>;
}
