import { usePhone } from '@polyforge/ui/kit/browser';
import { ObjectPage } from '@polyforge/ui/kit/components';
import { SettingsMobileAccess } from '@polyforge/ui/host';
import { SettingsDevices } from './SettingsDevices.tsx';
import './settings-remote.css';

export function SettingsRemoteAccess({ connected }: { connected: boolean }) {
  const phone = usePhone();
  return <ObjectPage title="对外访问">
    <div className="pf-settings-remote">
      {!phone && <SettingsMobileAccess />}
      <SettingsDevices connected={connected} />
    </div>
  </ObjectPage>;
}
