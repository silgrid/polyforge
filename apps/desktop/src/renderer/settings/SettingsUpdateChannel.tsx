// 「更新频道」 of the Mac app (polyforgeClient.updateChannel): which distribution channels the app follows for its own
// update, new hosts' installer, host images and shared AIHubs. Saved in the app on this Mac, whichever host shows;
// absent outside the Mac app. The host's own channel is the host's setting, not this one. 开发版 is listed only in a
// 开发版 app.
import { useEffect, useState } from 'react';
import { UPDATE_CHANNEL_LABELS } from '../../shared/client-app-bridge.ts';
import type { ChannelName } from '../../shared/client-app-bridge.ts';
import { clientApp } from '../client-workstations.ts';
import { InlineRadio } from '@polyforge/ui/kit/components';
import { SettingBlock, SettingRow, SettingsSection, ScopeTag } from '@polyforge/ui/kit/components';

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
  return <SettingsSection title="Mac 应用" actions={<ScopeTag scope="device" />}>
    <SettingRow label="更新频道" help="应用更新、新建主机和 AIHub 升级都从这个频道取最新版，只升不降。">
      <InlineRadio label="更新频道" layout="bare" value={state?.channel} options={options} disabled={fixed}
        onChange={state === undefined || fixed ? undefined : async value => {
          const next = value as ChannelName;
          const result = await bridge.set(next);
          if (!result.ok) throw new Error(result.message);
          setState({ ...state, channel: next });
        }} />
    </SettingRow>
    {fixed && <SettingBlock><p className="pf-settings-note" role="note">开发版固定用开发频道。</p></SettingBlock>}
  </SettingsSection>;
}
