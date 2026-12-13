import { usePhone } from '@polyforge/ui/kit/browser';
import { PageHead } from '@polyforge/ui/kit/components';
import { AndroidSigningCertificate, SettingsDevices } from './SettingsDevices.tsx';
import './settings-remote.css';

/*
 * 设置 › 主机 › 对外访问: the phones paired with the shown host (SettingsDevices.tsx) and, on a desktop, the Android app's
 * signing certificate. The host's Tailscale state is 健康检查's row.
 */
export function SettingsRemoteAccess({ connected }: { connected: boolean }) {
  const phone = usePhone();
  return <>
    <PageHead title="对外访问" />
    <section className="pf-settings-remote" aria-label="对外访问">
      <SettingsDevices connected={connected} />
      {connected && !phone && <details className="pf-settings-group pf-settings-remote-advanced">
        <summary>高级</summary>
        <AndroidSigningCertificate />
      </details>}
    </section>
  </>;
}
