// 「更新频道」 of the Mac app (polyforgeClient.updateChannel): which distribution channel the app follows for its own
// update, new hosts' installer, host images and shared AIHubs. Saved in the app on this Mac, whichever host shows;
// absent outside the Mac app. The host's own channel is the host's setting, not this one. 开发版 is listed only while the
// shown host is eligible (app-channel-eligibility.ts); a saved 开发版 reads and shows as 预览版 otherwise.
import { useEffect, useState } from 'react';
import { UPDATE_CHANNEL_LABELS, UPDATE_CHANNELS } from '../../shared/client-app-bridge.ts';
import type { UpdateChannel } from '../../shared/client-app-bridge.ts';
import { checkDevEligible, useDevEligible } from '../app-channel-eligibility.ts';
import { clientApp } from '../client-workstations.ts';
import { InlineRadio } from './inline.tsx';
import { Section } from './ui.tsx';

const options = (dev: boolean) => UPDATE_CHANNELS.filter(value => dev || value !== 'dev').map(value => ({ value, label: UPDATE_CHANNEL_LABELS[value] }));

export function SettingsUpdateChannel() {
  const bridge = clientApp()?.updateChannel;
  const [channel, setChannel] = useState<UpdateChannel>();
  const dev = useDevEligible();
  useEffect(() => {
    let live = true;
    void bridge?.get().then(value => { if (live) setChannel(value); }).catch(() => {});
    void checkDevEligible();
    return () => { live = false; };
  }, [bridge]);
  if (!bridge) return null;
  return <Section title="Mac 应用" scope="device">
    <InlineRadio label="更新频道" className="pf-settings-row" value={channel === 'dev' && !dev ? 'rc' : channel} options={options(dev)}
      description="应用更新、新建主机的安装包、主机镜像和 AIHub 升级都从这个频道取。只往新版本升级：换到较旧的频道时，等它发布更新的版本。"
      onChange={channel === undefined ? undefined : async value => {
        const result = await bridge.set(value as UpdateChannel);
        if (!result.ok) throw new Error(result.message);
        setChannel(value as UpdateChannel);
      }} />
  </Section>;
}
