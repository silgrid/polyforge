import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TopicContext } from '@polyforge/ui';
import { App } from './App.tsx';
import { BootStatus } from './boot-status.tsx';
import { signedIn } from './browser-pairing.ts';
import { InstallGuide } from './InstallGuide.tsx';
import { PairLanding, pairingPath, takePairingFragment } from './PairLanding.tsx';
import { browserTransport } from './browser-transport.ts';
import { ConnectionBar } from './ConnectionBar.tsx';
import { LoginRenewal } from './LoginRenewal.tsx';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { captureInstallPrompt, followThemeColor, inAppShell, registerAppWorker, standalone, takeInstallGuide } from './pwa.ts';
import { PwaSignIn } from './PwaSignIn.tsx';
import { applyWindowChrome, ToastHost } from '@polyforge/ui/kit/components';
import './style.css';
import '@polyforge/ui/kit/components';

applyWindowChrome();
// A phone app's shell (Android, iPhone): <html data-shell>, its back gesture and the soft keyboard (mobile-shell.ts).
installMobileShell();
// The installable web app (pwa.ts): the service worker the host serves at /app/sw.js, Android Chrome's install prompt,
// and the status bar colour following the page's theme.
captureInstallPrompt();
registerAppWorker();
followThemeColor();
// <BootStatus>: the boot marker's ready and render-fatal (boot-status.tsx; README「页面启动标记」).
const root = createRoot(document.getElementById('root')!);
const web = location.protocol === 'https:' || location.protocol === 'http:';
const pairing = web && pairingPath(location.pathname) ? takePairingFragment() : undefined;

function startApp() {
  const transport = browserTransport();
  // Right after the pairing page signed this browser in: how to add the page to the Home Screen (once).
  const guide = takeInstallGuide();
  function Guide() {
    const [open, setOpen] = useState(guide);
    return open ? <InstallGuide onClose={() => setOpen(false)} /> : null;
  }
  // <ConnectionBar>: the page's one notice of a lost connection to the host, and of too many pages on HTTP/1.1 (ConnectionBar.tsx).
  root.render(<BootStatus><TopicContext.Provider value={transport.subscribeTopic}><App transport={transport} /></TopicContext.Provider><LoginRenewal renewal={transport.renewal} /><ConnectionBar />
    <ToastHost /><Guide /></BootStatus>);
}

// A host's page at any address, over HTTPS or plain HTTP; the Playwright fixture is served the same way.
if (web && pairing !== undefined && (pairing || !standalone())) {
  // /app/pair: the phone's pairing link opened in a browser (PairLanding.tsx); the host's page itself does not start.
  root.render(<BootStatus><PairLanding valid={pairing} /></BootStatus>);
} else if (web && standalone() && !inAppShell()) {
  // The installed web app: signed out (an iPhone's Home Screen app does not share Safari's cookies), it offers a pairing
  // link or the host key first (PwaSignIn.tsx).
  void signedIn().then(yes => {
    if (yes) startApp();
    else root.render(<BootStatus><PwaSignIn onHostKey={startApp} /></BootStatus>);
  });
} else if (web) {
  startApp();
} else {
  root.render(<BootStatus><main className="standalone" role="alert">请使用主机的 HTTP 或 HTTPS 地址打开。</main></BootStatus>);
}
