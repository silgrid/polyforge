import { useEffect, useState, useSyncExternalStore } from 'react';
import type { LoginRenewal as Renewal } from '@polyforge/ui/kit/browser';
import { renewalText } from '@polyforge/ui/kit/browser';
import { Button, Dialog, Field } from '@polyforge/ui/kit/components';
import './login-renewal.css';

/**
 * A browser's way back from a lost login (host-login.ts): one prompt for the host key while requests wait for it, and
 * after 「稍后」 a notice with 「重新登录」 until the user signs in. The Mac app signs in by itself and never shows either.
 */
export function LoginRenewal({ renewal }: { renewal: Renewal }) {
  const { prompt, declined } = useSyncExternalStore(renewal.subscribe, renewal.snapshot);
  const [key, setKey] = useState('');
  // The key never outlives its prompt.
  useEffect(() => { if (!prompt) setKey(''); }, [prompt]);
  if (prompt) {
    return <Dialog size="small" title={renewalText.title} onClose={() => renewal.cancel()}
      onSubmit={() => void renewal.submit(key)} footer={<>
        <Button onClick={() => renewal.cancel()}>稍后</Button>
        <Button kind="primary" type="submit" disabled={prompt.busy || !key} aria-busy={prompt.busy || undefined}>
          {prompt.busy ? '登录中…' : '登录'}</Button>
      </>}>
      <p className="desktop-dialog-message">登录已过期（会话到期，或主机密钥已更换）。在主机上查看主机密钥：/var/lib/polyforge/station/host/host-key（root 安装，用 sudo cat；普通账户在 ~/.local/state/polyforge/station/host/host-key）。输入主机密钥后，刚才的操作会继续。</p>
      <p className="desktop-dialog-message">{renewalText.pairAgain}</p>
      <Field label="主机密钥"><input name="password" type="password" autoComplete="current-password" required data-autofocus=""
        value={key} readOnly={prompt.busy} onChange={event => setKey(event.target.value)} /></Field>
      {prompt.error && <p className="desktop-form-error" role="alert">{prompt.error}</p>}
    </Dialog>;
  }
  if (!declined) return null;
  return <div className="login-renewal-notice" role="alert">
    <span>{renewalText.declined}</span>
    <Button size="small" kind="primary" onClick={() => renewal.reopen()}>重新登录</Button>
  </div>;
}
