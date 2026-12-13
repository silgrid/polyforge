import { useState } from 'react';
import type { FormEvent } from 'react';
import { claimForBrowser, pairingLinkTicket } from './browser-pairing.ts';
import { appleMobile, browserDeviceName } from './pwa.ts';
import { Button, useDocumentTheme } from '@polyforge/ui/kit/components';
import './pair-landing.css';

/*
 * The installed web app opened without a login (PWA lane, dev.27). An iPhone's Home Screen web app keeps its cookies
 * apart from Safari's (WWDC23 "What's new in web apps"), so a browser signed in by the pairing page may open its Home
 * Screen app signed out; a login that lapsed (30 days unused, the device removed) ends here too. Two ways in, once:
 * paste a pairing link (a fresh code from 「添加手机」, or the one PairLanding copied), or the host key (the page's own
 * sign-in, `onHostKey`).
 */
export function PwaSignIn({ onHostKey }: { onHostKey: () => void }) {
  useDocumentTheme('system');
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const apple = appleMobile(navigator.userAgent, navigator.maxTouchPoints);

  async function paste() {
    setFailure('');
    try {
      const text = await navigator.clipboard.readText();
      if (text) setLink(text.trim());
    } catch {
      setFailure('无法读取剪贴板：请长按输入框，选「粘贴」。');
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const parsed = pairingLinkTicket(link, location.origin);
    if ('error' in parsed) {
      setFailure(parsed.error);
      return;
    }
    setBusy(true);
    setFailure('');
    try {
      await claimForBrowser(parsed.ticket, browserDeviceName(navigator.userAgent, navigator.maxTouchPoints, true));
      setLink('');
      location.replace(location.pathname.replace(/pair\/?$/, ''));
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '配对失败，请重试。');
      setBusy(false);
    }
  }

  return <main className="pf-pair-landing">
    <section className="pf-pair-card" aria-labelledby="pf-signin-title">
      <h1 id="pf-signin-title">登录主屏幕上的 Polyforge</h1>
      <p>{apple ? '主屏幕 App 与 Safari 的登录不共用，' : '此 App 还没有登录，'}需要在这里登录一次；之后 30 天内打开过就一直保持登录。</p>
      <form className="pf-pair-form" onSubmit={event => void submit(event)}>
        <label htmlFor="pf-signin-link">配对链接</label>
        <div className="pf-pair-paste">
          <input id="pf-signin-link" type="url" inputMode="url" autoComplete="off" autoCapitalize="off" spellCheck={false}
            placeholder={`${location.origin}/app/pair#v1.…`} value={link} onChange={event => setLink(event.target.value)} />
          <Button onClick={() => void paste()}>粘贴</Button>
        </div>
        <Button kind="primary" type="submit" disabled={busy || !link.trim()}>{busy ? '正在登录…' : '登录'}</Button>
      </form>
      {failure && <p className="pf-pair-error" role="alert">{failure}</p>}
      <div className="pf-pair-steps">
        <p><strong>配对链接从哪来</strong></p>
        <ol>
          <li>在电脑上打开主机的「设置 › 主机 › 对外访问」，在「手机」一节点「添加手机」。</li>
          <li>用手机相机扫码，在打开的页面点「复制配对链接」（不要点「登录此浏览器」）；或在电脑上点二维码旁的「复制链接」，经通用剪贴板或隔空投送发到手机。</li>
          <li>回到这里粘贴。配对码 5 分钟内有效，只能用一次。</li>
        </ol>
      </div>
      <div className="pf-pair-actions">
        <Button onClick={onHostKey}>用主机密钥登录</Button>
      </div>
    </section>
  </main>;
}
