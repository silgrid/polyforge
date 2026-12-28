import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { TopicContext } from '@polyforge/ui/kit';
import { App } from './App.tsx';
import { BootStatus } from './boot-status.tsx';
import { signedIn } from './browser-pairing.ts';
import { InstallGuide } from './InstallGuide.tsx';
import { PairLanding, pairingPath, takePairingFragment } from './PairLanding.tsx';
import { browserTransport } from './browser-transport.ts';
import { LoginRenewal } from './LoginRenewal.tsx';
import { installMobileShell } from '@polyforge/ui/kit/browser';
import { captureInstallPrompt, followThemeColor, inAppShell, registerAppWorker, standalone, takeInstallGuide } from './pwa.ts';
import { PwaSignIn } from './PwaSignIn.tsx';
import { ToastHost } from '@polyforge/ui/kit/components';
import { applyWindowChrome } from './apply-window-chrome.ts';
import './style.css';
import './rail-glass.css';
import '@polyforge/ui/kit/components';

applyWindowChrome();
installMobileShell();
// Before the event can fire (pwa.ts).
captureInstallPrompt();
registerAppWorker();
followThemeColor();
const root = createRoot(document.getElementById('root')!);
const web = location.protocol === 'https:' || location.protocol === 'http:';
const pairing = web && pairingPath(location.pathname) ? takePairingFragment() : undefined;

function startApp() {
  const transport = browserTransport();
  // Right after the pairing page signed this browser in, once.
  const guide = takeInstallGuide();
  function Guide() {
    const [open, setOpen] = useState(guide);
    return open ? <InstallGuide onClose={() => setOpen(false)} /> : null;
  }
  root.render(<BootStatus><TopicContext.Provider value={transport.subscribeTopic}><App transport={transport} /></TopicContext.Provider><LoginRenewal renewal={transport.renewal} />
    <ToastHost /><Guide /></BootStatus>);
}

// A host's page at any address, over HTTPS or plain HTTP; the Playwright fixture is served the same way.
if (web && pairing !== undefined && (pairing || !standalone())) {
  // The phone's pairing link opened in a browser: the host's page itself does not start.
  root.render(<BootStatus><PairLanding valid={pairing} /></BootStatus>);
} else if (web && standalone() && !inAppShell()) {
  // Signed out (an iPhone's Home Screen app does not share Safari's cookies), the installed web app offers a pairing link or
  // the host key first.
  void signedIn().then(yes => {
    if (yes) startApp();
    else root.render(<BootStatus><PwaSignIn onHostKey={startApp} /></BootStatus>);
  });
} else if (web) {
  startApp();
} else {
  root.render(<BootStatus><main className="standalone" role="alert">请使用主机的 HTTP 或 HTTPS 地址打开。</main></BootStatus>);
}
