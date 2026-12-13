import { useEffect, useState } from 'react';
import { appleMobile, installPromptReady, onInstallPrompt, promptInstall, standalone } from './pwa.ts';
import { Button } from '@polyforge/ui/kit/components';
import './install-guide.css';

/*
 * 「添加到主屏幕」 (PWA lane, dev.27): shown once on the host's page right after a phone browser signed in from the
 * pairing page (PairLanding.tsx). iPhone and iPad: Safari's share sheet (there is no install prompt on iOS; since iOS
 * 16.4 other browsers' share sheets offer it too, and since iOS 26 every site added opens as a web app). Android
 * Chrome: its own install dialog when it offered one (beforeinstallprompt, pwa.ts), else its menu.
 */

/** Safari's share glyph (a box with an arrow up), inline: the page's CSP allows no images from elsewhere. */
export function ShareGlyph() {
  return <svg className="pf-share-glyph" viewBox="0 0 16 16" width="16" height="16" aria-label="分享" role="img">
    <path d="M8 1.5v8.5M5 4.5l3-3 3 3M4.5 7H3.5v7.5h9V7h-1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

export function InstallGuide({ onClose }: { onClose: () => void }) {
  const [ready, setReady] = useState(installPromptReady);
  useEffect(() => onInstallPrompt(() => setReady(installPromptReady())), []);
  if (standalone()) return null;
  const apple = appleMobile(navigator.userAgent, navigator.maxTouchPoints);
  const android = /\bAndroid\b/.test(navigator.userAgent);

  async function install() {
    if (await promptInstall()) onClose();
  }

  return <section className="pf-install-guide" role="dialog" aria-modal="false" aria-labelledby="pf-install-title">
    <h2 id="pf-install-title">已登录。添加到主屏幕</h2>
    {apple ? <>
      <ol>
        <li>点 Safari 的分享按钮 <ShareGlyph />（屏幕底部或地址栏旁）。</li>
        <li>向下滑，选「添加到主屏幕」；保持「作为网页 App 打开」开启，点「添加」。</li>
        <li>以后从主屏幕的「Polyforge」打开。</li>
      </ol>
      <p className="pf-install-muted">主屏幕 App 与 Safari 的登录不共用：第一次从主屏幕打开若要求登录，在主机上点「添加手机」再生成一个码，在 App 里粘贴配对链接，或输入主机密钥。手机上的 Tailscale 要保持连接。</p>
    </> : android ? <>
      {ready ? <p>把 Polyforge 安装到主屏幕，像 App 一样打开。</p>
        : <ol>
          <li>点 Chrome 右上角的菜单 ⋮。</li>
          <li>选「添加到主屏幕」或「安装应用」，再点「安装」。</li>
        </ol>}
      <p className="pf-install-muted">手机上的 Tailscale 要保持连接。</p>
    </> : <p>可以从浏览器地址栏的安装图标或菜单把 Polyforge 安装为 App。</p>}
    <div className="pf-install-actions">
      {ready && <Button kind="primary" onClick={() => void install()}>安装 Polyforge</Button>}
      <Button onClick={onClose}>知道了</Button>
    </div>
  </section>;
}
