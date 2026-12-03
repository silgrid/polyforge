import { androidApp, fingerprintText } from './settings/android-app.ts';
import { cleartextOrigin } from './settings/devices-client.ts';
import './pair-landing.css';

/*
 * /app/pair (plan-android §3.1): where a phone's camera app lands after scanning the pairing QR code of 设置 → 对外访问 →
 * 手机 without the Polyforge app. The ticket stays in the fragment, which never reaches the host; this page reads it
 * once, drops it from the address bar and history, and never uses it: only the app claims a ticket. It sends no request.
 */

/** Read and drop the fragment before anything renders: the ticket must not linger in history or a shared screenshot. */
export function takePairingFragment(): boolean {
  const valid = /^#v1\.[A-Za-z0-9_-]{43}$/.test(location.hash);
  if (location.hash) history.replaceState(null, '', `${location.pathname}${location.search}`);
  return valid;
}

/** The page's path is the station's /app/pair (any trailing slash). */
export const pairingPath = (pathname: string) => /\/pair\/?$/.test(pathname);

export function PairLanding({ valid }: { valid: boolean }) {
  const host = location.host;
  const cleartext = cleartextOrigin(location.origin);
  const fingerprint = androidApp.certificateSha256;
  return <main className="pf-pair-landing">
    <section className="pf-pair-card" aria-labelledby="pf-pair-title">
      <h1 id="pf-pair-title">添加到 Polyforge 安卓 App</h1>
      {valid ? <>
        <p>这是主机 <code>{host}</code> 的手机配对码。</p>
        <p>请打开 <strong>Polyforge 安卓 App</strong>，点「扫码添加主机」，再扫描主机「设置 → 对外访问 → 手机」上的二维码。</p>
        <p className="pf-pair-muted">用浏览器打开此链接不会添加设备；配对码仍在 5 分钟内有效，只能用一次。</p>
      </> : <p role="alert">此配对链接不完整或已损坏。请在主机的「设置 → 对外访问 → 手机」重新生成二维码，并用 Polyforge App 扫描。</p>}
      <p className="pf-pair-note" role="note">只扫你自己主机设置页里的码：扫别人给的码，会把你的手机添加到别人的主机上。</p>
      {cleartext && <p className="pf-pair-warning" role="note">
        明文连接：此地址是 http，配对票据、设备凭据和登录 Cookie 在网络上可被看到，只在可信网络使用。</p>}
      <div className="pf-pair-app" role="group" aria-label="安卓 App">
        <a className="desktop-button" data-kind="primary" href={androidApp.downloadUrl} target="_blank" rel="noreferrer noopener">下载安卓 App</a>
        <p className="pf-pair-muted">签名证书 SHA-256：{fingerprint ? <code>{fingerprintText(fingerprint)}</code> : '尚未发布'}</p>
      </div>
      <p><a href="./">打开此主机的网页版</a></p>
    </section>
  </main>;
}
