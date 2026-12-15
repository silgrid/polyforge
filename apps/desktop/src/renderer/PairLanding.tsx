import { useState } from 'react';
import { browserPairingAllowed, claimForBrowser, PairingError } from './browser-pairing.ts';
import { copyText } from '@polyforge/ui/kit/browser';
import { ShareGlyph } from './InstallGuide.tsx';
import { appleMobile, browserDeviceName, requestInstallGuide, standalone } from './pwa.ts';
import { androidApp } from './settings/android-app.ts';
import { cleartextOrigin } from '@polyforge/ui/settings/read';
import { Button, useDocumentTheme } from '@polyforge/ui/kit/components';
import './pair-landing.css';

/*
 * /app/pair (plan-android §3.1; browsers since the PWA lane, dev.27): where a phone's camera lands after scanning the
 * pairing QR code of 设置 → 对外访问 → 手机. The ticket stays in the fragment, which never reaches the host; the page
 * reads it once and drops it from the address bar and history. 「登录此浏览器」 claims it for this browser (a "web"
 * device, browser-pairing.ts) and opens the host's page, which then shows how to add it to the Home Screen.
 *
 * An iPhone's Home Screen web app keeps cookies apart from Safari (WWDC23 "What's new in web apps"), so a login made
 * here may not carry over to it: the page also offers to copy the pairing link unused, add the page to the Home Screen
 * first and paste the link there (PwaSignIn.tsx). The Polyforge Android app scans the same code with its own scanner.
 */

let ticket: string | undefined;

/**
 * Read and drop the fragment before anything renders: the ticket must not linger in history or a shared screenshot.
 * The fragment may carry the host certificate's pin after the ticket (`#v1.<ticket>.<pin>`); a browser ignores it.
 */
export function takePairingFragment(): boolean {
  const match = /^#v1\.([A-Za-z0-9_-]{43})(?:\.[A-Za-z0-9_-]{43})?$/.exec(location.hash);
  ticket = match?.[1];
  if (location.hash) history.replaceState(null, '', `${location.pathname}${location.search}`);
  return Boolean(match);
}

/** The page's path is the station's /app/pair (any trailing slash). */
export const pairingPath = (pathname: string) => /\/pair\/?$/.test(pathname);

type State = { kind: 'ready' } | { kind: 'claiming' } | { kind: 'copied' } | { kind: 'failed'; message: string; code?: string };

export function PairLanding({ valid }: { valid: boolean }) {
  useDocumentTheme('system');
  const [state, setState] = useState<State>({ kind: 'ready' });
  const host = location.host;
  const origin = location.origin;
  const allowed = browserPairingAllowed(origin);
  const iphone = appleMobile(navigator.userAgent, navigator.maxTouchPoints) && !standalone();
  const used = state.kind === 'claiming' || state.kind === 'copied' || (state.kind === 'failed' && state.code === 'pairing-invalid');

  async function claim() {
    if (!ticket || state.kind === 'claiming') return;
    setState({ kind: 'claiming' });
    try {
      await claimForBrowser(ticket, browserDeviceName(navigator.userAgent, navigator.maxTouchPoints, standalone()));
      ticket = undefined;
      requestInstallGuide();
      location.replace(new URL('./', location.href).href);
    } catch (error) {
      setState({ kind: 'failed', message: error instanceof Error ? error.message : '配对失败，请重试。',
        code: error instanceof PairingError ? error.code : undefined });
    }
  }

  async function copyForHomeScreen() {
    if (!ticket) return;
    try {
      await copyText(`${origin}/app/pair#v1.${ticket}`);
      // Added from here, the Home Screen app starts at the manifest's /app/ (and at this address on an iOS that took
      // the page's own one): never at a pairing link without its ticket.
      history.replaceState(null, '', new URL('./', location.href).pathname);
      setState({ kind: 'copied' });
    } catch {
      setState({ kind: 'failed', message: '无法复制。请改用「登录此浏览器」，或在主屏幕 App 里用主机密钥登录。' });
    }
  }

  return <main className="pf-pair-landing">
    <section className="pf-pair-card" aria-labelledby="pf-pair-title">
      <h1 id="pf-pair-title">登录 Polyforge</h1>
      {!valid ? <>
        <p role="alert">此配对链接不完整或已损坏。请在主机的「设置 › 主机 › 对外访问 › 手机」点「添加手机」重新生成二维码，再用手机相机扫描。</p>
        <p><a href="./">打开此主机的网页版</a></p>
      </> : !allowed ? <>
        <p>这是主机 <code>{host}</code> 的手机配对码。</p>
        <p className="pf-pair-warning" role="alert">此地址是明文 http：浏览器只能经 https 地址配对（30 天的登录 Cookie 不能在网络上明文传送）。
          请在主机上开启「设置 › 主机 › 对外访问」，再在同一页的「手机」一节用新的二维码（ts.net 地址）扫码；也可以用 Polyforge 安卓 App 扫这个码。</p>
      </> : state.kind === 'copied' ? <div className="pf-pair-steps" role="status">
        <p><strong>已复制配对链接。</strong>此浏览器没有登录，配对码留给主屏幕 App 使用（5 分钟内有效，只能用一次）：</p>
        <ol>
          <li>点 Safari 的分享按钮 <ShareGlyph />，选「添加到主屏幕」，再点「添加」。</li>
          <li>从主屏幕打开「Polyforge」。</li>
          <li>点「粘贴配对链接」，再点「登录」。</li>
        </ol>
      </div> : <>
        <p>这是主机 <code>{host}</code> 的手机配对码。登录后，此浏览器作为一台设备出现在主机的「手机」列表里，可随时移除；30 天内打开过就一直保持登录。</p>
        <div className="pf-pair-actions">
          <Button kind="primary" disabled={used} onClick={() => void claim()}>{state.kind === 'claiming' ? '正在登录…' : '登录此浏览器'}</Button>
        </div>
        {iphone && <div className="pf-pair-steps" role="group" aria-label="在主屏幕 App 里用">
          <p><strong>想把 Polyforge 放到 iPhone 主屏幕？</strong>主屏幕 App 与 Safari 的登录不共用。可以不在这里登录，改为：</p>
          <ol>
            <li><Button size="small" disabled={used} onClick={() => void copyForHomeScreen()}>复制配对链接</Button></li>
            <li>分享 <ShareGlyph /> →「添加到主屏幕」，从主屏幕打开 Polyforge，粘贴链接登录。</li>
          </ol>
        </div>}
        {state.kind === 'failed' && <p className="pf-pair-error" role="alert">{state.message}</p>}
      </>}
      {cleartextOrigin(origin) && allowed && <p className="pf-pair-warning" role="note">
        明文连接：此地址是 http，配对票据和登录 Cookie 在网络上可被看到，只在可信网络使用。</p>}
      <p className="pf-pair-note" role="note">只扫你自己主机设置页里的码：扫别人给的码，会让你登录到别人的主机。</p>
      <div className="pf-pair-app" role="group" aria-label="安卓 App">
        <p className="pf-pair-muted">用 Polyforge 安卓 App？不要在这里登录：在 App 里点「扫码添加主机」扫描主机上的二维码。</p>
        <a href={androidApp.downloadUrl} target="_blank" rel="noreferrer noopener">下载安卓 App</a>
      </div>
    </section>
  </main>;
}
