import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkspaceShell } from '../src/renderer/WorkspaceShell.tsx';
import '../src/renderer/style.css';
import '../src/renderer/app-shell.css';

function Fixture() {
  const ids = (window as Window & { shellFixtureIds?: Record<string, string> }).shellFixtureIds!;
  const [session, setSession] = useState<'one' | 'two'>('one');
  const [open, setOpen] = useState(true);
  return <div className="workstation-app" style={{ height: '100vh' }}>
    <nav>
      <button onClick={() => setSession('one')}>会话一</button>
      <button onClick={() => setSession('two')}>会话二</button>
      <button onClick={() => setOpen(true)}>打开 Shell</button>
    </nav>
    <div style={{ width: 'min(100%, 480px)', height: '85vh' }}>
      {open && <WorkspaceShell session={{ id: ids[session], cwd: `/fixture/${session}` }} station="Fixture" onClose={() => setOpen(false)} />}
    </div>
  </div>;
}

createRoot(document.getElementById('root')!).render(<Fixture />);
