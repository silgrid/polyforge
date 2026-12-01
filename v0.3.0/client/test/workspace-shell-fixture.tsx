import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { PiWeb } from '../src/shared/pi-web.ts';
import { call, workstationTransport } from '../src/renderer/transport.ts';
import { WorkspaceShell } from '../src/renderer/WorkspaceShell.tsx';
import { SettingsVersionPopover } from '../src/renderer/settings/SettingsVersionPopover.tsx';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';
import '../src/renderer/desktop-surfaces.css';

// The page's transport, as App has it: every terminal is a channel of its one event stream.
const transport = workstationTransport(() => new PiWeb(location.origin, 'browser'));

/** Settings → 主机's version popover: the channel has a newer Bundle; the spec gives the page the desktop update bridge. */
const check = async () => ({ kind: 'bundle' as const, current: '0.3.0-dev.19', latest: '0.3.0-dev.20', previous: null, upgradable: true });

function Fixture() {
  const ids = (window as Window & { shellFixtureIds?: Record<string, string> }).shellFixtureIds!;
  const [session, setSession] = useState<'one' | 'two'>('one');
  const [open, setOpen] = useState(true);
  const [key, setKey] = useState<string>();
  return <div className="workstation-app" style={{ height: '100vh' }}>
    <nav>
      <button onClick={() => void call(transport, 'connect', { address: location.origin, auth: 'none', password: '' })
        .then(connection => setKey(connection.key))}>连接</button>
      <button onClick={() => setSession('one')}>会话一</button>
      <button onClick={() => setSession('two')}>会话二</button>
      <button onClick={() => setOpen(true)}>打开 Shell</button>
      <SettingsVersionPopover bundleVersion="0.3.0-dev.19" bundlePreviousVersion={null} loading={false} onCheck={check} />
    </nav>
    <div style={{ width: 'min(100%, 480px)', height: '85vh' }}>
      {/* As App mounts it: once per connection, hidden while collapsed, so its terminals keep running. */}
      <WorkspaceShell key={key ?? 'disconnected'} hidden={!open} session={{ id: ids[session], cwd: `/fixture/${session}` }}
        transport={transport} connection={key} station="Fixture" onClose={() => setOpen(false)} />
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
