// 「更新频道」 of the Mac app (polyforgeClient.updateChannel): which distribution channels the app follows for its own
// update, new hosts' installer, host images and shared AIHubs. Saved in the app on this Mac, whichever host shows;
// absent outside the Mac app. The host's own channel is the host's setting, not this one. 开发版 is listed only in a
// 开发版 app.
import { useEffect, useState } from 'react';
import { UPDATE_CHANNEL_LABELS } from '../../shared/client-app-bridge.ts';
import type { ChannelName } from '../../shared/client-app-bridge.ts';
import { clientApp } from '../client-workstations.ts';
import { InlineRadio } from '@polyforge/ui/kit/components';
import { Section } from '@polyforge/ui/kit/components';

export function SettingsUpdateChannel() {
  const bridge = clientApp()?.updateChannel;
  const [state, setState] = useState<{ channel: ChannelName; choices: ChannelName[] }>();
  useEffect(() => {
    let live = true;
    void bridge?.get().then(value => { if (live) setState(value); }).catch(() => {});
    return () => { live = false; };
  }, [bridge]);
  if (!bridge) return null;
  const options = (state?.choices ?? []).map(value => ({ value, label: UPDATE_CHANNEL_LABELS[value] }));
  const fixed = state?.choices.length === 1 && state.choices[0] === 'dev';
  return <Section title="Mac 应用" scope="device">
    <InlineRadio label="更新频道" className="pf-settings-row" value={state?.channel} options={options}
      disabled={fixed}
      description={fixed ? '开发版只从开发频道读取主机版本和应用更新，不能更改。'
        : '应用更新取这个频道和比它稳定的频道里最新的版本；新建主机的安装包、主机镜像和 AIHub 升级从这个频道取。只往新版本升级，不降级。'}
      onChange={state === undefined || fixed ? undefined : async value => {
        const next = value as ChannelName;
        const result = await bridge.set(next);
        if (!result.ok) throw new Error(result.message);
        setState({ ...state, channel: next });
      }} />
  </Section>;
}
