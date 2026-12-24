import { useEffect, useState } from 'react';
import { encode } from 'uqr';
import { usePoll } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, FoldRow, InlineField, InlineSwitch, SettingBlock, SettingRow, SettingsSection, StatusBadge, useFold } from '@polyforge/ui/kit/components';
import type { MobileAccessBridge, MobileAccessResult, MobileAccessState } from '@polyforge/ui/kit/browser';

/*
 * 设置 › 主机 › 对外访问 › 手机's own network: the Mac app's built-in Tailscale node
 * (packages/ui/src/kit/page-bridge.ts MobileAccessBridge, the app's main/darwin-host-app.ts). The switch is host.json's
 * `tailscaleEnabled`; off stops the node, hides its 健康检查 row and leaves the phones without a way in. Logging in opens
 * the system browser, then the app configures Serve and rewrites the host's origin to the ts.net name; the pairing QR
 * code below then carries that address. A browser, a phone and an older app have no bridge: nothing shows. The state is
 * read on the app's own answer only — this page polls it while it is open.
 *
 * A remote Linux host instead pins its own self-signed certificate, which iPhone's Safari only opens after it is
 * installed and fully trusted: such a host (and only it) shows the download and steps below, before the pairing QR
 * code the phone then scans.
 */

const pollMs = 2_000;
/** What this page may call of window.polyforgeClient (the app's bridge defines the rest elsewhere). */
type Bridge = { mobileAccess?: MobileAccessBridge; workstations?: { list(): Promise<readonly { current: boolean; local: boolean }[]> } };
const app = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/** The node's phase in one sentence; 'serving' carries the phones' address, the rest say what to do. */
export function mobileAccessText(state: MobileAccessState): { text: string; tone?: 'green' | 'amber' | 'red' } {
  switch (state.phase) {
    case 'off': return { text: '已关闭。', tone: 'amber' };
    case 'wait-login': return { text: '请在浏览器中完成 Tailscale 登录；下方可重新打开登录页。' };
    case 'publish': return { text: '登录完成，正在配置对外访问（Serve 与主机地址）…' };
    case 'signed-out': return { text: '内置 Tailscale 节点尚未登录。' };
    case 'not-running': return { text: '内置 Tailscale 节点尚未运行或等待批准。', tone: 'amber' };
    case 'no-certificate': return { text: 'tailnet 未启用 HTTPS 证书，手机无法经 ts.net 访问。', tone: 'red' };
    case 'serve-unavailable': return { text: '有 HTTPS 证书域名，但无法读取 Serve 配置。', tone: 'amber' };
    case 'serve-not-ready': return { text: '有 HTTPS 证书域名，但页面和预览的 HTTPS Serve 未正确配置。', tone: 'amber' };
    case 'serving': return { text: `手机可经 ${state.dnsName ? `https://${state.dnsName}` : 'ts.net 地址'} 访问；下方「添加手机」的二维码即是该地址。`, tone: 'green' };
    default: return { text: '无法读取内置 Tailscale 节点的状态。', tone: 'amber' };
  }
}

/** A link as a QR code for a phone to scan: black on white in either theme, as cameras read it best. The host
 * pages may not read the settings module tree, so this is settings/qr.ts's own encoding, uqr (MIT, no dependencies)
 * with error correction M and a two-module quiet zone, run together into one path. */
function certQrPath(value: string): { size: number; path: string } {
  const { size, data } = encode(value, { ecc: 'M', border: 2 });
  let path = '';
  data.forEach((row, y) => {
    for (let x = 0; x < size; x++) {
      if (!row[x]) continue;
      let end = x;
      while (end + 1 < size && row[end + 1]) end++;
      path += `M${x} ${y}h${end - x + 1}v1H${x}z`;
      x = end;
    }
  });
  return { size, path };
}

/** A link as a QR code for a phone to scan: black on white in either theme, as cameras read it best. */
function CertQr({ value, label, className }: { value: string; label: string; className?: string }) {
  const { size, path } = certQrPath(value);
  return <svg className={className} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
    <rect width={size} height={size} fill="#fff" />
    <path d={path} fill="#000" />
  </svg>;
}

/** The iPhone install steps with the certificate's download QR code; the page has its host's own certificate. */
export function IphoneCertInstall({ url }: { url: string }) {
  const row = useFold()('cert');
  return <SettingsSection title="在 iPhone 上安装证书" className="pf-set-untitled"><FoldRow {...row} name="iPhone 证书" note="iPhone 要先装它才能打开此主机"
    control={<Button size="small" onClick={row.onToggle}>{row.open ? '收起' : '显示'}</Button>}><SettingBlock><div className="pf-settings-devices-scan" role="group" aria-label="证书下载">
      <div className="pf-settings-devices-code"><CertQr className="pf-settings-devices-qr" value={url} label="证书下载地址二维码" /></div>
      <div className="pf-settings-devices-scan-text">
        <p>1. 用 iPhone 相机扫左侧二维码（或访问 <a href={url}>下载证书</a>，地址 <code>{url}</code>），点「允许」下载。</p>
        <p>2. 设置 › 通用 › VPN 与设备管理 › 已下载的描述文件，点「安装」。</p>
        <p>3. 设置 › 通用 › 关于本机 › 证书信任设置，打开此证书的「完全信任」。</p>
        <p>之后扫「添加手机」的配对二维码，把主机添加到主屏幕。</p>
      </div>
    </div></SettingBlock></FoldRow></SettingsSection>;
}

export function SettingsMobileAccess() {
  const [bridge, setBridge] = useState<MobileAccessBridge>();
  const [local, setLocal] = useState(false);
  const [state, setState] = useState<MobileAccessState>();
  const [nodeName, setNodeName] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [loggingIn, setLoggingIn] = useState(false);
  const [certUrl, setCertUrl] = useState<string>();

  // Only the Mac app's own host page shows this: a remote host's 对外访问 is not this Mac's node.
  useEffect(() => {
    const own = app();
    if (own?.mobileAccess) setBridge(own.mobileAccess);
    void own?.workstations?.list().then(rows => setLocal(rows.find(row => row.current)?.local === true)).catch(() => {});
  }, []);

  // The certificate route answers without a session: it says this page's host signs its own certificate (the
  // download's QR code points at the address this page is open on, the one the phone must reach).
  useEffect(() => {
    fetch('/api/devices/ca', { cache: 'no-store' })
      .then(response => { if (response.ok) setCertUrl(new URL('/api/devices/ca.crt', window.location.href).href); })
      .catch(() => {});
  }, []);

  usePoll(async signal => {
    const next = await bridge?.state();
    if (!signal.aborted) setState(next);
  }, bridge && local ? pollMs : undefined, [bridge, local]);

  const view = state ? mobileAccessText(state) : undefined;
  async function run(work: () => Promise<MobileAccessResult>) {
    setFailure(undefined);
    setLoggingIn(true);
    try {
      const answer = await work();
      if (!answer.ok) setFailure(answer.message);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      setLoggingIn(false);
      setState(await bridge!.state());
    }
  }
  return <>
    {certUrl && <IphoneCertInstall url={certUrl} />}
    {bridge && local && state && view && <SettingsSection title="手机的网络（内置 Tailscale 节点）" className="pf-set-untitled">
      <SettingRow label="允许手机连接">
        <InlineSwitch label="允许手机连接" layout="bare" checked={state.enabled} onChange={on => run(() => bridge.setEnabled(on))} />
      </SettingRow>
      <SettingBlock><p className="pf-settings-note" role="note"><StatusBadge label={state.phase === 'serving' ? '正常' : '提醒'} tone={view.tone} />{view.text}</p></SettingBlock>
      {state.enabled && <>
        {state.phase === 'no-certificate' && <SettingBlock><p className="pf-settings-note">请在后台 DNS 页开启（开启后重新登录重试）：
          <a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer noopener">https://login.tailscale.com/admin/dns</a></p></SettingBlock>}
        {(state.phase === 'signed-out' || state.phase === 'not-running') && <>
          <SettingRow label="节点名">
            <InlineField label="节点名" layout="bare" value={nodeName ?? state.hostName} onSave={setNodeName} validate={value =>
              value && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(value) ? '节点名只能以字母或数字开头，后接字母、数字和连字符。' : undefined} />
          </SettingRow>
          <SettingBlock><Button size="small" kind="primary" disabled={loggingIn} onClick={() => void run(() => bridge.login(nodeName ?? ''))}>
            {loggingIn ? '登录中…' : '登录 Tailscale'}</Button></SettingBlock>
        </>}
        {state.phase === 'wait-login' && state.loginUrl && <SettingBlock>
          <a className="desktop-button" data-kind="secondary" data-size="small" href={state.loginUrl} target="_blank" rel="noreferrer noopener">重新打开登录页</a>
        </SettingBlock>}
      </>}
      {failure && <SettingBlock><ErrorDetail className="pf-settings-error">{failure}</ErrorDetail></SettingBlock>}
    </SettingsSection>}
  </>;
}
