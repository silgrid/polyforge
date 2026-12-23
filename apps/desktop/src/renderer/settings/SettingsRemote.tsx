import { usePhone } from '@polyforge/ui/kit/browser';
import { Advanced, PageBody, PageHead } from '@polyforge/ui/kit/components';
import { SettingsMobileAccess } from '@polyforge/ui/host';
import { AndroidSigningCertificate, SettingsDevices } from './SettingsDevices.tsx';
import './settings-remote.css';

/*
 * 设置 › 主机 › 对外访问: the phones paired with the shown host (SettingsDevices.tsx) and, on a desktop, the Android app's
 * signing certificate. This Mac's own host also shows its built-in Tailscale node (SettingsMobileAccess), the phones'
 * way in; the host's Tailscale state is 健康检查's row.
 */
export function SettingsRemoteAccess({ connected }: { connected: boolean }) {
  const phone = usePhone();
  return <PageBody>
    <PageHead title="对外访问" />
    <div className="pf-settings-remote">
      {!phone && <SettingsMobileAccess />}
      <SettingsDevices connected={connected} />
      {connected && !phone && <Advanced className="pf-settings-remote-advanced">
        <AndroidSigningCertificate />
      </Advanced>}
    </div>
  </PageBody>;
}
