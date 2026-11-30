import { createRoot } from 'react-dom/client';
import { LOCAL_ORIGIN } from '../launcher/bridge.ts';
import { App } from './App.tsx';
import { browserTransport } from './browser-transport.ts';
import './style.css';

async function launch() {
  const root = createRoot(document.getElementById('root')!);
  if (import.meta.env.MODE === 'fixture' && location.protocol === 'http:' && location.hostname === '127.0.0.1') {
    const { fixtureTransport } = await import('./fixture-transport.ts');
    root.render(<App transport={fixtureTransport()} />);
  } else if (location.protocol === 'https:' || location.origin === LOCAL_ORIGIN) {
    root.render(<App transport={browserTransport()} />);
  } else {
    root.render(<main className="standalone" role="alert">请使用工作站的 HTTPS 地址或本地工作站地址 {LOCAL_ORIGIN} 打开 Polyforge。</main>);
  }
}
void launch();
