import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { LocalUpdateStatus } from './LocalUpdateStatus.tsx';
import { PairLanding, pairingPath, takePairingFragment } from './PairLanding.tsx';
import { browserTransport } from './browser-transport.ts';
import { LoginRenewal } from './LoginRenewal.tsx';
import { installMobileShell } from './mobile-shell.ts';
import { applyWindowChrome, ToastHost } from './ui/index.ts';
import './style.css';
import './desktop-surfaces.css';

applyWindowChrome();
// The Android app's shell: <html data-shell>, its back button and the soft keyboard (mobile-shell.ts).
installMobileShell();
const root = createRoot(document.getElementById('root')!);
// A host's page at any address, over HTTPS or plain HTTP; the Playwright fixture is served the same way.
if ((location.protocol === 'https:' || location.protocol === 'http:') && pairingPath(location.pathname)) {
  // /app/pair: the phone's pairing link opened in a browser (PairLanding.tsx); the host's page itself does not start.
  root.render(<PairLanding valid={takePairingFragment()} />);
} else if (location.protocol === 'https:' || location.protocol === 'http:') {
  const transport = browserTransport();
  root.render(<><App transport={transport} /><LoginRenewal renewal={transport.renewal} /><LocalUpdateStatus /><ToastHost /></>);
} else {
  root.render(<main className="standalone" role="alert">请使用主机的 HTTP 或 HTTPS 地址打开。</main>);
}
