import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PageTransport } from '@polyforge/ui/kit/requests';
import { useClientState } from '@polyforge/ui/kit/state';
import { ConnectionBar } from '../src/renderer/ConnectionBar.tsx';
import { handleBack } from '@polyforge/ui/kit/browser';
import { mergePreferences, terminalPreferences } from '@polyforge/ui/kit/state';
import { SettingsView } from '../src/renderer/SettingsView.tsx';
import { call } from '@polyforge/ui/kit/browser';
import { workstationTransport } from '../src/renderer/workstation-transport.ts';
import { lazyView, loadCopy } from '../src/renderer/lazy-view.tsx';
import { WorkspaceShell } from '@polyforge/ui/files/shell';
import { useDocumentTheme } from '@polyforge/ui/kit/theme';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
import '@polyforge/ui/kit/components';

// The page's transport, as App has it: every terminal is a channel of its one event stream.
const transport = workstationTransport(() => new PageTransport(location.origin, 'browser'));
/** As App passes it (once for the page's life): a new lazy view each render would remount the panel's runs. */
const shellLazy = { view: lazyView, copy: loadCopy };

/** Settings → 主机's version popover: the channel has a newer Bundle; the spec gives the page the desktop update bridge. */

function Fixture() {
  const ids = (window as Window & { shellFixtureIds?: Record<string, string> }).shellFixtureIds!;
  const [session, setSession] = useState<'one' | 'two'>('one');
  const [open, setOpen] = useState(true);
  const [key, setKey] = useState<string>();
  const [settings, setSettings] = useState(false);
  // As App has them: the page's preferences live in the host's client state, read once signed in.
  const [state, store] = useClientState();
  // As App shows it: 设置 › 外观's theme on the page, which 跟随界面 follows.
  const theme = useDocumentTheme(state.theme);
  return <div className="workstation-app" style={{ height: '100vh' }}>
    <nav>
      <button onClick={() => void store.load().then(() => call(transport, 'connect', { address: location.origin, auth: 'none', password: '' }))
        .then(connection => setKey(connection.key))}>连接</button>
      <button onClick={() => setSession('one')}>会话一</button>
      <button onClick={() => setSession('two')}>会话二</button>
      <button onClick={() => setOpen(true)}>打开终端</button>
      <button onClick={() => setSettings(true)}>设置</button>
    </nav>
    <div style={{ width: 'min(100%, 480px)', height: '85vh' }}>
      {/* As App mounts it: once per connection, hidden while collapsed, so its terminals keep running. */}
      <WorkspaceShell key={key ?? 'disconnected'} hidden={!open} session={{ id: ids[session], cwd: `/fixture/${session}` }}
        transport={transport} connection={key} origin={location.origin} station="Fixture" onClose={() => setOpen(false)} preferences={terminalPreferences(state)}
        theme={theme} lazy={shellLazy} />
    </div>
    <SettingsView open={settings} onClose={() => setSettings(false)} place={{ page: 'terminal' }} preferences={state}
      onChangePreferences={patch => store.update({ ...mergePreferences(state, patch), ...(patch.theme && { theme: patch.theme }) })} />
    {/* As main.tsx mounts it: the page's one connection bar, which the terminals report to. */}
    <ConnectionBar />
  </div>;
}

// A phone app's back button or gesture, as installMobileShell hands it to handleBack (the specs call it).
Object.assign(window, { shellFixtureBack: () => handleBack() });
createRoot(document.getElementById('root')!).render(<Fixture />);
